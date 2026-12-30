import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { analyzeSpec } from '../src/analysis.mjs';
import { compileSpec } from '../src/compiler.mjs';
import { analyzeCompleteness } from '../src/completeness.mjs';
import { maxLimits, measureComputation, normalizeLimits, withComputeLimits } from '../src/compute-limits.mjs';
import { parseFeature } from '../src/gherkin.mjs';
import type { Diagnostic, Rule } from '../src/model.mjs';
import { boundedOutcomeTypeTests, checkOutcomeConditions } from '../src/outcome-conditions.mjs';
import { topology } from '../src/termination.mjs';
import { simulate } from '../src/trace.mjs';
import { outcomeCheck, requiredStates } from '../src/transition-outcomes.mjs';
import { typeIndex } from '../src/trace-types.mjs';

const base = `import "@spec-validation/contracts";
using Spec;
namespace Service;
@protocol(Phase.Pending) enum Phase { Pending, Ready }
model State { ready: boolean; changed: string[]; }
model Item { id: string; }
@error model Blocked { reason: string; }
@error model Failure { reason: string; }
const current = #{path: "old.data.ready"};
const pending = #{eq: #[#{path: "old.Service.Phase"}, "Pending"]};
const blocked = #{\`is\`: #[#{path: "result"}, "Service.Blocked"]};
const requiredState = #{eq: #[current, #{not: pending}]};
const pendingAccess = #{and: #[blocked, #{eq: #[#{path: "new.data.changed"}, #[]]}]};
const gate = #{and: #[
  #{implies: #[#{not: current}, pendingAccess]},
  #{eq: #[#{path: "new.data.ready"}, #{not: blocked}]},
  #{eq: #[#{inState: "Service.Phase.Ready"}, #{path: "new.data.ready"}]}
]};`;

async function check(t: TestContext, text: string) {
  const root = await mkdtemp(join(tmpdir(), 'spec-outcomes-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.tsp'), base + '\n' + text);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  return { ir, analysis: analyzeSpec(ir) };
}

test('Снимок связывает исход с прежним состоянием, а переход из другого состояния остаётся обязательным', async t => {
  const contract = `@snapshot(State)
    @ensures(requiredState)
    @ensures(gate)
    @transition(Phase.Pending, Phase.Pending, Blocked)
    @transition(Phase.Ready, Phase.Pending, Blocked)
    @transition(Phase.Ready, Phase.Ready, Failure)
    op read(): Item[] | Blocked | Failure;`;
  const { ir, analysis } = await check(t, contract);
  const conclusions = analysis.transitionOutcomes ?? [];
  const exclusions = conclusions.filter(row => row.status === 'forbidden');
  assert.equal(exclusions.length, 2);
  assert.ok(exclusions.every(row => row.state === 'Service.Phase.Pending' && row.reason === 'contract-excludes-outcome'));
  assert.ok(exclusions.every(row => row.rules.some(rule => rule.includes('@ensures:'))));
  assert.deepEqual(analysis.diagnostics.filter(d => d.code === 'transition.missing').map(d => d.state), ['Service.Phase.Ready']);
  assert.equal(conclusions.find(row => row.state === 'Service.Phase.Ready' && !row.transition)?.status, 'unknown');
  const complete = analyzeCompleteness(ir, { transitionOutcomes: conclusions });
  assert.deepEqual(complete.gaps.filter(row => row.check === 'outcomes').map(row => row.state), ['Service.Phase.Ready']);

  const { analysis: withoutState } = await check(t, contract.replace('@ensures(requiredState)', ''));
  assert.equal(withoutState.transitionOutcomes?.filter(row => row.status === 'forbidden').length, 0);
  assert.ok(withoutState.diagnostics.some(d => d.code === 'transition.missing' && d.state === 'Service.Phase.Pending'));

  const { analysis: illegalEdge } = await check(t, contract.replace('@ensures(gate)',
    '@ensures(gate) @transition(Phase.Pending, Phase.Ready, Item[])'));
  assert.ok(illegalEdge.diagnostics.some(d => d.code === 'transition.outcome-conflict' &&
    typeof d.value === 'string' && d.value.endsWith('Item[]')));
  assert.ok(illegalEdge.diagnostics.some(d => d.code === 'transition.missing' && d.state === 'Service.Phase.Pending'));
});

test('Явное разрешение и прямое предусловие обнаруживают потерю всех переходов', async t => {
  const { analysis } = await check(t, `
    @outcome(Phase.Ready, Item, "allowed")
    op declared(): Item;
    @requires(#{inState: "Service.Phase.Ready"})
    op required(): Item;
    @requires(#{inState: "Service.Phase.Ready"})
    @ensures(blocked)
    @ensures(#{not: blocked})
    op inconsistent(): Item | Blocked;
  `);
  const missing = analysis.diagnostics.filter(d => d.code === 'transition.missing');
  assert.deepEqual(missing.map(d => d.operation), ['Service.declared', 'Service.required', 'Service.inconsistent']);
  assert.equal(analysis.transitionOutcomes?.find(row => row.operation === 'Service.declared')?.status, 'allowed');
  const inconsistent = analysis.transitionOutcomes?.filter(row => row.operation === 'Service.inconsistent') ?? [];
  assert.deepEqual(inconsistent.map(row => row.status), ['contradiction', 'contradiction']);
});

test('Явный запрет сверяется с переходом, трассой и остальными исходами', async t => {
  const { ir, analysis } = await check(t, `
    @outcome(Phase.Pending, Blocked, "forbidden")
    @transition(Phase.Pending, Phase.Pending, void)
    op safe(): void | Blocked;
    @outcome(Phase.Pending, Blocked, "forbidden")
    @transition(Phase.Pending, Phase.Pending, Blocked)
    @transition(Phase.Pending, Phase.Pending, void)
    op clash(): void | Blocked;
    @outcome(Phase.Pending, void, "forbidden")
    op impossible(): void;
    @outcome(Phase.Pending, Item, "allowed")
    @outcome(Phase.Pending, Item, "forbidden")
    op disputed(): Item | Blocked;
  `);
  const issues = analysis.diagnostics.filter(d => d.code === 'transition.outcome-conflict');
  assert.deepEqual(issues.map(d => d.operation), ['Service.clash', 'Service.impossible', 'Service.disputed']);
  assert.equal(analysis.transitionOutcomes?.find(row => row.operation === 'Service.safe')?.status, 'forbidden');
  const { scenarios } = parseFeature(`Feature: Declared outcomes
    Scenario: Returned a forbidden value
      When I call Service.safe() as response
      Then response is Service.Blocked
    Scenario: Returned an allowed value
      When I call Service.safe() as response
      Then response is void`);
  const forbidden = simulate(ir, scenarios[0]).diagnostics[0];
  assert.equal(forbidden.code, 'OUTCOME_FORBIDDEN');
  assert.ok(forbidden.rule?.includes('@outcome:'));
  assert.equal(forbidden.state, 'Service.Phase.Pending');
  assert.equal(simulate(ir, scenarios[1]).scenario.status, 'passed');
});

test('Конфликтующий исход сохраняет дугу в топологии и отклоняется при исполнении', async t => {
  const { ir, analysis } = await check(t, `
    @protocol(Route.Start, string, {terminal: [Route.Done]}) enum Route { Start, Done }
    @outcome(Route.Start, Blocked, "forbidden")
    @transition(Route.Start, Route.Done, Blocked)
    @transition(Route.Start, Route.Start, void)
    op finish(): void | Blocked;
  `);
  const protocol = 'Service.Route', from = protocol + '.Start', to = protocol + '.Done';
  const graph = topology(ir).get(protocol)!;
  assert.equal(analysis.metrics.protocols[protocol].edges, graph.graph.size);
  assert.deepEqual(analysis.metrics.protocols[protocol].unreachable, graph.report.unreachable);
  assert.deepEqual(graph.report.canFinish, [from, to]);
  assert.ok(analysis.behavior.hasDirectedEdge(from, to));
  const conflict = analysis.diagnostics.find(d => d.code === 'transition.outcome-conflict');
  assert.equal(conflict?.state, from);
  assert.equal(conflict?.value, 'Service.Blocked');
  assert.ok(analysis.diagnostics.some(d => d.code === 'transition.missing' && d.state === from));
  assert.ok(analyzeCompleteness(ir, { transitionOutcomes: analysis.transitionOutcomes }).gaps.some(row =>
    row.check === 'outcomes' && row.state === from && row.outcome === 'Service.Blocked'));
  const { scenarios, diagnostics } = parseFeature(`Feature: Conflicting terminal edge
    Scenario: The forbidden result cannot enter the terminal
      When I call Service.finish() as step
      Then step is Service.Blocked`);
  assert.deepEqual(diagnostics, []);
  assert.equal(simulate(ir, scenarios[0]).diagnostics[0]?.code, 'OUTCOME_FORBIDDEN');
});

test('Противоречие аргумента и неизвестная специализация не скрывают пропуск', async t => {
  const { analysis } = await check(t, `
    @requires(#{ge: #[#{path: "arg.n"}, 2]})
    @ensures(#{lt: #[#{path: "arg.n"}, 2]})
    @ensures(blocked)
    @transition(Phase.Pending, Phase.Pending, Blocked)
    op contradiction(n: int32): Item | Blocked;
    @ensures(#{gt: #[#{path: "result"}, 0]})
    @transition(Phase.Pending, Phase.Pending, 1)
    op dynamic(): 1 | false;
    @ensures(#{let: #["required", #{eq: #[#{add: #[1, 1]}, 2]}, #{implies: #[#{path: "required"}, blocked]}]})
    @transition(Phase.Pending, Phase.Pending, Blocked)
    op constant(): Item | Blocked;
  `);
  const missing = analysis.diagnostics.filter(d => d.code === 'transition.missing');
  assert.deepEqual(missing.map(d => d.operation), ['Service.contradiction', 'Service.dynamic']);
  assert.ok(analysis.diagnostics.some(d => d.code === 'transition.outcome-conflict' && d.operation === 'Service.contradiction'));
  assert.equal(analysis.transitionOutcomes?.find(row => row.operation === 'Service.dynamic')?.status, 'unknown');
  assert.equal(analysis.transitionOutcomes?.find(row => row.operation === 'Service.constant')?.status, 'forbidden');
});

test('Общие формулы длинной цепочки let сохраняют пропуск и конфликт', async t => {
  const read = (index: number) => `#{path: "level${index}"}`;
  let condition = read(18);
  for (let level = 18; level > 0; level--) {
    const branch = `#{and: #[${read(level - 1)}, #{path: "arg.flag"}]}`;
    condition = `#{let: #["level${level}", #{and: #[${branch}, ${branch}]}, ${condition}]}`;
  }
  condition = `#{let: #["level0", #{path: "arg.flag"}, ${condition}]}`;
  const { analysis } = await check(t, `
    const repeated = ${condition};
    @ensures(repeated)
    @transition(Phase.Pending, Phase.Pending, Blocked)
    op possible(flag: boolean): Item | Blocked;
    @requires(#{path: "arg.flag"})
    @ensures(#{not: repeated})
    @transition(Phase.Pending, Phase.Pending, Blocked)
    op impossible(flag: boolean): Item | Blocked;
  `);
  const missing = analysis.diagnostics.filter(d => d.code === 'transition.missing');
  assert.deepEqual(missing.map(d => [d.operation, d.reason]), [
    ['Service.possible', undefined], ['Service.impossible', undefined],
  ]);
  const outcomes = analysis.transitionOutcomes ?? [];
  assert.equal(outcomes.find(row => row.operation === 'Service.possible')?.reason, 'no-proof');
  const conflict = analysis.diagnostics.find(d => d.code === 'transition.outcome-conflict' &&
    d.operation === 'Service.impossible');
  assert.equal(conflict?.reason, 'inconsistent-contract');
  assert.ok(conflict?.rules?.some(rule => rule.includes('@requires:')));
  assert.ok(conflict?.rules?.some(rule => rule.includes('@ensures:')));
});

test('Ссылка сохраняет метку производного непрозрачного скаляра', async t => {
  const { ir, analysis } = await check(t, `
    scalar Token;
    scalar Derived extends Token;
    enum Site { make }
    op make(): Derived;
    const answer = #{path: "result"};
    const derived = #{and: #[
      #{\`is\`: #[answer, "Service.Derived"]},
      #{isAssignable: #[answer, "Service.Derived"]},
      #{isAssignable: #[answer, "Service.Token"]},
      #{not: #{\`is\`: #[answer, "Service.Token"]}},
      #{not: #{\`is\`: #[answer, "object"]}}
    ]};
    @call(Site.make, make)
    @ensures(#{or: #[blocked, derived]})
    @transition(Phase.Pending, Phase.Pending, Blocked)
    @transition(Phase.Pending, Phase.Pending, Token)
    op issue(): Token | Blocked;
    @ensures(#{isAssignable: #[answer, "Service.Token"]})
    @transition(Phase.Pending, Phase.Pending, Token)
    op tokenOnly(): Token | Blocked;
    @ensures(#{\`is\`: #[answer, "object"]})
    @transition(Phase.Pending, Phase.Pending, Blocked)
    op objectOnly(): Token | Blocked;
  `);
  assert.deepEqual(analysis.diagnostics.filter(d => d.operation === 'Service.issue'), []);
  const outcomes = analysis.transitionOutcomes ?? [];
  assert.equal(outcomes.find(row => row.operation === 'Service.tokenOnly' && row.outcome === 'Service.Blocked')?.status, 'forbidden');
  assert.equal(outcomes.find(row => row.operation === 'Service.objectOnly' && row.outcome === 'Service.Token')?.status, 'forbidden');
  const { scenarios, diagnostics } = parseFeature(`Feature: Derived opaque result
    Scenario: Parent preserves the child result
      When I call Service.issue() as parent
      And I call Service.make() as child at parent.Service.Site.make
      Then child is Service.Derived = {"$opaque":"token"}
      And parent is Service.Token = $child`);
  assert.deepEqual(diagnostics, []);
  assert.equal(simulate(ir, scenarios[0]).scenario.status, 'passed');
});

test('Ссылка на поле результата может сохранить метку вложенного объединения', async t => {
  const { ir, analysis } = await check(t, `
    model Entry { id: string; }
    model Named extends Entry {}
    model Numbered extends Entry {}
    union Entries { named: Named, numbered: Numbered }
    model Envelope { data: Entries; }
    enum Site { make }
    op make(): Envelope;
    const answer = #{path: "result"};
    @call(Site.make, make)
    @ensures(#{or: #[blocked, #{and: #[
      #{\`is\`: #[answer, "Service.Entries"]},
      #{not: #{isAssignable: #[answer, "Service.Entry"]}}
    ]}]})
    @transition(Phase.Pending, Phase.Pending, Blocked)
    @transition(Phase.Pending, Phase.Pending, Entry)
    op issue(): Entry | Blocked;
  `);
  assert.deepEqual(analysis.diagnostics.filter(d => d.operation === 'Service.issue'), []);
  const { scenarios, diagnostics } = parseFeature(`Feature: Union field result
    Scenario: Parent returns the field of a child result
      When I call Service.issue() as parent
      And I call Service.make() as child at parent.Service.Site.make
      Then child is Service.Envelope = {"data":{"id":"entry"}}
      And parent is Service.Entry = $child.data`);
  assert.deepEqual(diagnostics, []);
  assert.equal(simulate(ir, scenarios[0]).scenario.status, 'passed');
});

const from = 'Service.Phase.Pending', to = 'Service.Phase.Ready';
const outcomeRule = (id: string, kind: string, ...args: unknown[]): Rule => ({ id, kind, args,
  owner: 'run', source: { file: 'main.tsp', line: 1, column: 1 } });

function checkOutcomeGroup(returns: string[], options: {
  annotations?: Rule[]; declarations?: Rule[]; edges?: Rule[]; invalid?: Rule[]; selected?: string;
  limits?: Record<string, number>;
} = {}) {
  const { annotations = [], declarations = [], edges = [], invalid = [], selected, limits } = options;
  const operation = { id: 'run', parameters: [], returns };
  const assess = outcomeCheck(typeIndex({ operations: [operation], types: [], rules: [] }), () => false);
  const diagnostics: Diagnostic[] = [];
  const { value, usage } = withComputeLimits(normalizeLimits(limits), () => measureComputation(() => assess({
    operation, state: from, states: [from, to], anchor: edges[0] ?? annotations[0] ?? declarations[0] ?? invalid[0], applicable: true,
    outcome: selected, annotations, declarations, transitions: edges, declaredTransitions: edges, invalid, contradictory: [],
    report: (rule, code, message, severity = 'error', details) => diagnostics.push({ code, message, severity, rule: rule.id, ...details }),
  })));
  return { ...value, diagnostics, work: usage['outcome-work'] };
}

const resultIs = (value: number | boolean) => ({ eq: [{ path: 'result' }, value] });
const largeCondition = { and: Array.from({ length: 600 }, () => true) };

test('Предел одного исхода сохраняет выводы, конфликты и счётчики соседних исходов', () => {
  const common = outcomeRule('availability', 'ensures', { if: [resultIs(0), largeCondition,
    { if: [resultIs(5), largeCondition, { not: resultIs(1) }] }] });
  const expected = outcomeRule('expected-key', 'ensures', { implies: [resultIs(4), { eq: [{ path: 'arg.key' }, 1] }] });
  const covered = outcomeRule('covered', 'transition', from, from, '0');
  const conflict = outcomeRule('conflicting-edge', 'transition', from, from, '4', {}, { eq: [{ path: 'arg.key' }, 2] });
  const allowed = outcomeRule('declaration', 'outcome', from, '2', 'allowed');
  const { rows, diagnostics, work } = checkOutcomeGroup(['0', '1', '2', '3', '4', '5'], {
    annotations: [common, expected], declarations: [allowed], edges: [covered, conflict], limits: { 'outcome-work': 400 },
  });
  assert.deepEqual(rows.map(row => [row.outcome, row.status, row.reason, row.transition]), [
    ['0', 'unknown', 'limit', 'covered'], ['1', 'forbidden', 'contract-excludes-outcome', undefined],
    ['2', 'allowed', 'declared-allowed', undefined], ['3', 'unknown', 'no-proof', undefined],
    ['4', 'contradiction', 'conflicting-outcome', undefined], ['5', 'unknown', 'limit', undefined],
  ]);
  assert.deepEqual(rows[1].rules, ['availability']);
  assert.deepEqual(diagnostics.filter(d => d.code === 'transition.outcome-conflict').map(d => d.value), ['4']);
  assert.deepEqual(diagnostics.find(d => d.code === 'transition.missing')?.transitionMissing,
    { total: 4, allowed: 1, unknown: 1, limited: 1 });
  assert.deepEqual(diagnostics.filter(d => d.code === 'transition.outcome-limit').map(d => [d.value, d.limit]), [['0', 400]]);
  assert.equal(work.hits, 2);
  assert.equal(work.expensive.length, 6);
});

test('Один бюджет учитывает допустимость и дуги, сохраняя установленный конфликт', () => {
  const before = outcomeRule('require', 'requires', { eq: [{ path: 'arg.key' }, 1] });
  const good = outcomeRule('good', 'transition', from, from, '0');
  const rejected = outcomeRule('rejected', 'transition', from, from, '0', {}, { eq: [{ path: 'arg.key' }, 0] });
  const expensive = outcomeRule('expensive', 'transition', from, from, '0', {}, largeCondition);
  const baseline = checkOutcomeGroup(['0'], { annotations: [before], edges: [good, rejected] });
  const { rows, diagnostics, work } = checkOutcomeGroup(['0'], {
    annotations: [before], edges: [good, rejected, expensive], limits: { 'outcome-work': baseline.work.total + 1 },
  });
  assert.deepEqual(rows.map(row => [row.status, row.reason, row.transition, row.rules]),
    [['contradiction', 'conflicting-outcome', 'good', ['require', 'rejected']]]);
  assert.deepEqual(diagnostics.map(d => [d.code, d.rule]), [
    ['transition.outcome-conflict', 'rejected'], ['transition.outcome-limit', 'expensive'],
  ]);
  assert.equal(work.hits, 1);
  assert.equal(work.total, baseline.work.total + 1);
});

test('Точечный вывод включает покрытый исход и вычисляет только нужные альтернативы', () => {
  const wide = Array.from({ length: 257 }, (_, i) => String(i));
  const annotation = outcomeRule('only-one', 'ensures', resultIs(1));
  const edge = outcomeRule('edge', 'transition', from, from, '1');
  const compact = checkOutcomeGroup(wide, { annotations: [annotation], edges: [edge], selected: '1' });
  assert.deepEqual(compact.rows.map(row => [row.outcome, row.reason, row.transition]), [['1', 'no-proof', 'edge']]);
  assert.deepEqual(compact.diagnostics, []);
  assert.deepEqual(compact.work.expensive.map(entry => entry.outcome), ['1']);

  const excluded = checkOutcomeGroup(['0', '1', '2'], { annotations: [annotation], selected: '0' });
  assert.deepEqual(excluded.rows.map(row => [row.outcome, row.status]), [['0', 'forbidden']]);
  assert.deepEqual(excluded.diagnostics, []);
  assert.deepEqual(excluded.work.expensive.map(entry => entry.outcome).sort(), ['0', '1']);

  const conditional = outcomeRule('conditional', 'ensures', { if: [resultIs(1), largeCondition, false] });
  const partial = checkOutcomeGroup(['0', '1', '2'], { annotations: [conditional], selected: '0', limits: { 'outcome-work': 100 } });
  assert.deepEqual(partial.rows.map(row => [row.outcome, row.status]), [['0', 'forbidden']]);
  assert.deepEqual(partial.diagnostics.map(d => [d.code, d.value]), [['transition.outcome-limit', '0']]);
  assert.match(partial.diagnostics[0].message, /исхода 1/);
});

test('Компактный подсчёт сохраняет явный запрет и выявляет исключение всей сигнатуры', () => {
  const wide = Array.from({ length: 257 }, (_, i) => String(i));
  const annotation = outcomeRule('annotation', 'ensures', true);
  const declaration = (outcome: string) => outcomeRule('forbid-' + outcome, 'outcome', from, outcome, 'forbidden');
  const mixed = checkOutcomeGroup(wide, { annotations: [annotation], declarations: [declaration('0')] });
  assert.equal(mixed.rows.find(row => row.outcome === '0')?.reason, 'declared-forbidden');
  assert.deepEqual(mixed.diagnostics.find(d => d.code === 'transition.missing')?.transitionMissing,
    { total: 256, allowed: 0, unknown: 0, limited: 256 });
  assert.equal(mixed.work.total, 0);
  const all = checkOutcomeGroup(wide, { declarations: wide.map(declaration) });
  assert.ok(all.rows.every(row => row.reason === 'inconsistent-contract'));
  assert.deepEqual(all.diagnostics.filter(d => d.code === 'transition.outcome-conflict').map(d => d.reason), ['inconsistent-contract']);
  assert.equal(all.diagnostics[0].rules?.length, wide.length);
});

test('Лимит исходного условия не применяется повторно после подстановки значения', () => {
  const annotation = outcomeRule('must-return-true', 'ensures', resultIs(true));
  const { rows, diagnostics } = checkOutcomeGroup(['true', 'false'], {
    annotations: [annotation], selected: 'false', limits: { 'condition-nodes': 4, 'condition-depth': 1 },
  });
  assert.deepEqual(rows.map(row => [row.outcome, row.reason]), [['false', 'contract-excludes-outcome']]);
  assert.deepEqual(diagnostics, []);
});

test('Глубокая охрана сохраняет предупреждение при объявленном переходе', () => {
  let guard: unknown = { path: 'arg.key' };
  for (let i = 0; i < 100; i++) guard = { not: guard };
  const deep = outcomeRule('deep', 'transition', from, from, '0', {}, guard);
  const simple = outcomeRule('simple', 'transition', from, from, '1');
  const { rows, diagnostics, work } = checkOutcomeGroup(['0', '1'], { edges: [deep, simple] });
  assert.deepEqual(rows.map(row => [row.outcome, row.reason, row.transition]), [['0', 'limit', 'deep']]);
  assert.deepEqual(diagnostics.map(d => [d.code, d.rule, d.value]), [['transition.outcome-limit', 'deep', '0']]);
  assert.match(diagnostics[0].message, /глубина условий/);
  assert.equal(work.hits, 1);
});

test('Поиск проходит более 140 решений и останавливается по бюджету работы', () => {
  const wide = outcomeRule('wide', 'ensures', { and: Array.from({ length: 150 }, (_, i) => ({
    or: [{ path: 'arg.first' + i }, { path: 'arg.second' + i }],
  })) });
  const edge = outcomeRule('edge', 'transition', from, from, '0');
  const options = { annotations: [wide], edges: [edge], selected: '0' };
  const full = checkOutcomeGroup(['0'], options);
  assert.deepEqual(full.rows.map(row => [row.status, row.reason, row.transition]), [['unknown', 'no-proof', 'edge']]);
  assert.deepEqual(full.diagnostics, []);
  assert.equal(full.work.hits, 0);

  const limited = checkOutcomeGroup(['0'], { ...options, limits: { 'outcome-work': 3_000 } });
  assert.deepEqual(limited.rows.map(row => [row.status, row.reason, row.transition]), [['unknown', 'limit', 'edge']]);
  assert.deepEqual(limited.diagnostics.map(d => [d.code, d.limit]), [['transition.outcome-limit', 3_000]]);
  assert.match(limited.diagnostics[0].message, /число шагов/);
  assert.equal(limited.work.hits, 1);
});

function solveConditions(before: Rule[], after: Rule[], limit = 50_000) {
  const testResult = boundedOutcomeTypeTests(typeIndex({ operations: [], types: [], rules: [] }));
  let used = 0;
  const answer = checkOutcomeConditions({ protocol: 'Service.Phase', from, to, outcome: '0', before, after },
    () => true, testResult, (count = 1) => {
      if (used + count > limit) return false;
      used += count;
      return true;
    });
  return { answer, used };
}

test('Откат восстанавливает условия и объединяет основания обеих ветвей', () => {
  const path = (name: string) => ({ path: 'arg.' + name });
  const forced = outcomeRule('forced', 'requires', { not: path('flag') });
  const first = outcomeRule('first', 'ensures', { or: [path('a'), path('b')] });
  const positive = outcomeRule('positive', 'ensures', { or: [{ not: path('a') }, path('flag')] });
  const negative = outcomeRule('negative', 'ensures', { or: [{ not: path('b') }, path('flag')] });
  assert.deepEqual(solveConditions([forced], [first, positive]).answer, { status: 'possible' });
  const after = [first, positive, negative];
  const full = solveConditions([forced], after);
  assert.equal(full.answer.status, 'impossible');
  assert.deepEqual([...full.answer.rules].map(rule => rule.id), ['first', 'forced', 'negative', 'positive']);
  assert.deepEqual(solveConditions([forced], after, full.used - 1).answer, { status: 'limit', reason: 'work' });
});

function deepBindings(initial: unknown, wrap: (value: unknown) => unknown, body: (value: unknown) => unknown) {
  // Глубина AST ограничена, но после подстановки разворачиваются 4465 обёрток.
  let expression = body({ path: 'v93' });
  for (let i = 93; i >= 0; i--) {
    let binding = i ? { path: 'v' + (i - 1) } : initial;
    for (let j = 0; j < 94 - i; j++) binding = wrap(binding);
    expression = { let: ['v' + i, binding, expression] };
  }
  return expression;
}

test('Глубокая формула после подстановки let вычисляется в пределах бюджета', () => {
  const a = { path: 'arg.a' }, b = { path: 'arg.b' };
  const falseA = outcomeRule('false-a', 'requires', { not: a });
  const trueB = outcomeRule('true-b', 'requires', b);
  const deep = outcomeRule('deep-formula', 'requires', deepBindings(a, value => ({ xor: [value, b] }),
    value => ({ not: value })));
  const before = [falseA, trueB, deep];
  const { answer } = solveConditions(before, [], maxLimits['outcome-work']);
  assert.equal(answer.status, 'impossible');
  assert.deepEqual(answer.rules, new Set(before));
  assert.deepEqual(solveConditions(before, [], 40_000).answer, { status: 'limit', reason: 'work' });
});

test('Глубокий массив после подстановки let учитывается в бюджете', () => {
  const deep = outcomeRule('deep-array', 'requires', deepBindings(0, value => [value], value => ({ eq: [value, []] })));
  assert.deepEqual(solveConditions([deep], [], maxLimits['outcome-work']).answer, { status: 'possible' });
  assert.deepEqual(solveConditions([deep], [], 11_000).answer, { status: 'limit', reason: 'work' });
});

test('Выбор исходного состояния ограничен размером графа предусловия', () => {
  const cyclic: { and: unknown[] } = { and: [] };
  cyclic.and.push(cyclic, { inState: from });
  assert.deepEqual(requiredStates(outcomeRule('cyclic', 'requires', cyclic)), [from]);

  let shared: unknown = { eq: [{ old: 'Service.Phase' }, 'Ready'] };
  for (let i = 0; i < 30; i++) shared = { and: [shared, shared] };
  assert.deepEqual(requiredStates(outcomeRule('shared', 'requires', shared)), [to]);
});

test('Ошибочные условия представлены одной ссылкой на исход и полным списком в диагностике', () => {
  const invalid = Array.from({ length: 300 }, (_, i) => outcomeRule('invalid-' + i, 'ensures', {}));
  const edge = outcomeRule('edge', 'transition', from, from, '1');
  const policy = outcomeRule('policy', 'outcome', from, '0', 'allowed');
  for (const [size, declarations] of [[4, [policy]], [257, [policy]], [257, []]] as const) {
    const outcomes = Array.from({ length: size }, (_, i) => String(i));
    const { rows, diagnostics, work } = checkOutcomeGroup(outcomes, { edges: [edge], declarations: [...declarations], invalid });
    assert.ok(rows.length);
    for (const row of rows) {
      assert.equal(row.status, 'unknown');
      assert.equal(row.reason, 'invalid-condition');
      assert.deepEqual(row.rules, ['invalid-0']);
    }
    const missing = diagnostics.find(d => d.code === 'transition.missing');
    assert.deepEqual(missing?.rules, invalid.map(rule => rule.id));
    assert.deepEqual(missing?.transitionMissing, { total: size - 1, allowed: 0, unknown: 0, limited: 0 });
    assert.equal(work.total, 0);
  }
});
