import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { compileSpec } from '../src/compiler.mjs';
import { defaultLimits, withComputeLimits } from '../src/compute-limits.mjs';
import { prepareCondition } from '../src/expression-run.mjs';
import { unknown } from '../src/expression-values.mjs';
import { analyzeFeasibility, type FeasibilityOutcome } from '../src/feasibility.mjs';
import { conditionObservationOutput, conditionObservations } from '../src/feasibility-observations.mjs';
import type { Operation, Rule, Spec } from '../src/model.mjs';
import { typeIndex } from '../src/trace-types.mjs';
import { valueInvariants } from '../src/value-invariants.mjs';

const operation: Operation = { id: 'Review.run', parameters: [], returns: ['true'] };
const rule = (kind: string, args: unknown[], n = 0, owner = operation.id): Rule => ({
  id: `${owner}@${kind}:${n}`, kind, owner, args, source: { file: 'app.tsp', line: n + 1, column: 3 },
});
const spec = (rules: Rule[], types: Spec['types'] = [], op = operation): Spec => ({
  operations: [op], rules, types, operationAliases: {}, formalizationExceptions: [], diagnostics: [],
});
const phase = { id: 'Phase', kind: 'Enum' as const, members: ['Phase.Open', 'Phase.Closed'], values: ['Open', 'Closed'] };
const protocol = rule('protocol', ['Phase.Open'], 0, 'Phase');
const requiresOpen = rule('requires', [{ inState: 'Phase.Open' }]);
const needsSnapshot = { absent: { path: 'old.data' } };
const rejectsSample = { contains: [['sample'], 'private-sample-value'] };

test('Наблюдение указывает фазу и выполненную часть предусловия или постусловия', () => {
  for (const [kind, phase, verdict, expr] of [
    ['requires', 'before', 'false', { and: [true, { if: [true, rejectsSample, needsSnapshot] }, needsSnapshot] }],
    ['ensures', 'after', 'unknown', { and: [true, { if: [true, needsSnapshot, false] }] }],
  ] as const) {
    const condition = rule(kind, [expr], 2);
    const row = analyzeFeasibility(spec([condition])).results[0];
    const entry = row.conditionObservations?.entries[0];
    assert.equal(row.status, 'unknown');
    assert.equal(row.witness, undefined);
    assert.deepEqual(entry, { phase, verdict, rule: { id: condition.id, kind, source: condition.source },
      condition: { argument: 0, expressionPath: '$.and[1].if[1]' } });
    assert.equal(row.conditionObservations?.entries.length, 1);
    assert.doesNotMatch(JSON.stringify(row), /private-sample-value/);
  }
});

test('У отрицаний, альтернатив и неисполненных ветвей сохраняется корректная позиция', () => {
  for (const [expr, expected, path] of [
    [{ or: [rejectsSample, rejectsSample] }, false, '$'],
    [{ or: [needsSnapshot, rejectsSample] }, unknown, '$.or[0]'],
    [{ or: [needsSnapshot, needsSnapshot] }, unknown, '$'],
    [{ not: { and: [true, true] } }, false, '$'],
    [{ implies: [true, { and: [true, rejectsSample] }] }, false, '$.implies[1].and[1]'],
    [{ implies: [needsSnapshot, rejectsSample] }, unknown, '$'],
    [{ if: [needsSnapshot, rejectsSample, false] }, unknown, '$.if[0]'],
    [{ let: ['allowed', true, { not: { path: 'allowed' } }] }, false, '$'],
    [{ anyOf: [[true], { and: [true, { not: { path: 'item' } }] }] }, false, '$'],
  ] as const) {
    const check = prepareCondition(expr)!;
    const trace = { path: '$.previous' };
    assert.equal(check.test({}, trace), expected);
    assert.equal(trace.path, path);
    assert.equal(check.test({}), expected);
  }
});

test('Отключённая охрана не объясняет исход с другой выбранной дугой', () => {
  const disabled = rule('transition', ['Phase.Open', 'Phase.Closed', 'true', { when: false }]);
  const taken = rule('transition', ['Phase.Open', 'Phase.Open', 'true'], 1);
  const exact = analyzeFeasibility(spec([protocol, requiresOpen, disabled, taken], [phase])).results[0];
  assert.equal(exact.status, 'possible');
  assert.equal(exact.witness?.guards?.[0].id, taken.id);
  assert.equal(exact.conditionObservations, undefined);

  const after = rule('ensures', [needsSnapshot]);
  const rejected = analyzeFeasibility(spec([protocol, requiresOpen, disabled, taken, after], [phase])).results[0];
  assert.equal(rejected.status, 'unknown');
  assert.deepEqual(rejected.conditionObservations?.entries.map(item => [item.phase, item.rule.id]), [['after', after.id]]);

  const waiting = rule('transition', ['Phase.Open', 'Phase.Closed', 'true', {}, needsSnapshot], 2);
  const undecided = analyzeFeasibility(spec([protocol, requiresOpen, taken, waiting, disabled], [phase])).results[0];
  assert.equal(undecided.status, 'unknown');
  assert.deepEqual(undecided.conditionObservations?.entries, [{ phase: 'guard', verdict: 'unknown',
    rule: { id: waiting.id, kind: 'transition', source: waiting.source },
    condition: { argument: 4, expressionPath: '$' }, protocol: 'Phase', from: 'Phase.Open', to: 'Phase.Closed' }]);

  const competing = rule('transition', ['Phase.Open', 'Phase.Closed', 'true', { when: true }], 3);
  const overlapping = analyzeFeasibility(spec([protocol, requiresOpen, taken, competing, waiting], [phase])).results[0];
  assert.equal(overlapping.status, 'unknown');
  assert.deepEqual(overlapping.conditionObservations?.entries.map(item => [item.verdict, item.rule.id, item.otherRule?.id]),
    [['overlapping-guards', taken.id, competing.id]]);
});

test('Исключённое состояние не создаёт причину missing-transition', () => {
  const disabled = rule('transition', ['Phase.Open', 'Phase.Closed', 'true', { when: { and: [true, false] } }]);
  const superficial = rule('outcome', ['Phase.Closed', 'true', 'allowed']);
  const row = analyzeFeasibility(spec([protocol, requiresOpen, superficial, disabled], [phase])).results[0];
  assert.equal(row.status, 'unknown');
  assert.equal(row.reason, 'no-witness');
  assert.equal(row.states?.find(item => item.state === 'Phase.Closed')?.reason, 'conditions-exclude-outcome');
  assert.deepEqual(row.conditionObservations?.entries, [{ phase: 'guard', verdict: 'false',
    rule: { id: disabled.id, kind: 'transition', source: disabled.source },
    condition: { argument: 3, member: 'when', expressionPath: '$.and[1]' },
    protocol: 'Phase', from: 'Phase.Open', to: 'Phase.Closed' }]);

  const opaque = rule('requires', [rejectsSample]);
  const available = rule('transition', ['Phase.Open', 'Phase.Closed', 'true']);
  const failed = analyzeFeasibility(spec([protocol, opaque, available], [phase])).results[0];
  assert.equal(failed.status, 'unknown');
  assert.equal(failed.reason, 'no-witness');
  assert.deepEqual(failed.conditionObservations?.entries.map(item => [item.phase, item.rule.id, item.verdict]),
    [['before', opaque.id, 'false']]);

  const omitted = analyzeFeasibility(spec([protocol, requiresOpen], [phase])).results[0];
  assert.equal(omitted.reason, 'missing-transition');
  assert.deepEqual(omitted.conditionObservations?.entries.map(item => [item.from, item.rule.id, item.verdict]),
    [['Phase.Open', requiresOpen.id, 'missing-transition']]);
});

test('Один инвариант значения указан у каждого исхода, в том числе при общем кеше', () => {
  const condition = { ...rule('invariant', [{ and: [true, { gt: [{ path: 'self.n' }, 100] }] }], 8, 'Input'),
    subject: { kind: 'Model' as const, type: 'Input' } };
  const model = { id: 'Input', kind: 'Model' as const, properties: [{ name: 'n', type: 'uint32' }] };
  const op = { ...operation, parameters: [{ name: 'input', type: 'Input' }], returns: ['true', 'false'] };
  const report = analyzeFeasibility(spec([condition], [model], op));
  assert.equal(report.unknown, 2);
  for (const row of report.results) {
    assert.equal(row.diagnosis?.category, 'no-example');
    assert.equal(row.diagnosis?.rejectedCandidates, undefined);
    assert.deepEqual(row.conditionObservations?.entries, [{
      phase: 'argument', verdict: 'false', rule: { id: condition.id, kind: condition.kind, source: condition.source },
      condition: { argument: 0, expressionPath: '$.and[1]' },
    }]);
  }
});

function overlappingValues(expressions: unknown[]) {
  const variants = expressions.map((_, i) => 'Alternative' + i);
  const types: Spec['types'] = [{ id: 'Either', kind: 'Union', variants },
    ...variants.map(id => ({ id, kind: 'Model' as const, properties: [] }))];
  const rules = expressions.map((expression, i) => ({ ...rule('invariant', [expression], 0, variants[i]),
    subject: { kind: 'Model' as const, type: variants[i] } }));
  return { types, rules, variants };
}

test('Совпадающие варианты сохраняют отдельные инварианты во всех фазах проверки значения', () => {
  const { types, rules, variants } = overlappingValues([false, false]);
  const arg = { ...operation, parameters: [{ name: 'input', type: 'Either' }], returns: ['true', 'false'] };
  const result = { ...operation, returns: ['Either'] };
  const rows = [
    ...analyzeFeasibility(spec(rules, types, arg)).results.map(row => [row, ['argument']] as const),
    [analyzeFeasibility(spec(rules, types, result)).results[0], ['result']],
    [analyzeFeasibility(spec([...rules, rule('snapshot', ['Either'])], types)).results[0], ['snapshot-before', 'snapshot-after']],
  ] as const;
  for (const [row, phases] of rows) {
    assert.equal(row.status, 'unknown');
    assert.equal(row.reason, 'no-witness');
    assert.equal(row.diagnosis?.category, 'no-example');
    assert.deepEqual(row.conditionObservations?.entries.map(entry => [entry.phase, entry.verdict, entry.alternative, entry.rule.id]),
      phases.flatMap(phase => rules.map((rule, i) => [phase, 'false', variants[i], rule.id])));
  }
});

test('Принимающий вариант скрывает ложный инвариант другой ветви, смешанные отказы остаются раздельными', () => {
  const missing = { sameOrigin: [{ path: 'self' }, { literal: { origin: 1 } }] };
  const op = { ...operation, parameters: [{ name: 'input', type: 'Either' }] };
  for (const [expr, expected] of [[missing, [['Alternative0', 'false'], ['Alternative1', 'unknown']]], [true, undefined]] as const) {
    const { types, rules } = overlappingValues([false, expr]);
    const row = analyzeFeasibility(spec(rules, types, op)).results[0];
    assert.equal(row.status, 'unknown');
    assert.equal(row.reason, 'condition-unknown');
    assert.equal(row.diagnosis?.category, 'incomplete-context');
    assert.deepEqual(row.conditionObservations?.entries.map(entry => [entry.alternative, entry.verdict]), expected);
  }
});

test('Предел числа узлов оставляет инвариант неизвестным в исходе и каждом затронутом варианте', () => {
  const expr = { and: [true, true] };
  const limits = { ...defaultLimits, 'condition-nodes': 2 };
  const { types, rules, variants } = overlappingValues([expr, expr]);
  const rows = ['Alternative0', 'Either'].map(type => {
    const ir = spec(rules, types, { ...operation, parameters: [{ name: 'input', type }] });
    return withComputeLimits(limits, () => analyzeFeasibility(ir).results[0]);
  });
  for (const [i, row] of rows.entries()) {
    assert.equal(row.status, 'unknown');
    assert.equal(row.reason, 'condition-unknown');
    assert.equal(row.diagnosis?.category, 'resource-limit');
    assert.deepEqual(row.diagnosis?.limits, [{ code: 'condition-nodes', phase: 'argument' }]);
    assert.deepEqual(row.conditionObservations, { entries: rules.slice(0, i + 1).map((invariant, j) => ({
      phase: 'argument', verdict: 'unknown', rule: { id: invariant.id, kind: invariant.kind, source: invariant.source },
      condition: { argument: 0, expressionPath: '$.and[0]' }, ...(i && { alternative: variants[j] }),
    })) });
  }

  const ir = spec(rules, types);
  const check = valueInvariants(ir, typeIndex(ir), code => { throw new Error(code); }, () => {});
  withComputeLimits(limits, () => assert.throws(() => check({}, variants[0], 'arg.input', undefined), /INVALID_CONDITION/));
});

test('Скомпилированный инвариант при condition-nodes=2 остаётся неизвестным', async t => {
  const root = await mkdtemp(join(tmpdir(), 'spec-feasibility-invariant-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.tsp'), `
    import "@spec-validation/contracts";
    using Spec;
    namespace Review;
    @invariant(#{and: #[true, true]}) model A {}
    op run(x: A): true;
  `);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  const row = withComputeLimits({ ...defaultLimits, 'condition-nodes': 2 }, () => analyzeFeasibility(ir).results[0]);
  assert.equal(row.reason, 'condition-unknown');
  assert.equal(row.diagnosis?.category, 'resource-limit');
  assert.deepEqual(row.diagnosis?.limits, [{ code: 'condition-nodes', phase: 'argument' }]);
  assert.deepEqual(row.conditionObservations?.entries.map(entry => [entry.rule.kind, entry.phase, entry.verdict]),
    [['invariant', 'argument', 'unknown']]);
  assert.equal(row.conditionObservations?.truncated, undefined);
});

test('Пределы вариантов объединения сохраняются даже после усечения наблюдений', () => {
  const { types, rules } = overlappingValues([
    ...Array.from({ length: 16 }, () => false),
    { and: Array.from({ length: 8 }, () => true) }, { not: { not: true } },
  ]);
  const op = { ...operation, parameters: [{ name: 'input', type: 'Either' }], returns: ['true', 'false'] };
  const report = withComputeLimits({ ...defaultLimits, 'condition-nodes': 5, 'condition-depth': 1 },
    () => analyzeFeasibility(spec(rules, types, op)));
  for (const row of report.results) {
    assert.equal(row.status, 'unknown');
    assert.equal(row.reason, 'condition-unknown');
    assert.equal(row.diagnosis?.category, 'resource-limit');
    assert.deepEqual(row.diagnosis?.limits, [
      { code: 'condition-nodes', phase: 'argument' }, { code: 'condition-depth', phase: 'argument' },
    ]);
    assert.equal(row.conditionObservations?.truncated, true);
    assert.equal(row.conditionObservations?.entries.length, 16);
  }
});

test('Недопустимое условие имеет координаты, доказанные исходы сохраняют прежний вид', () => {
  const invalid = rule('requires', [{ and: [true, { path: 'wrong-root.field' }] }]);
  const row = analyzeFeasibility(spec([invalid])).results[0];
  assert.equal(row.reason, 'invalid-condition');
  assert.deepEqual(row.conditionObservations?.entries, [{ phase: 'prepare', verdict: 'invalid',
    rule: { id: invalid.id, kind: invalid.kind, source: invalid.source },
    condition: { argument: 0, expressionPath: '$.and[1]' } }]);

  const contradiction = rule('requires', [false]);
  const impossible = analyzeFeasibility(spec([contradiction])).results[0];
  assert.equal(impossible.status, 'impossible');
  assert.equal(impossible.conditionObservations, undefined);
  assert.equal(impossible.rules?.[0].id, contradiction.id);
});

test('Повторные отказы объединяются, различные условия ограничены детерминированным префиксом', () => {
  const edges = Array.from({ length: 17 }, (_, n) => rule('transition', ['Phase.Open', 'Phase.Open', 'true', { when: false }], n));
  const ir = spec([protocol, requiresOpen, ...edges], [phase]);
  const result = analyzeFeasibility(ir).results[0];
  assert.equal(result.conditionObservations?.truncated, true);
  assert.deepEqual(result.conditionObservations?.entries.map(item => item.rule.id), edges.slice(0, 16).map(edge => edge.id));
  assert.deepEqual(analyzeFeasibility(ir).results[0], result);
});

test('При общем усечении все исходы получают первое наблюдение до повторного обхода', () => {
  const source = rule('requires', [false]);
  const observations = conditionObservations();
  observations.observe({ phase: 'before', verdict: 'false', rule: source, expressionPath: '$' });
  observations.observe({ phase: 'before', verdict: 'false', rule: source, expressionPath: '$.and[1]' });
  const detail = observations.finish()!;
  const firstSize = ',"conditionObservations":'.length + JSON.stringify({ entries: detail.entries.slice(0, 1), truncated: true }).length;
  const room = firstSize * 2;
  for (const [buffer, output] of [[room, 10_000], [10_000, room]]) {
    const collector = conditionObservationOutput(buffer);
    const rows: FeasibilityOutcome[] = ['true', 'false'].map(outcome => ({ operation: operation.id, outcome,
      error: false, status: 'unknown', reason: 'no-witness' }));
    for (const row of rows) collector.add(row, detail);
    assert.equal(collector.finish(output), true);
    for (const row of rows) assert.deepEqual(row.conditionObservations, { entries: [detail.entries[0]], truncated: true });
  }
});
