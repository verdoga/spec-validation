import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyzeDataFlow, analyzeSpec, assessMutations, compileSpec, parseFeature, simulate, type Spec } from '../src/index.mjs';

async function fixture(t: TestContext, source: string) {
  const root = await mkdtemp(join(tmpdir(), 'spec-argument-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.tsp'), 'import "@spec-validation/contracts"; using Spec; namespace App;\n' + source);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);
  return ir;
}

function run(ir: Spec, body: string, error?: string) {
  const parsed = parseFeature(body);
  assert.deepEqual(parsed.diagnostics, []);
  const before = structuredClone(parsed.scenarios[0]);
  const result = simulate(ir, parsed.scenarios[0]);
  assert.deepEqual(result.diagnostics.map(d => d.code), error ? [error] : [], JSON.stringify(result.diagnostics));
  assert.deepEqual(parsed.scenarios[0], before);
  if (!error) assert.equal(result.scenario.status, 'passed');
  return result;
}

const assembly = `
  model Token { value: string; }
  model Detail { source: string; }
  model Request { detail: Detail; token: string; quoted: string; }
  enum S { read, other, use }
  op read(): Token;
  @requires(#{sameOrigin: #[#{path: "arg.request.detail.source"}, #{path: "arg.expected"}]})
  @requires(#{sameOrigin: #[#{path: "arg.request.token"}, #{path: "arg.expectedToken"}]})
  @requires(#{eq: #[#{path: "arg.request.quoted"}, "$r.value"]})
  op use(request: Request, expected: string, expectedToken: string): void;
  @call(S.read, read)
  @call(S.other, read)
  @call(S.use, use)
  @inputFlow(run::parameters.source, S.use, use::parameters.request, {targetField: "detail.source"})
  @flow(S.read, Token, S.use, use::parameters.request, {field: "value", targetField: "token"})
  @flow(S.read, Token, S.use, use::parameters.expectedToken, {field: "value"})
  op run(source: string, second: string, detail?: Detail, request?: Request): void;`;

const feature = `Feature: Assembly
  Scenario: Two sources
    Given a string "same" as seed
    When I call App.run(source=$seed,second="same") as p
    And I call App.read() as r at p.App.S.read
    Then r is App.Token = {"value":"same"}
    When I call App.read() as q at p.App.S.other
    Then q is App.Token = {"value":"same"}
    When I call App.use(request={"detail":{"source":$p::arg.source},"token":$r.value,"quoted":"$r.value"},expected=$seed,expectedToken=$r.value) as u at p.App.S.use
    Then p is void`;

test('составной вход хранит источники отдельных полей и проверяет их в отчёте', async t => {
  const ir = await fixture(t, assembly);
  const { scenario, graph } = run(ir, feature);
  const { data, behavior } = analyzeSpec(ir);
  for (const [kind, targetField, field] of [
    ['inputFlow', 'detail.source', undefined],
    ['flow', 'token', 'value'],
  ]) {
    const declaration = data.findEdge((_, attrs) => attrs.kind === kind && attrs.targetField === targetField)!;
    const rule = data.getEdgeAttribute(declaration, 'rule');
    assert.equal(data.getEdgeAttribute(declaration, 'field'), field);
    assert.ok(data.someEdge((_, attrs) => attrs.kind === 'supplies' && attrs.rule === rule && attrs.targetField === targetField));
    const observed = graph.findEdge((_, attrs) => attrs.kind === 'dataFlow' && attrs.targetField === targetField)!;
    assert.equal(graph.getEdgeAttribute(observed, 'rule'), rule);
    assert.equal(graph.getEdgeAttribute(observed, 'parameter'), 'request');
    assert.equal(graph.getEdgeAttribute(observed, 'field'), field ?? '');
    assert.ok(scenario.hits.flows.includes(rule));
  }
  assert.ok(behavior.someEdge((_, attrs) => attrs.kind === 'inputFlow' && attrs.targetField === 'detail.source'));
  const report = analyzeDataFlow(ir, { graph, scenarios: [scenario] });
  assert.deepEqual([report.inputs.linked, report.inputs.total], [1, 3]);
  assert.deepEqual([report.transfers.linked, report.transfers.total], [3, 3]);
  assert.deepEqual(analyzeDataFlow(ir, { scenarios: [scenario] }), report);

  const link = graph.findEdge((_, attrs) => attrs.targetField === 'token')!;
  graph.setEdgeAttribute(link, 'targetField', 'quoted');
  const changed = analyzeDataFlow(ir, { graph, scenarios: [scenario] });
  assert.equal(changed.transfers.status, 'partial');
  assert.equal(changed.transfers.linked, 2);
  assert.ok(changed.findings.some(row => row.code === 'DATAFLOW_UNDECLARED' && row.targetField === 'quoted'));

  for (const [from, to, code] of [
    ['"source":$p::arg.source', '"source":"same"', 'CONDITION_UNKNOWN'],
    ['$p::arg.source', '$p::arg.second', 'PRECONDITION_FAILED'],
    ['"token":$r.value', '"token":"same"', 'CONDITION_UNKNOWN'],
    ['"token":$r.value', '"token":$q.value', 'PRECONDITION_FAILED'],
    ['"token":$r.value', '"token":$r', 'TYPE_MISMATCH'],
    ['"token":$r.value', '"token":$r.missing', 'INVALID_REFERENCE'],
  ]) run(ir, feature.replace(from, to), code);
  const withoutConditions = { ...ir, rules: ir.rules.filter(rule => rule.kind !== 'requires') };
  for (const [from, to] of [
    ['"source":$p::arg.source', '"source":"same"'],
    ['$p::arg.source', '$p::arg.second'],
    ['"token":$r.value', '"token":"same"'],
    ['"token":$r.value', '"token":$q.value'],
  ]) run(withoutConditions, feature.replace(from, to), 'FLOW_ORIGIN');
  assert.equal(parseFeature(feature.replace('"token":$r.value', '"token":$future.value')).diagnostics[0]?.code, 'UNKNOWN_ALIAS');
  assert.equal(parseFeature(feature.replace('$p::arg.source', '$q::arg.source')).diagnostics[0]?.code, 'FLOW_ORIGIN');
  assert.equal(parseFeature(feature.replace('"token":$r.value', '"token":$r.value,"token":"same"')).diagnostics[0]?.code,
    'GHERKIN_STEP');
});

test('вложенная ссылка ждёт подтверждения исхода, если оно задано отдельно', async t => {
  const ir = await fixture(t, assembly);
  const first = '    Then r is App.Token = {"value":"same"}\n';
  const second = first.replace('Then r', 'Then q');
  const end = '    Then p is void';
  run(ir, feature.replace(first, '').replace(end, first + end), 'INVALID_REFERENCE');

  const parsed = parseFeature(feature).scenarios[0];
  const steps = parsed.steps.filter(step => step.action !== 'result' || step.alias !== 'r');
  assert.deepEqual(simulate(ir, { ...parsed, steps }).diagnostics, []);

  const rule = ir.rules.find(rule => rule.kind === 'flow' && rule.args[4]?.targetField === 'token')!;
  const mutation = (body: string) => assessMutations(ir, [run(ir, body).scenario], { kinds: ['replaceSource'] })
    .results.find(row => row.rule === rule.id)!;
  assert.equal(mutation(feature).status, 'detected');
  const late = mutation(feature.replace(second, '').replace(end, second + end));
  assert.equal(late.status, 'untested');
  assert.equal(late.reason, 'alternative-unobserved');
});

test('путь проверяется во всех вариантах входа и не может пересекаться с другой передачей', async t => {
  const ir = await fixture(t, assembly + `
    model A { value: string; other: int32; }
    model B { value: string; }
    model Branch { payload: A | B; }
    enum T { make, save }
    op make(): string;
    op save(request: Branch): void;
    @call(T.make, make)
    @call(T.save, save)
    @flow(T.make, string, T.save, save::parameters.request, {targetField: "payload.value"})
    op dispatch(): void;`);
  const input = ir.rules.find(rule => rule.kind === 'inputFlow')!;
  const branches = ir.rules.find(rule => rule.kind === 'flow' && rule.owner === 'App.dispatch')!;
  const flow = ir.rules.find(rule => rule.kind === 'flow' && rule.owner === 'App.run')!;
  for (const [rule, option, path, code] of [
    [input, 3, 'detail.missing', 'flow.target-field'],
    [input, 3, 'detail', 'flow.type'],
    [branches, 4, 'payload.other', 'flow.target-field'],
    [branches, 4, 'payload', 'flow.type'],
    [flow, 4, 'detail.source', 'flow.target-conflict'],
  ] as const) {
    const rules = ir.rules.map(candidate => {
      if (candidate !== rule) return candidate;
      const args = [...rule.args];
      args[option] = { ...args[option], targetField: path };
      return { ...rule, args };
    });
    const bad = analyzeSpec({ ...ir, rules });
    assert.deepEqual(bad.diagnostics.map(d => [d.code, d.rule]), [[code, rule.id]]);
    assert.ok(!bad.data.someEdge((_, attrs) => attrs.rule === rule.id));
  }
  for (const [name, options] of [['detail', {targetField: 'detail'}], ['request', {}]]) {
    const added = { ...input, id: input.id + ':overlap',
      args: [input.owner + '::parameters.' + name, ...input.args.slice(1, 3), options] };
    const bad = analyzeSpec({ ...ir, rules: [...ir.rules, added] });
    assert.deepEqual(bad.diagnostics.map(d => [d.code, d.rule, d.otherRule]), [['flow.target-conflict', added.id, input.id]]);
  }
});

test('анализ и аудит исключают оба правила при конфликте целого аргумента с его полем', async t => {
  const ir = await fixture(t, `
    model Request { id: string; }
    enum S { read, write }
    op read(): Request;
    op write(request: Request): void;
    @call(S.read, read)
    @call(S.write, write)
    @flow(S.read, Request, S.write, write::parameters.request)
    op run(id: string): void;`);
  const flow = ir.rules.find(rule => rule.kind === 'flow')!;
  const input = { ...flow, kind: 'inputFlow', id: flow.id + ':input',
    args: ['App.run::parameters.id', 'App.S.write', 'App.write::parameters.request', {targetField: 'id'}] };
  for (const [rules, later, earlier] of [[
    [...ir.rules, input], input, flow,
  ], [
    [input, ...ir.rules], flow, input,
  ]] as const) {
    const spec = { ...ir, rules };
    const { data, diagnostics } = analyzeSpec(spec);
    const check = (rows: typeof diagnostics) =>
      assert.deepEqual(rows.map(row => [row.code, row.rule, row.otherRule]), [['flow.target-conflict', later.id, earlier.id]]);
    check(diagnostics);
    assert.ok(!data.someEdge((_, attrs) => attrs.rule === flow.id || attrs.rule === input.id));
    const audit = analyzeDataFlow(spec);
    check(audit.diagnostics);
    assert.deepEqual([audit.inputs.linked, audit.results.linked], [0, 0]);
  }
});

test('непересекающиеся группы исходов одного шага могут заполнять одно поле', async t => {
  const ir = await fixture(t, `
    model A { x: string; }
    model B { x: string; }
    model C { y: string; }
    model D { y: string; }
    union First { A, B }
    union Second { C, D }
    model Request { value: string; }
    enum S { read, write }
    op read(): A | B | C | D;
    op write(request: Request): void;
    @call(S.read, read)
    @call(S.write, write)
    @flow(S.read, First, S.write, write::parameters.request, {field: "x", targetField: "value"})
    @flow(S.read, Second, S.write, write::parameters.request, {field: "y", targetField: "value"})
    op run(): void;`);
  for (const [type, field] of [['A', 'x'], ['D', 'y']]) {
    const { scenario, graph } = run(ir, `Feature: Groups
  Scenario: Selection
    When I call App.run() as p
    And I call App.read() as r at p.App.S.read
    Then r is App.${type} = {"${field}":"same"}
    When I call App.write(request={"value":$r.${field}}) as w at p.App.S.write
    Then p is void`);
    assert.equal(scenario.hits.flows.length, 1);
    const report = analyzeDataFlow(ir, { graph, scenarios: [scenario] });
    assert.deepEqual([report.transfers.linked, report.transfers.total], [1, 1]);
  }
});

test('повторная передача в элемент массива использует позицию источника после отбора on', async t => {
  const ir = await fixture(t, `
    model Ready { value: string; }
    model Busy { value: string; }
    model Request { pair: [string, string]; }
    enum S { read, write }
    op read(): Ready | Busy;
    op write(request: Request): void;
    @call(S.read, read, {count: 3})
    @call(S.write, write, {after: S.read, on: Busy, count: 2})
    @flow(S.read, Busy, S.write, write::parameters.request, {field: "value", targetField: "pair.0"})
    @inputFlow(run::parameters.ids, S.write, write::parameters.request, {each: true, targetField: "pair.1"})
    op run(ids: string[]): void;`);
  const body = `Feature: Assembly
  Scenario: Repeated
    When I call App.run(ids=["same","same","same"]) as p
    And I call App.read() as a at p.App.S.read
    Then a is App.Ready = {"value":"same"}
    When I call App.read() as b at p.App.S.read
    Then b is App.Busy = {"value":"same"}
    When I call App.read() as c at p.App.S.read
    Then c is App.Busy = {"value":"same"}
    When I call App.write(request={"pair":[$b.value,$p::arg.ids.1]}) as x at p.App.S.write
    And I call App.write(request={"pair":[$c.value,$p::arg.ids.2]}) as y at p.App.S.write
    Then p is void`;
  const { graph, scenario } = run(ir, body);
  run(ir, body.replace('[$b.value', '[$c.value'), 'FLOW_ORIGIN');
  run(ir, body.replace('[$b.value', '[$a.value'), 'FLOW_ORIGIN');
  run(ir, body.replace('ids.2', 'ids.1'), 'FLOW_ORIGIN');
  const report = analyzeDataFlow(ir, { graph, scenarios: [scenario] });
  assert.deepEqual([report.transfers.linked, report.transfers.total], [4, 4]);
  assert.equal(analyzeDataFlow(ir, { graph }).transfers.linked, 4);
  const input = graph.findEdge((_, attrs, _source, target) => attrs.targetField === 'pair.1' && target.endsWith('/y'))!;
  for (const field of ['1', '999']) {
    const changed = graph.copy();
    changed.setEdgeAttribute(input, 'field', field);
    const audit = analyzeDataFlow(ir, { graph: changed });
    assert.deepEqual([audit.transfers.linked, audit.transfers.total], [3, 4]);
    assert.ok(audit.findings.some(row => row.code === 'DATAFLOW_UNDECLARED' && row.targetField === 'pair.1' && row.field === field));
  }
  const missing = graph.copy();
  missing.dropEdge(missing.findEdge((_, attrs, _source, target) => attrs.kind === 'step' && target.endsWith('/b'))!);
  assert.ok(analyzeDataFlow(ir, { graph: missing }).findings.some(row =>
    row.code === 'DATAFLOW_UNDECLARED' && row.targetField === 'pair.1' && row.to?.endsWith('/y')));
  const link = graph.findEdge((_, attrs, source) => attrs.targetField === 'pair.0' && source.endsWith('/b'))!;
  const attrs = graph.getEdgeAttributes(link), target = graph.target(link);
  graph.dropEdge(link);
  graph.addDirectedEdgeWithKey(link, scenario.id + '/c', target, attrs);
  assert.equal(analyzeDataFlow(ir, { graph }).transfers.linked, 3);
});
