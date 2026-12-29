import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { analyzeCompleteness } from '../src/completeness.mjs';
import { analyzeDataFlow, missingDataFlow } from '../src/dataflow.mjs';
import { analyzeResources } from '../src/resources.mjs';
import { analyzeFormalization, analyzeSpec, compileSpec, parseFeature, simulate } from '../src/index.mjs';
import type { Rule, Spec } from '../src/model.mjs';

const source = (line: number, column = 1) => ({ file: 'main.tsp', line, column });
const op = (id: string, parameters: string[] = [], ...returns: string[]) => ({
  id, parameters: parameters.map(name => ({ name, type: 'string', optional: false })),
  returns: returns.length ? returns : ['void'], source: source(1),
});
const rule = (line: number, owner: string, kind: string, ...args: unknown[]): Rule =>
  ({ owner, kind, id: 'r' + line, source: source(line), args });
const empty = (): Spec => ({
  diagnostics: [], operationAliases: {}, types: [], formalizationExceptions: [], operations: [], rules: [],
});

async function compile(t: TestContext, content: string) {
  const root = await mkdtemp(join(tmpdir(), 'spec-completeness-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.tsp'), 'import "@spec-validation/contracts"; using Spec; namespace App;\n' + content);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  return ir;
}

test('типы полей, параметров и исходов учитывают вложения, циклы, наследование и точные координаты', async t => {
  const ir = await compile(t, `model Unused { arbitrary: unknown; }
model Base {
  value: unknown;
}
model Item extends Base { label: string; }
model Container { next?: Container; docs: Item[]; }
op read(v: Container, again: Container,
  raw: unknown[], pair: [string, unknown], table: Record<unknown>): unknown;
op ok(input: string): string;`);
  const { structural, gaps } = analyzeCompleteness(ir);
  const { parameters, fields, results } = structural.categories;
  assert.deepEqual([parameters.checked, parameters.total], [3, 6]);
  assert.deepEqual([results.checked, results.total], [1, 2]);
  assert.deepEqual([fields.checked, fields.total], [3, 4]);
  assert.equal(structural.percent, 100 * 7 / 12);
  const unknown = gaps.filter(g => g.graph === 'structural');
  assert.ok(unknown.every(g => g.reason === 'unknown-type'));
  assert.deepEqual(unknown.map(g => [g.owner, g.parameter ?? g.outcome ?? g.field]), [
    ['App.read', 'raw'], ['App.read', 'pair'], ['App.read', 'table'],
    ['App.read', 'unknown'], ['App.Base', 'value'],
  ]);
  assert.deepEqual(unknown[0].source, source(9, 3));
  assert.deepEqual(unknown[4].source, source(4, 3));
  assert.deepEqual(unknown[3].source, source(8));
});

test('пересечение сохраняет исходные поля без копий в знаменателе и в списке пробелов', async t => {
  const ir = await compile(t, `model Item { value: unknown; }
model Note { x: string; }
alias Both = Item & Note;
@requires(#{exists: #{path: "arg.inp"}}) op run(inp: Both): void;`);
  const { structural, gaps } = analyzeCompleteness(ir);
  assert.deepEqual([structural.checked, structural.total, structural.percent], [2, 3, 200 / 3]);
  assert.equal(structural.categories.fields.total, 2);
  assert.deepEqual(gaps.map(g => [g.owner, g.field, g.source]), [['App.Item', 'value', source(2, 14)]]);
});

test('поведение отличает невыполнимое обязательство от отсутствующего и группирует ветви по исходу', async t => {
  const ir = await compile(t, `@requires(false) op denied(): void;
@requires(#{path:"arg.ok"}) @requires(#{not:#{path:"arg.ok"}}) op both(ok:boolean):void;
@ensures(true) op marked():void;
op untold():void;
@protocol(P.Start, string, {terminal:[P.Done]})
enum P { Start, Waiting, Done }
@transition(P.Start, P.Waiting, true) op open():true | false;`);
  const { diagnostics } = analyzeSpec(ir);
  assert.equal(diagnostics.filter(d => d.code === 'condition.contradiction').length, 2);
  const before = structuredClone(diagnostics);
  const { behavior, gaps } = analyzeCompleteness(ir, { diagnostics });
  const { operations, states, outcomes } = behavior.categories;
  assert.deepEqual(diagnostics, before);
  assert.deepEqual([operations.checked, operations.total], [3, 5]);
  assert.deepEqual([states.checked, states.total, outcomes.checked, outcomes.total], [2, 3, 1, 2]);
  assert.deepEqual(gaps.map(g => [g.check, g.reason, g.owner, g.source]), [
    ['operations', 'no-checkable-rule', 'App.marked', source(4)],
    ['operations', 'no-rule', 'App.untold', source(5)],
    ['states', 'no-exit', 'App.P', source(6)],
    ['outcomes', 'no-transition', 'App.open', source(8)],
  ]);
  assert.equal(gaps[2].state, 'App.P.Waiting');
  assert.deepEqual([gaps[3].state, gaps[3].outcome], ['App.P.Start', 'false']);
  const transition = ir.rules.find(r => r.kind === 'transition')!;
  ir.rules.push({ ...transition, id: 'again' }, rule(10, 'App.open', 'transition', 'App.P.Start', 'App.P.Done', 'false'));
  const repeated = analyzeCompleteness(ir, { diagnostics }).behavior.categories.outcomes;
  assert.deepEqual([repeated.checked, repeated.total], [2, 2]);
});

test('прямой API учитывает ложное выражение без изменения формализации', () => {
  const ir = empty();
  ir.operations = [op('denied'), op('marker')];
  ir.rules = [rule(1, 'denied', 'requires', { eq: [1, 2] }), rule(2, 'marker', 'requires', true)];
  assert.equal(analyzeFormalization(ir).operations.covered, 0);
  assert.deepEqual(analyzeCompleteness(ir).gaps.map(g => g.owner), ['marker']);
});

function links() {
  const ir = empty();
  ir.operations = [op('read', ['key'], 'string'), op('save', ['id'], 'string'), op('run', ['source'], 'string')];
  ir.rules = [
    rule(2, 'read', 'ensures', { eq: [{ path: 'result' }, { path: 'arg.key' }] }),
    rule(3, 'save', 'ensures', { eq: [{ path: 'result' }, { path: 'arg.id' }] }),
    rule(4, 'run', 'call', 'S.read', 'read'),
    rule(5, 'run', 'call', 'S.save', 'save', { after: 'S.read' }),
    rule(6, 'run', 'inputFlow', 'run::parameters.source', 'S.read', 'read::parameters.key'),
    rule(7, 'run', 'returnFlow', 'S.save', 'string', 'string'),
  ];
  return ir;
}

function run(ir: Spec, id = '$a') {
  const parsed = parseFeature(`Feature: Links
Scenario: References
When I call run(source="x") as p
And I call read(key=$p::arg.source) as a at p.S.read
Then a is string = "x"
When I call save(id=${id}) as b at p.S.save
Then b is string = "x"
And p is string = $b`, 'case.feature');
  assert.deepEqual(parsed.diagnostics, []);
  const { graph, scenario, diagnostics } = simulate(ir, parsed.scenarios[0]);
  assert.deepEqual(diagnostics, []);
  assert.equal(scenario.status, 'passed');
  return { graph, scenarios: [scenario] };
}

test('два открытых конца дают 50%, ссылка без правила считается отдельно, DATAFLOW_GAP не дублируется', () => {
  const ir = links(), snapshot = structuredClone(ir);
  const observed = run(ir, '"x"');
  const dataflow = analyzeDataFlow(ir, observed);
  assert.deepEqual(dataflow.diagnostics.map(d => d.code), ['DATAFLOW_GAP']);
  const literal = analyzeCompleteness(ir, { ...observed, dataflow });
  assert.deepEqual([literal.data.total, literal.data.checked, literal.data.missing, literal.data.percent], [4, 2, 2, 50]);
  assert.deepEqual(literal.gaps.map(g => [g.rule, g.owner, g.site, g.parameter ?? g.outcome, g.source]), [
    ['r5', 'run', 'S.save', 'id', source(5)], ['r4', 'run', 'S.read', 'string', source(4)],
  ]);
  assert.equal(literal.data.categories.transfers.percent, 100);
  assert.equal('diagnostics' in literal, false);
  assert.deepEqual(ir, snapshot);
  const reference = analyzeCompleteness(ir, run(ir));
  assert.equal(reference.data.percent, 50);
  assert.equal(reference.data.categories.inputs.percent, 50);
  assert.equal(reference.data.categories.results.percent, 50);
  assert.equal(reference.data.categories.transfers.percent, 200 / 3);
  assert.equal(reference.gaps.length, 3);
  const gap = reference.gaps[2];
  assert.deepEqual([gap.reason, gap.scenario, gap.parameter, gap.source],
    ['no-transfer-rule', 'case.feature:2', 'id', { file: 'case.feature', line: 6, column: 1 }]);
  ir.rules.push(rule(8, 'run', 'flow', 'S.read', 'string', 'S.save', 'save::parameters.id'));
  const full = analyzeCompleteness(ir, run(ir));
  assert.deepEqual(full.gaps, []);
  assert.deepEqual([full.structural.percent, full.data.percent, full.behavior.percent], [100, 100, 100]);
});

test('пустые знаменатели, неполный граф и отключение анализаторов различимы', () => {
  const missing = analyzeCompleteness(empty());
  assert.equal(missing.status, 'not-evaluated');
  assert.equal(missing.data.reason, 'no-calls');
  assert.equal(missing.structural.percent, null);
  assert.equal(missing.behavior.percent, null);
  assert.deepEqual(missing.gaps, []);
  const ir = links(), suite = run(ir);
  assert.equal(analyzeCompleteness(ir).data.categories.transfers.reason, 'no-scenarios');
  const skip = analyzeCompleteness(ir, { ...suite, skip: ['dataflow', 'resources'] });
  assert.equal(skip.data.reason, 'skip:dataflow');
  assert.equal(skip.behavior.categories.resources.reason, 'skip:resources');
  assert.deepEqual(skip.gaps, []);
  const noTrace = analyzeCompleteness(ir, { ...suite, skip: ['gherkin', 'scenarios'] });
  assert.equal(noTrace.data.categories.transfers.reason, 'skip:gherkin');
  assert.equal(noTrace.data.percent, 50);
  const dataflow = analyzeDataFlow(ir, suite);
  const specOnly = analyzeCompleteness(ir, { ...suite, dataflow, specOnly: true });
  assert.equal(specOnly.data.categories.transfers.reason, 'spec-only');
  assert.equal(specOnly.data.categories.transfers.total, 0);
  assert.equal(specOnly.gapCount, 2);
  const rejected = analyzeCompleteness(ir, { ...suite, dataflow, checkError: true });
  assert.equal(rejected.status, 'partial');
  assert.equal(rejected.reason, 'check-error');
  assert.equal(rejected.data.categories.transfers.reason, 'check-error');
  assert.equal(rejected.data.percent, 50);
  assert.equal(rejected.gapCount, 2);
  suite.graph.dropEdge(suite.graph.findEdge((_, edge) => edge.kind === 'dataFlow' && edge.parameter === 'id')!);
  assert.equal(analyzeCompleteness(ir, { ...suite, dataflow }).data.categories.transfers.missing, 1);
  const partial = analyzeCompleteness(ir, suite);
  assert.equal(partial.status, 'partial');
  assert.equal(partial.data.categories.transfers.reason, 'incomplete-graph');
  assert.equal(partial.data.categories.transfers.percent, null);
  assert.equal(partial.data.categories.inputs.percent, 50);
  assert.equal(partial.data.percent, 50);
  assert.equal(partial.gaps.length, 2);
  const limited = analyzeDataFlow(ir);
  limited.status = 'partial';
  limited.reason = 'limit';
  limited.inputs.percent = limited.results.percent = null;
  const result = analyzeCompleteness(ir, { dataflow: limited });
  assert.equal(result.data.reason, 'limit');
  assert.equal(result.data.percent, null);
  assert.deepEqual([result.data.total, result.data.checked, result.data.missing, result.data.unchecked], [4, 2, 0, 2]);
  assert.deepEqual(result.gaps, []);
});

test('ошибка условия указывает на правило, несовместимая передача не закрывает вопросы входа и исхода', async t => {
  const ir = await compile(t, `enum S { first, second }
@idempotent
@requires(#{path:"arg.missing"}) op read():string;
op save(y:int32):void;
@call(S.first,read)
@call(S.second,save)
@flow(S.first,string,S.second,save::parameters.y)
op run():void;`);
  const { diagnostics } = analyzeSpec(ir);
  const error = diagnostics.find(d => d.code === 'condition.path')!;
  assert.ok(error && diagnostics.some(d => d.code === 'flow.type'));
  const before = structuredClone(diagnostics), dataflow = analyzeDataFlow(ir);
  const info = analyzeCompleteness(ir, { diagnostics, checkError: true, dataflow });
  assert.deepEqual(diagnostics, before);
  assert.equal(info.status, 'partial');
  assert.equal(info.reason, 'check-error');
  assert.equal(info.structural.percent, 100);
  assert.equal(info.data.percent, 0);
  assert.equal(info.behavior.categories.operations.checked, 1);
  const gap = info.gaps.find(g => g.owner === 'App.read')!;
  assert.deepEqual([gap.reason, gap.message, gap.rule, gap.source], [error.code, error.message, error.rule, source(4)]);
  assert.deepEqual(info.gaps.filter(g => g.graph === 'data').map(g => [g.reason, g.site, g.source]), [
    ['no-source', 'App.S.second', source(7)], ['no-consumer', 'App.S.first', source(6)],
  ]);
});

test('утечка проверена, неоднозначная привязка ресурса показана один раз, предел отделён от пробелов', () => {
  const ir = empty();
  ir.types = [{ id: 'Ticket', kind: 'Scalar' }];
  ir.operations = [op('run'), op('open', [], 'Ticket'), op('close', ['ticket'])];
  ir.operations[2].parameters[0].type = 'Ticket';
  ir.rules = [rule(2, 'open', 'acquires', 'Ticket'), rule(3, 'close', 'releases', 'Ticket')];
  assert.equal(analyzeCompleteness(ir).behavior.categories.resources.reason, 'no-resource-context');
  ir.rules.push(rule(4, 'run', 'call', 'S.open', 'open'));
  const resources = analyzeResources(ir);
  assert.equal(resources.contracts.leaks, 1);
  const leak = analyzeCompleteness(ir, { resources });
  assert.equal(leak.behavior.categories.resources.percent, 100);
  assert.equal(leak.gaps.some(g => g.graph === 'behavior'), false);
  ir.rules.push(rule(5, 'run', 'call', 'S.close', 'close', { after: 'S.open' }));
  const unknown = analyzeCompleteness(ir);
  assert.equal(unknown.behavior.categories.resources.missing, 1);
  const gap = unknown.gaps.find(g => g.check === 'resources')!;
  assert.deepEqual([gap.reason, gap.owner, gap.rule, gap.operation, gap.source],
    ['resource-unknown', 'close', 'r3', 'run', source(5)]);
  ir.rules.push(rule(6, 'run', 'flow', 'S.open', 'Ticket', 'S.close', 'close::parameters.ticket'));
  assert.deepEqual(analyzeCompleteness(ir).gaps, []);
  const partial = analyzeCompleteness(ir, { resources: { ...analyzeResources(ir), status: 'partial', eventsPartial: true } });
  assert.equal(partial.status, 'partial');
  assert.equal(partial.behavior.categories.resources.reason, 'incomplete-events');
  assert.equal(partial.behavior.percent, null);
  assert.deepEqual(partial.gaps, []);
});

test('неизвестная охрана вызова учитывает все затронутые правила ресурса один раз', () => {
  const ir = empty();
  ir.operations = [op('run', ['flag']), op('work')];
  ir.operations[0].parameters[0].type = 'boolean';
  ir.rules = [rule(2, 'work', 'acquires', '"shared"'), rule(3, 'work', 'releases', '"shared"'),
    rule(4, 'run', 'call', 'S.work', 'work', { when: { path: 'arg.flag' } })];
  const resources = analyzeResources(ir);
  assert.equal(resources.findings[0].rule, 'r4');
  assert.deepEqual(resources.findings[0].rules, ['r4', 'r2', 'r3']);
  const { behavior, gaps } = analyzeCompleteness(ir, { resources });
  assert.equal(behavior.categories.resources.missing, 2);
  assert.equal(behavior.categories.resources.percent, 0);
  assert.deepEqual(gaps.map(g => [g.owner, g.rule, g.blocker, g.source]), [
    ['work', 'r2', 'r4', source(4)], ['work', 'r3', 'r4', source(4)],
  ]);
});

test('компактный индекс раскрывает все 43 398 пропусков, доля 1636/45034 остаётся точной', () => {
  const ir = empty();
  const names = (width: number) => Array.from({ length: width }, (_, i) => 'p' + i);
  ir.operations = [op('run', ['source']), op('wide', names(26), 'string'), op('tail', names(862))];
  for (let i = 0; i < 1636; i++) {
    const site = 'S.step' + i;
    ir.rules.push(rule(2 * i + 1, 'run', 'call', site, 'wide'),
      rule(2 * i + 2, 'run', 'inputFlow', 'run::parameters.source', site, 'wide::parameters.p0'));
  }
  ir.rules.push(rule(4000, 'run', 'call', 'S.tail', 'tail'));
  const info = analyzeCompleteness(ir);
  assert.equal(info.status, 'evaluated');
  assert.equal(info.data.status, 'evaluated');
  assert.equal(info.data.mode, 'compact');
  assert.equal(info.data.percent, 100 * 1636 / 45034);
  assert.equal(info.data.missing, 43398);
  assert.equal(info.data.examplesTruncated, true);
  assert.equal(info.examplesTruncated, true);
  assert.equal(info.gapCount, info.data.missing + info.behavior.missing);
  assert.equal(info.gaps.filter(g => g.graph === 'data').length, 32);
  const { missingIndex } = JSON.parse(JSON.stringify(info.data));
  let count = 0;
  for (const row of missingDataFlow({ missingIndex })) {
    count++;
    assert.notEqual(row.site === 'S.tail' ? undefined : row.parameter, 'p0');
  }
  assert.equal(count, 43398);
});

test('лимит поиска касается исходов, непроверенные места не попадают в индекс пробелов', () => {
  const ir = empty(), outcomes = Array.from({ length: 500 }, (_, i) => String(i));
  ir.operations = [op('source', [], 'string'), op('mapper', ['text'], ...outcomes),
    op('sink', ['id']), op('other', ['missing'])];
  ir.operations[2].parameters[0].type = 'unknown';
  for (let i = 0; i < 600; i++) {
    const parent = 'parent' + i;
    ir.operations.push(op(parent));
    for (const name of ['source', 'mapper', 'sink', 'other']) {
      ir.rules.push(rule(ir.rules.length + 1, parent, 'call', 'S.' + name, name));
    }
    ir.rules.push(rule(ir.rules.length + 1, parent, 'derive', 'S.source', 'string', 'S.sink', 'sink::parameters.id', 'mapper'));
  }
  const info = analyzeCompleteness(ir);
  const { inputs, results } = info.data.categories;
  assert.equal(info.status, 'partial');
  assert.equal(info.reason, 'limit');
  assert.equal(info.data.percent, null);
  assert.deepEqual([inputs.percent, inputs.missing, inputs.checked], [200 / 3, 600, 1200]);
  assert.deepEqual([results.percent, results.total, results.checked, results.unchecked, results.missing],
    [null, 300600, 250600, 50000, 0]);
  assert.deepEqual([info.data.missing, info.data.unchecked], [600, 50000]);
  const missing = [...missingDataFlow({ missingIndex: info.data.missingIndex! })];
  assert.equal(missing.length, 600);
  assert.ok(missing.every(row => row.parameter === 'missing' && row.site === 'S.other'));
});

test('глубокие общие типы не размножаются, большие произведения состояний и исходов усечены только в выдаче', () => {
  const ir = empty(), width = 10_005, depth = 12_000;
  ir.types = Array.from({ length: depth }, (_, i) => ({
    id: 'T' + i, kind: 'Union' as const, variants: [i + 1 === depth ? 'unknown' : 'T' + (i + 1), 'string'],
  }));
  const members = Array.from({ length: width }, (_, i) => 'P.s' + i);
  ir.types.push({ id: 'P', kind: 'Enum', members, values: members });
  const wide = op('wide', [], ...members);
  ir.operations = [wide, ...Array.from({ length: width }, (_, i) => op('f' + i, [], 'T0'))];
  ir.rules = [rule(1, 'P', 'protocol', members[0]), ...members.map((state, i) =>
    rule(i + 2, 'wide', 'transition', state, state, members[0]))];
  const report = analyzeCompleteness(ir);
  assert.equal(report.structural.missing, width);
  assert.equal(report.structural.percent, 50);
  assert.equal(report.behavior.categories.outcomes.total, width * width);
  assert.equal(report.behavior.categories.outcomes.checked, width);
  assert.equal(report.status, 'evaluated');
  assert.equal(report.structural.mode, 'compact');
  assert.equal(report.behavior.mode, 'compact');
  assert.equal(report.behavior.percent, 100 * (2 * width + 1) / ((width + 1) ** 2));
  assert.equal(report.gapCount, width * width + width);
  assert.equal(report.gaps.length, 64);
  assert.equal(report.examplesTruncated, true);
});
