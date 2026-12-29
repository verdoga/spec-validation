import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeDataFlow, missingDataFlow } from '../src/dataflow.mjs';
import { analyzeSpec, parseFeature, simulate } from '../src/index.mjs';
import type { Rule, Spec } from '../src/model.mjs';

const site = (line: number) => ({ file: 'contract.tsp', line, column: 1 });
const op = (id: string, parameters: string[], ...returns: string[]) => ({
  id, parameters: parameters.map(name => ({ name, type: 'string', optional: false })), returns,
});
const rule = (line: number, kind: string, ...args: unknown[]): Rule =>
  ({ owner: 'run', kind, id: 'r' + line, source: site(line), args });

function spec(): Spec {
  return {
    diagnostics: [], operationAliases: {}, types: [], formalizationExceptions: [],
    operations: [op('read', ['key'], 'string'), op('save', ['id'], 'string'), op('run', ['source'], 'string')],
    rules: [
      rule(1, 'call', 'S.read', 'read'),
      rule(2, 'call', 'S.save', 'save', { after: 'S.read' }),
      rule(3, 'inputFlow', 'run::parameters.source', 'S.read', 'read::parameters.key'),
      rule(4, 'flow', 'S.read', 'string', 'S.save', 'save::parameters.id'),
      rule(5, 'returnFlow', 'S.save', 'string', 'string'),
    ],
  };
}

const steps = `When I call run(source="x") as p
And I call read(key=$p::arg.source) as a at p.S.read
Then a is string = "x"
When I call save(id=$a) as b at p.S.save
Then b is string = "x"
And p is string = $b`;

function run(ir: Spec, content = steps) {
  const parsed = parseFeature('Feature: Links\nScenario: References\n' + content, 'case.feature');
  assert.deepEqual(parsed.diagnostics, []);
  const { diagnostics, graph, scenario } = simulate(ir, parsed.scenarios[0]);
  assert.deepEqual(diagnostics, []);
  assert.equal(scenario.status, 'passed');
  return { graph, scenarios: [scenario] };
}

test('вход, промежуточные данные и возврат считаются отдельно от исполнения правил', () => {
  const ir = spec();
  const before = structuredClone(ir), noTrace = analyzeDataFlow(ir);
  assert.equal(noTrace.status, 'evaluated');
  assert.equal(noTrace.inputs.linked, 2);
  assert.equal(noTrace.results.linked, 2);
  assert.equal(noTrace.transfers.status, 'not-evaluated');
  assert.equal(noTrace.transfers.percent, null);
  const suite = run(ir), beforeRun = structuredClone(suite.scenarios);
  const report = analyzeDataFlow(ir, suite);
  assert.deepEqual(report.findings, []);
  assert.deepEqual(report.diagnostics, []);
  assert.equal(report.transfers.linked, 3);
  assert.equal(report.transfers.percent, 100);
  assert.deepEqual(analyzeDataFlow(ir, { scenarios: suite.scenarios }), report);
  assert.deepEqual(analyzeDataFlow(ir, { graph: suite.graph }), report);
  assert.deepEqual(suite.scenarios, beforeRun);
  assert.deepEqual(ir, before);
  assert.equal(analyzeDataFlow({ ...ir, rules: [] }).reason, 'no-calls');
});

test('равный литерал не закрывает разрыв, отдельная ссылка показывает его место в сценарии', () => {
  const ir = spec();
  ir.rules.splice(3, 1);
  const report = analyzeDataFlow(ir, run(ir, steps.replace('id=$a', 'id="x"')));
  assert.equal(report.inputs.missing, 1);
  assert.equal(report.results.missing, 1);
  assert.equal(report.transfers.linked, 2);
  assert.equal(report.transfers.missing, 0);
  assert.deepEqual(report.findings.map(f => [f.code, f.site, f.parameter ?? f.outcome, f.source]), [
    ['DATAFLOW_INPUT_MISSING', 'S.save', 'id', site(2)],
    ['DATAFLOW_RESULT_MISSING', 'S.read', 'string', site(1)],
  ]);
  assert.deepEqual(report.diagnostics.map(d => [d.code, d.source, d.otherRule]), [['DATAFLOW_GAP', site(2), 'r1']]);
  const trace = analyzeDataFlow(ir, run(ir));
  assert.equal(trace.transfers.total, 3);
  assert.equal(trace.transfers.missing, 1);
  assert.equal(trace.mode, 'detailed');
  assert.deepEqual([...missingDataFlow(trace)], report.findings);
  const finding = trace.findings[2];
  assert.deepEqual([finding.code, finding.scenario, finding.parameter, finding.outcome, finding.source],
    ['DATAFLOW_UNDECLARED', 'case.feature:2', 'id', 'string', { file: 'case.feature', line: 6, column: 1 }]);
  assert.equal(trace.diagnostics[1].severity, 'warning');
  ir.rules.splice(2);
  const noBindings = analyzeDataFlow(ir);
  assert.deepEqual(noBindings.diagnostics, []);
  assert.equal(noBindings.findings.length, 4);
});

test('повтор операции и переиспользование имён мест не объединяют входы, владельцев и исходы', () => {
  const ir = spec();
  ir.operations[0].parameters.push({ name: 'hint', type: 'string', optional: true });
  ir.operations[0].returns.push('false', 'void');
  ir.operations.push(op('other', [], 'void'));
  ir.rules[1].args[2].on = 'string';
  ir.rules.push(rule(6, 'call', 'S.second', 'read', { count: 2 }),
    { ...rule(7, 'call', 'S.read', 'read'), owner: 'other' });
  const report = analyzeDataFlow(ir);
  assert.equal(report.inputs.total, 4);
  assert.equal(report.results.total, 7);
  assert.equal(report.results.conditional, 2);
  assert.equal(report.inputs.conditional, 1);
  assert.deepEqual(report.diagnostics, []);
  assert.deepEqual(report.findings.map(row => [row.owner, row.site, row.parameter ?? row.outcome]), [
    ['run', 'S.second', 'key'], ['other', 'S.read', 'key'],
    ['run', 'S.read', 'false'], ['run', 'S.second', 'string'], ['run', 'S.second', 'false'],
    ['other', 'S.read', 'string'], ['other', 'S.read', 'false'],
  ]);
});

test('предупреждение after/on требует открытых концов одного конкретного типа', () => {
  const ir = spec();
  ir.rules.splice(3, 1);
  const producer = ir.operations[0], consumer = ir.operations[1];
  for (const [outcome, type] of [['FileFailure', 'string'], ['Segment[]', 'TextRange'],
    ['unknown', 'unknown'], ['never', 'never'], ['void', 'void']]) {
    producer.returns = [outcome];
    consumer.parameters[0].type = type;
    const report = analyzeDataFlow(ir);
    assert.deepEqual(report.diagnostics, []);
    assert.equal(report.inputs.missing, 1);
    assert.equal(report.results.missing, Number(outcome !== 'void'));
    assert.equal(report.findings.length, 1 + report.results.missing);
  }
  producer.returns = ['FileFailure', 'string'];
  consumer.parameters.push({ name: 'text', type: 'string', optional: false });
  const report = analyzeDataFlow(ir);
  assert.equal(report.inputs.missing, 2);
  assert.equal(report.results.missing, 2);
  assert.deepEqual(report.diagnostics.map(d => [d.code, d.path]), [['DATAFLOW_GAP', 'text']]);
  ir.rules[1].args[2].on = 'FileFailure';
  assert.deepEqual(analyzeDataFlow(ir).diagnostics, []);
  ir.rules[1].args[2].on = 'string';
  assert.equal(analyzeDataFlow(ir).diagnostics[0].code, 'DATAFLOW_GAP');
  ir.rules.push(rule(6, 'inputFlow', 'run::parameters.source', 'S.save', 'save::parameters.text'));
  assert.deepEqual(analyzeDataFlow(ir).diagnostics, []);
});

test('условное правило не подтверждает передачу на другой ветви, даже если совпали обе операции', () => {
  const ir = spec();
  ir.rules[3].args.push({ when: { eq: [{ path: 'arg.source' }, 'y'] } });
  const suite = run(ir);
  const report = analyzeDataFlow(ir, suite);
  assert.equal(report.inputs.conditional, 1);
  assert.equal(report.results.conditional, 1);
  assert.equal(report.transfers.missing, 1);
  assert.deepEqual(report.diagnostics.map(d => d.code), ['DATAFLOW_UNDECLARED']);
  const other = run(ir, steps.replaceAll('"x"', '"y"'));
  assert.equal(analyzeDataFlow(ir, other).transfers.linked, 3);
});

test('сверка рёбер учитывает тип исхода, параметр и фактические метки rule и rules', () => {
  const ir = spec(), suite = run(ir), { graph } = suite;
  const id = graph.findEdge((_, attr) => attr.kind === 'dataFlow' && attr.parameter === 'id')!;
  const edge = graph.getEdgeAttributes(id);
  edge.rule = 'r5';
  edge.rules = ['r1', 'r4'];
  assert.equal(analyzeDataFlow(ir, suite).transfers.linked, 3);
  edge.rules = ['r1'];
  assert.equal(analyzeDataFlow(ir, suite).transfers.linked, 2);
  edge.rule = 'r4';
  edge.parameter = 'result';
  assert.equal(analyzeDataFlow(ir, suite).transfers.linked, 2);
  edge.parameter = 'id';
  graph.mergeNodeAttributes(graph.source(id), { outcome: 'false' });
  assert.equal(analyzeDataFlow(ir, suite).transfers.linked, 2);
  graph.dropEdge(id);
  const partial = analyzeDataFlow(ir, suite);
  assert.equal(partial.status, 'partial');
  assert.equal(partial.transfers.percent, null);
  assert.equal(partial.diagnostics.at(-1)?.code, 'DATAFLOW_GRAPH');
});

test('внешние фикстуры, отдельные корни и непрошедшие сценарии не подтверждают передачу', () => {
  const ir = spec();
  ir.rules.splice(2);
  const suite = run(ir, `Given a string "x" as ext
When I call read(key=$ext) as first
Then first is string = "x"
When I call run(source=$first) as p
And I call read(key=$ext) as a at p.S.read
Then a is string = "x"
When I call save(id="x") as b at p.S.save
Then p is string = "x"`);
  assert.equal(analyzeDataFlow(ir, suite).transfers.total, 0);
  const confirmed = run(ir);
  assert.equal(analyzeDataFlow(ir, confirmed).transfers.missing, 3);
  for (const status of ['invalid', 'negative', 'unknown'] as const) {
    const scenarios = confirmed.scenarios.map(item => ({ ...item, status }));
    assert.equal(analyzeDataFlow(ir, { scenarios, graph: confirmed.graph }).transfers.total, 0);
  }
});

test('преобразователь подтверждает обе части цепочки и только совместимый исход', () => {
  const ir = spec();
  ir.operations.push(op('parse', ['text'], 'string', 'false'));
  ir.rules[3] = rule(4, 'derive', 'S.read', 'string', 'S.save', 'save::parameters.id', 'parse');
  ir.rules.push(rule(6, 'call', 'S.mapper', 'parse'));
  const suite = run(ir, steps.replace('When I call save(id=$a)', `When I call parse(text=$a) as m at p.S.mapper
Then m is string = "x"
When I call save(id=$m)`));
  const { graph } = suite;
  assert.equal(graph.filterEdges((_, a) => a.kind === 'dataFlow' && a.rule === 'r4').length, 2);
  assert.equal(suite.scenarios[0].hits.flows.filter(id => id === 'r4').length, 1);
  const report = analyzeDataFlow(ir, suite);
  assert.equal(report.inputs.linked, 3);
  assert.equal(report.results.linked, 3);
  assert.equal(report.transfers.linked, 4);
  assert.deepEqual(report.findings.map(row => [row.site, row.outcome]), [['S.mapper', 'false']]);
  ir.rules.push(rule(7, 'call', 'S.other', 'parse'));
  const ambiguous = analyzeDataFlow(ir);
  assert.equal(ambiguous.inputs.missing, 2);
  assert.equal(ambiguous.results.missing, 4);
});

test('forEach различает чтение результата и типа, отбор варианта и передачу по значению', () => {
  const ir = spec();
  ir.operations[0].returns.push('false');
  ir.operations[1].returns = ['void'];
  ir.operations[2].returns = ['void'];
  const rows = { path: 'history.S.read' };
  const selected = { filter: [rows, { eq: [{ path: 'item.type' }, 'string'] }] };
  ir.rules = [rule(1, 'call', 'S.read', 'read', { count: 2 }),
    rule(2, 'call', 'S.save', 'save', { forEach: { map: [selected, { path: 'item.result' }] },
      parameter: 'save::parameters.id' })];
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);
  const report = analyzeDataFlow(ir);
  assert.equal(report.status, 'evaluated');
  assert.equal(report.inputs.valueOnly, 1);
  assert.equal(report.results.valueOnly, 1);
  assert.deepEqual(report.findings.map(f => f.parameter ?? f.outcome), ['key', 'false']);
  ir.rules[1].args[2].forEach = { map: [rows, { path: 'item.type' }] };
  assert.equal(analyzeDataFlow(ir).results.linked, 0);
  ir.rules[1].args[2].forEach = { map: [rows, { path: 'item.arg.key' }] };
  assert.equal(analyzeDataFlow(ir).results.linked, 0);
});

test('ошибка forEach относится к конкретному правилу и не засчитывает ни вход, ни результат', () => {
  const ir = spec();
  ir.operations[0].returns = ['int32[]'];
  ir.types.push({ kind: 'Array', id: 'int32[]', element: 'int32' },
    { kind: 'Array', id: 'string[]', element: 'string' });
  const options = { parameter: 'save::parameters.id', forEach: 'steps.S.read.result' };
  ir.rules[1].args[2] = options;
  ir.rules.splice(3, 1);
  for (const [path, code] of [['steps.S.read.result', 'call.element'], ['arg.missing', 'call.collection']]) {
    options.forEach = path;
    const report = analyzeDataFlow(ir);
    assert.equal(report.status, 'evaluated');
    assert.equal(report.inputs.percent, 50);
    assert.equal(report.results.percent, 50);
    assert.deepEqual(report.diagnostics.map(d => [d.code, d.owner, d.rule, d.source]),
      [[code, 'run', 'r2', site(2)]]);
    assert.deepEqual(report.findings.map(f => f.parameter ?? f.outcome), ['id', 'int32[]']);
  }
  ir.operations[0].returns = ['string[]'];
  options.forEach = 'steps.S.read.result';
  const valid = analyzeDataFlow(ir);
  assert.deepEqual(valid.diagnostics, []);
  assert.equal(valid.inputs.percent, 100);
  assert.equal(valid.results.percent, 100);
  ir.rules[1].args[2].forEach = { filter: [[{ path: 'arg.source' }], { absent: { path: 'old.data.disabledd' } }] };
  const typo = analyzeDataFlow(ir);
  assert.deepEqual(typo.diagnostics.map(d => [d.code, d.rule]), [['call.collection', 'r2']]);
  assert.match(typo.diagnostics[0].message, /disabledd/);
  assert.equal(typo.inputs.percent, 50);
});

test('компактный индекс полностью восстанавливает пропуски после JSON и не скрывает предупреждения', () => {
  const ir = spec();
  ir.rules.splice(3, 1);
  ir.operations.push(op('batch', ['seed'], 'string'),
    op('wide', Array.from({ length: 8 }, (_, i) => 'p' + i), 'string'));
  for (let i = 0; i < 5088; i++) {
    const name = 'S.step' + i;
    ir.rules.push({ ...rule(10 + i, 'call', name, 'wide'), owner: 'batch' });
    if (i < 758) ir.rules.push({ ...rule(6000 + i, 'inputFlow', 'batch::parameters.seed', name,
      'wide::parameters.p0'), owner: 'batch' });
  }
  const report = JSON.parse(JSON.stringify(analyzeDataFlow(ir, run(ir))));
  assert.equal(report.mode, 'compact');
  assert.equal(report.status, 'evaluated');
  assert.deepEqual(report.diagnostics.map(d => d.code), ['DATAFLOW_GAP', 'DATAFLOW_UNDECLARED']);
  assert.equal(report.transfers.missing, 1);
  assert.equal(report.findings.at(-1).scenario, 'case.feature:2');
  const counts = new Map<string, number>();
  let inputs = 0, results = 0;
  for (const row of missingDataFlow(report)) {
    if (row.code === 'DATAFLOW_INPUT_MISSING') inputs++;
    else results++;
    if (row.owner !== 'batch') continue;
    counts.set(row.site, (counts.get(row.site) ?? 0) + 1);
    if (row.site === 'S.step0') assert.notEqual(row.parameter, 'p0');
    if (row.site === 'S.step5087') assert.deepEqual(row.source, site(5097));
  }
  assert.equal(inputs, report.inputs.missing);
  assert.equal(results, report.results.missing);
  assert.equal(inputs + results, 45_034 + 2);
  assert.equal(counts.size, 5088);
  for (let i = 0; i < 5088; i++) assert.equal(counts.get('S.step' + i), i < 758 ? 8 : 9);
});

test('25 миллионов пропусков хранятся как одна сигнатура и список мест вызова', () => {
  const ir = spec();
  const width = 5_000;
  ir.operations.push(op('wide', Array.from({ length: width }, (_, i) => 'p' + i), 'void'));
  ir.rules = Array.from({ length: width }, (_, i) => rule(i, 'call', 'S.step' + i, 'wide'));
  const report = analyzeDataFlow(ir);
  assert.equal(report.inputs.missing, width * width);
  assert.equal(report.inputs.percent, 0);
  assert.equal(report.status, 'evaluated');
  assert.equal(report.mode, 'compact');
  assert.deepEqual(report.diagnostics, []);
  assert.ok(report.findings.length <= 32);
  const { signatures, sites } = report.missingIndex!;
  assert.deepEqual(Object.keys(signatures), ['wide']);
  assert.equal(signatures.wide.required.length, width);
  assert.deepEqual(signatures.wide.nonVoidOutcomes, []);
  assert.equal(sites.length, width);
  assert.equal(sites.reduce((n, item) => n + signatures[item.operation].required.length - item.linkedInputs.length, 0),
    width * width);
  assert.equal(missingDataFlow(report).next().value?.parameter, 'p0');
  assert.equal(missingDataFlow({ missingIndex: report.missingIndex! }).next().value?.parameter, 'p0');
});

test('реальный предел проверки исходов отличается от компактного представления', () => {
  const ir = spec();
  ir.operations.push(op('parse', ['text'], 'string', ...Array.from({ length: 999 }, (_, i) => 'T' + i)));
  ir.rules = [];
  for (let i = 0; i < 251; i++) {
    const owner = 'run' + i;
    ir.operations.push(op(owner, [], 'void'));
    const start = 4 * i;
    for (const item of [rule(start, 'call', 'S.read', 'read'), rule(start + 1, 'call', 'S.save', 'save'),
      rule(start + 2, 'call', 'S.parse', 'parse'),
      rule(start + 3, 'derive', 'S.read', 'string', 'S.save', 'save::parameters.id', 'parse')]) {
      ir.rules.push({ ...item, owner });
    }
  }
  const report = analyzeDataFlow(ir);
  assert.equal(report.status, 'partial');
  assert.equal(report.reason, 'limit');
  assert.equal(report.results.total, 251 * 1002);
  assert.equal(report.results.percent, null);
  assert.equal(report.inputs.linked, 251 * 2);
  assert.notEqual(report.inputs.percent, null);
  assert.deepEqual(report.diagnostics.map(d => d.code), ['DATAFLOW_LIMIT']);
});
