import assert from 'node:assert/strict';
import test from 'node:test';
import { analysisPhaseLines, summarizeAnalysisPhases } from '../src/analysis-phase-summary.mjs';
import { defaultLimits, withComputeLimits } from '../src/compute-limits.mjs';
import { conditionDag, restoreConditionDag } from '../src/condition-dag.mjs';
import { analyzeFeasibility } from '../src/feasibility.mjs';
import type { FeasibilityLimit, FeasibilityReport } from '../src/feasibility.mjs';
import type { Operation, Parameter, Rule, Spec } from '../src/model.mjs';
import { summarizeValidation } from '../src/validation-summary.mjs';

const source = { file: 'review.tsp', line: 3, column: 1 };
const operation = (id: string, parameters: Parameter[] = [], returns = ['true']): Operation => ({ id, parameters, returns });
const rule = (owner: string, kind: string, args: unknown[], n = 0): Rule =>
  ({ owner, kind, args, id: owner + '@' + kind + ':' + n, source });
const spec = (operations: Operation[], rules: Rule[], types: Spec['types'] = []): Spec =>
  ({ operations, rules, types, operationAliases: {}, formalizationExceptions: [], diagnostics: [] });

const square = { eq: [{ mul: [{ path: 'arg.x' }, { path: 'arg.x' }] }, 9] };
const input = { name: 'x', type: 'int32', optional: false };

test('Отказ условия на проверенных образцах выделяется отдельно от нехватки данных и пустой выборки', () => {
  const ir = spec([
    operation('choose', [input]),
    operation('origin'),
    operation('unavailable', [{ name: 'x', type: 'string', optional: false, minLength: 2, maxLength: 1 }]),
    operation('exclude'),
    operation('witness'),
    operation('invalid'),
  ], [
    rule('choose', 'requires', [square]),
    rule('origin', 'ensures', [{ sameOrigin: [{ path: 'result' }, { literal: { origin: 1 } }] }]),
    rule('exclude', 'requires', [false]),
    rule('invalid', 'requires', []),
  ]);
  const report = analyzeFeasibility(ir);
  const [choose, origin, unavailable, exclude, witness, invalid] = report.results;
  assert.equal(choose.status, 'unknown');
  assert.equal(choose.reason, 'no-witness');
  assert.equal(choose.diagnosis?.category, 'potential-conflict');
  assert.ok((choose.diagnosis?.rejectedCandidates ?? 0) > 0);
  assert.ok(choose.conditionObservations?.entries.some(entry => entry.verdict === 'false' && entry.phase === 'before'));
  assert.equal(origin.diagnosis?.category, 'incomplete-context');
  assert.equal(origin.reason, 'condition-unknown');
  assert.equal(unavailable.diagnosis?.category, 'no-example');
  assert.equal(unavailable.reason, 'no-values');
  assert.equal(exclude.status, 'impossible');
  assert.equal(exclude.reason, 'conditions-exclude-outcome');
  assert.equal(exclude.diagnosis, undefined);
  assert.equal(witness.status, 'possible');
  assert.equal(witness.reason, 'witness');
  assert.equal(witness.diagnosis, undefined);
  assert.equal(invalid.diagnosis?.category, 'invalid-contract');
  assert.equal(invalid.reason, 'invalid-condition');
  assert.deepEqual(report.diagnostics, []);
  assert.deepEqual(report.unknownSummary?.counts, {
    'resource-limit': 0, 'incomplete-context': 1, 'invalid-contract': 1, 'potential-conflict': 1, 'no-example': 1,
  });
  const lines = [...analysisPhaseLines({ stage: 'feasibility', feasibility: report })].join('\n');
  assert.match(lines, /условия отклонили проверенные кандидаты 1/);
  assert.match(lines, /before false — choose@requires:0 review\.tsp:3:1/);
});

test('Диагностика различает настроенный расход, предел AST и фиксированный размер модели', () => {
  const big = operation('big', Array.from({ length: 65 }, (_, i) => ({ ...input, name: 'a' + i })));
  const size = analyzeFeasibility(spec([big], Array.from({ length: 257 }, (_, i) => rule('big', 'ensures', [true], i))));
  assert.equal(size.results[0].reason, 'limit');
  assert.deepEqual(size.unknownSummary?.limits, [
    { code: 'operation-rules', phase: 'prepare', threshold: 256, outcomes: 1 },
    { code: 'operation-parameters', phase: 'prepare', threshold: 64, outcomes: 1 },
  ]);

  const ir = spec([operation('check', [input])], [rule('check', 'requires', [square])]);
  const work = withComputeLimits({ ...defaultLimits, 'outcome-work': 1 }, () => analyzeFeasibility(ir));
  assert.equal(work.results[0].status, 'unknown');
  assert.equal(work.results[0].reason, 'limit');
  assert.deepEqual(work.unknownSummary?.limits, [
    { code: 'operation-work', phase: 'prepare', threshold: 1, option: 'outcome-work', outcomes: 1 },
  ]);
  const nodes = withComputeLimits({ ...defaultLimits, 'condition-nodes': 2 }, () => analyzeFeasibility(ir));
  assert.equal(nodes.results[0].status, 'unknown');
  assert.equal(nodes.results[0].reason, 'limit');
  assert.equal(nodes.results[0].diagnosis?.category, 'resource-limit');
  assert.deepEqual(nodes.unknownSummary?.limits, [
    { code: 'condition-nodes', phase: 'prepare', threshold: 2, option: 'condition-nodes', outcomes: 1 },
  ]);
});

test('Предел наблюдений группируется по фактическим порогам без изменения диагноза исхода', () => {
  function repeated(levels: number, items: number) {
    let body: unknown = { gt: [{ path: 'item' }, 0] };
    for (let i = 0; i < levels; i++) body = { and: [body, body] };
    const condition = { forAll: [Array(items).fill(1), body] };
    restoreConditionDag(condition);
    return condition;
  }
  const small = repeated(10, 100), large = repeated(14, 8);
  const code = 'condition-evaluation-observations';
  const configured = 101_000, expanded = conditionDag(large)!.expandedNodes;
  const names = ['small', 'large', 'smallAgain'];
  const ir = spec(names.map(name => operation(name)), names.map((name, i) =>
    rule(name, 'requires', [i === 1 ? large : small])));
  const report = withComputeLimits({ ...defaultLimits, 'condition-work': configured, 'outcome-work': 300_000 },
    () => analyzeFeasibility(ir));
  for (const row of report.results) {
    assert.equal(row.status, 'unknown', row.operation);
    assert.deepEqual(row.diagnosis?.limits, [{ code, phase: 'before' }], row.operation);
  }
  assert.deepEqual(report.unknownSummary?.limits, [
    { code, phase: 'before', threshold: configured, option: 'condition-work', outcomes: 2 },
    { code, phase: 'before', threshold: expanded, outcomes: 1 },
  ]);
  assert.equal(report.unknownSummary?.counts['resource-limit'], 3);
});

test('Фиксированная отсечка состояния не ослабляет успешный исход той же операции', () => {
  const members = Array.from({ length: 65 }, (_, i) => 'Phase.S' + i);
  const phase = { id: 'Phase', kind: 'Enum' as const, members, values: members.map((_, i) => i) };
  const report = analyzeFeasibility(spec([operation('check', [], ['true', 'false'])], [
    rule('Phase', 'protocol', [members[0]]), rule('check', 'transition', [members[0], members[0], 'false']),
  ], [phase]));
  assert.equal(report.results[0].reason, 'limit');
  assert.deepEqual(report.results[0].diagnosis, {
    category: 'resource-limit', limits: [{ code: 'protocol-states', phase: 'state' }],
  });
  assert.equal(report.results[1].status, 'possible');
  assert.equal(report.results[1].diagnosis, undefined);
  assert.deepEqual(report.unknownSummary?.limits, [
    { code: 'protocol-states', phase: 'state', threshold: 64, outcomes: 1 },
  ]);
});

test('Общие пределы образцов повторяются при использовании сохранённой фикстуры', () => {
  const parameters = [input, { name: 'choice', type: 'Choice', optional: false }];
  const types: Spec['types'] = [
    { id: 'LongString', kind: 'Scalar', base: 'string', minLength: 1025 },
    { id: 'Choice', kind: 'Union', variants: ['LongString', 'true'] },
  ];
  const report = analyzeFeasibility(spec([operation('first', parameters), operation('second', parameters)], [
    rule('first', 'requires', [square]), rule('second', 'requires', [square]),
  ], types));
  assert.equal(report.results[0].reason, 'limit');
  for (const row of report.results) {
    assert.equal(row.status, 'unknown');
    assert.equal(row.reason, 'limit');
    assert.equal(row.diagnosis?.category, 'resource-limit');
    assert.ok(row.diagnosis.limits?.some(hit => hit.code === 'fixture-string' && hit.phase === 'sample-arguments'));
    assert.ok((row.diagnosis.rejectedCandidates ?? 0) > 0);
  }
  assert.ok(report.unknownSummary?.limits.some(hit => hit.code === 'fixture-string' && hit.outcomes === 2));
  assert.equal(report.unknownSummary?.counts['potential-conflict'], 0);
});

test('Контекстный предел глубокой фикстуры не сокращает выборку другой операции', () => {
  const chain: Spec['types'] = Array.from({ length: 19 }, (_, i) => ({
    id: 'M' + i, kind: 'Model', properties: [{ name: 'value', type: i < 18 ? 'M' + (i + 1) : 'U', optional: false }],
  }));
  const types: Spec['types'] = [
    ...chain,
    { id: 'U', kind: 'Union', variants: ['T', 'true'] },
    { id: 'T', kind: 'Model', properties: [{ name: 's', type: 'string', pattern: '^a$', optional: false }] },
  ];
  const deep = operation('deep', [{ name: 'm', type: 'M0', optional: false }]);
  const top = operation('top', [{ name: 'u', type: 'U', optional: false }]);
  const rules = [
    rule('top', 'requires', [{ is: [{ path: 'arg.u' }, 'object'] }]),
    rule('deep', 'requires', [{ is: [{ path: 'arg.m' + '.value'.repeat(19) }, 'boolean'] }]),
  ];
  const deepFirst = analyzeFeasibility(spec([deep, top], rules, types));
  const topFirst = analyzeFeasibility(spec([top, deep], rules, types));
  assert.deepEqual(deepFirst.results, topFirst.results.toReversed());
  const [deeper, shallow] = deepFirst.results;
  assert.equal(deeper.status, 'possible');
  assert.equal(deeper.reason, 'witness');
  assert.equal(shallow.status, 'possible');
  assert.equal(shallow.reason, 'witness');
  assert.deepEqual(shallow.witness?.arg.u, { s: 'a' });
  assert.equal(shallow.diagnosis, undefined);
});

test('Ограничение выборки результата относится только к этому исходу', () => {
  const values = Array.from({ length: 13 }, (_, i) => i);
  const type: Spec['types'][number] = { id: 'E', kind: 'Enum', members: values.map(i => 'E.V' + i), values };
  const report = analyzeFeasibility(spec([operation('check', [input], ['true', 'E'])], [
    rule('check', 'requires', [{ contains: [[100], { path: 'arg.x' }] }]),
  ], [type]));
  const [other, constrained] = report.results;
  assert.equal(other.status, 'unknown');
  assert.equal(other.reason, 'no-witness');
  assert.equal(other.diagnosis?.category, 'potential-conflict');
  assert.equal(constrained.status, 'unknown');
  assert.equal(constrained.reason, 'limit');
  assert.equal(constrained.diagnosis?.category, 'resource-limit');
  assert.deepEqual(report.unknownSummary?.limits, [
    { code: 'expanded-sample-values', phase: 'sample-result', threshold: 12, outcomes: 1 },
  ]);
});

test('Фиксированные пределы операторов отличаются от ошибок области определения', () => {
  const records = [
    { id: 'points', term: { count: { codePoints: 'x'.repeat(16_385) } }, code: 'condition-evaluation-string-items', threshold: 16_384 },
    { id: 'range', term: { count: { range: [0, 4_294_967_296] } }, code: 'condition-evaluation-range-items', threshold: 4_294_967_295 },
    { id: 'cartesian', term: { count: { cartesian: { literal: Array.from({ length: 17 }, () => [1, 2, 3, 4]) } } },
      code: 'condition-evaluation-cartesian-cells', threshold: 4_294_967_295 },
    { id: 'exact', term: { mul: [{ integer: '9'.repeat(2050) }, { integer: '9'.repeat(2050) }] },
      code: 'condition-evaluation-exact-digits', threshold: 4096 },
    { id: 'scale', term: { round: [1, 4096] }, code: 'condition-evaluation-exact-scale', threshold: 4095 },
  ];
  const negatives = [
    { id: 'zero', term: { div: [1, 0] } },
    { id: 'pattern', term: { count: { positions: ['abc', ''] } } },
    { id: 'syntax', term: { integer: 'A'.repeat(4097) } },
    { id: 'denominator', term: { rational: '9'.repeat(4097) + '/0' } },
  ];
  const all = [...records, ...negatives];
  const report = analyzeFeasibility(spec(all.map(({ id }) => operation(id)), all.map(({ id, term }) =>
    rule(id, 'requires', [{ gt: [term, 0] }]))));
  for (const { id, code } of records) {
    const row = report.results.find(result => result.operation === id);
    assert.equal(row?.status, 'unknown', id);
    assert.equal(row?.reason, 'condition-unknown', id);
    assert.equal(row?.diagnosis?.category, 'resource-limit', id);
    assert.deepEqual(row?.diagnosis?.limits, [{ code, phase: 'before' }], id);
  }
  for (const { id } of negatives) {
    const row = report.results.find(result => result.operation === id);
    assert.equal(row?.status, 'unknown', id);
    assert.equal(row?.reason, 'condition-unknown', id);
    assert.equal(row?.diagnosis?.category, 'incomplete-context', id);
    assert.equal(row?.diagnosis?.limits, undefined, id);
  }
  assert.deepEqual(report.unknownSummary?.limits, records.map(({ code, threshold }) =>
    ({ code, threshold, phase: 'before', outcomes: 1 })));
  assert.equal(report.reason, 'limit');
  const skipped = { status: 'not-evaluated' } as const;
  const { verification } = summarizeValidation({
    ok: true, stage: 'feasibility', strong: true, diagnostics: [], metrics: {},
    entries: [], features: [], scenarios: [], coverage: skipped, sensitivity: skipped, mutations: skipped, feasibility: report,
  });
  assert.deepEqual(verification.limits.filter(entry => entry.check === 'feasibility'), [
    { check: 'feasibility', label: 'Анализ достиг предела', count: 1, reason: 'limit' },
  ]);
});

test('Логически разрешённая ветвь не помечает другой неизвестный терм как ограниченный', () => {
  const limited = { gt: [{ count: { range: [0, 4_294_967_296] } }, 0] };
  const missing = { absent: { path: 'old.data' } };
  const resolved = { or: [limited, true] };
  const report = analyzeFeasibility(spec([operation('nested'), operation('split')], [
    rule('nested', 'requires', [{ and: [resolved, missing] }]),
    rule('split', 'requires', [resolved]),
    rule('split', 'requires', [missing], 1),
  ]));
  for (const row of report.results) {
    assert.equal(row.status, 'unknown');
    assert.equal(row.reason, 'condition-unknown');
    assert.equal(row.diagnosis?.category, 'incomplete-context');
    assert.equal(row.diagnosis?.limits, undefined);
  }
  assert.equal(report.results[0].conditionObservations?.entries[0]?.condition?.expressionPath, '$.and[1]');
  assert.equal(report.reason, 'unresolved-outcomes');
  assert.deepEqual(report.unknownSummary?.limits, []);
  const unresolved = analyzeFeasibility(spec([operation('keep')], [
    rule('keep', 'requires', [{ and: [limited, resolved] }]),
  ]));
  assert.equal(unresolved.results[0].diagnosis?.category, 'resource-limit');
  assert.deepEqual(unresolved.results[0].diagnosis?.limits, [{ code: 'condition-evaluation-range-items', phase: 'before' }]);
});

test('Текст указывает, какие подробности сокращены в сводке CLI и при сборе', () => {
  const limits: FeasibilityLimit[] = (['operation-rules', 'operation-parameters', 'condition-nodes', 'operation-work'] as const)
    .map(code => ({ code, phase: 'prepare' }));
  const entries = Array.from({ length: 4 }, (_, i) => ({
    phase: 'prepare' as const, verdict: 'unknown' as const, alternative: 'Variant' + i,
    rule: { id: 'condition-' + i, kind: 'requires', source },
  }));
  const feasibility: FeasibilityReport = {
    status: 'partial', reason: 'limit', total: 1, possible: 0, impossible: 0, unknown: 1, diagnostics: [],
    results: [{
      operation: 'check', outcome: 'true', status: 'unknown', reason: 'limit', error: false,
      diagnosis: { category: 'resource-limit', limits },
      conditionObservations: { entries, truncated: true },
    }],
  };
  const {feasibility: compact} = summarizeAnalysisPhases({stage: 'feasibility', feasibility});
  const lines = [...analysisPhaseLines({stage: 'feasibility', feasibility: compact})].join('\n');
  assert.match(lines, /Ещё пределов 1, подробности — --format json/);
  assert.match(lines, /Ещё наблюдений в отчёте 2, подробности — --format json/);
  assert.match(lines, /Наблюдения по исходу сокращены при сборе/);
  assert.match(lines, /вариант Variant1/);
  assert.doesNotMatch(lines, /condition-2|Variant2|\boperation-work\b/);
});

test('Потоковые счётчики включают исходы за пределом списка результатов', () => {
  const operations = Array.from({ length: 10_000 }, (_, i) => operation('invalid' + i));
  const rules = operations.map(op => rule(op.id, 'requires', []));
  const tail = operation('tail', Array.from({ length: 65 }, (_, i) => ({ ...input, name: 'a' + i })));
  const report = analyzeFeasibility(spec([...operations, tail], rules));
  assert.equal(report.results.length, 10_000);
  assert.equal(report.examplesTruncated, true);
  assert.equal(report.unknown, 10_001);
  assert.equal(report.unknownSummary?.counts['invalid-contract'], 10_000);
  assert.equal(report.unknownSummary?.counts['resource-limit'], 1);
  assert.deepEqual(report.unknownSummary?.limits, [
    { code: 'operation-parameters', phase: 'prepare', threshold: 64, outcomes: 1 },
  ]);
});
