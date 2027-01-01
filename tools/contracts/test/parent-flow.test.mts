import type { Spec } from '../src/index.mjs';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { analyzeBoundaries, analyzeDataFlow, analyzeFormalization, analyzeSpec, assessMutations,
  compileSpec, parseFeature, runValidation, simulate } from '../src/index.mjs';
import { fieldTemplate } from '../src/field-bindings.mjs';
import { typeIndex } from '../src/trace-types.mjs';

const program = `
  model Request { id:string; }
  model Response { token:string; number:int32; }
  enum S { read, other }
  op read(id:string):Response;
  @inputFlow(run::parameters.request, S.read, read::parameters.id, {field:"id"})
  @returnFlow(S.read, Response, string, {field:"token"})
  @call(S.read, read)
  @call(S.other, read)
  op run(request:Request, second:Request):string;
  @requires(#{eq: #[#{path:"arg.value"}, "same"]})
  op check(value:string):void;`;

const feature = `Feature: Transfer
  Scenario: Parent
    When I call App.run(request={"id":"same"},second={"id":"same"}) as p
    And I call App.read(id=$p::arg.request.id) as x at p.App.S.read
    Then x is App.Response = {"token":"same","number":0}
    When I call App.read(id="same") as y at p.App.S.other
    Then y is App.Response = {"token":"same","number":0}
    And p is string = $x.token
    When I call App.check(value=$p) as c
    Then c is void`;

async function fixture(t: TestContext, spec = program) {
  const root = await mkdtemp(join(tmpdir(), 'spec-parent-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.tsp'), 'import "@spec-validation/contracts"; using Spec; namespace App;\n' + spec);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);
  return { root, ir };
}

function run(ir: Spec, content: string, error?: string) {
  const { scenarios, diagnostics } = parseFeature(content);
  assert.deepEqual(diagnostics, []);
  const before = structuredClone(scenarios[0]);
  const result = simulate(ir, scenarios[0]);
  assert.deepEqual(result.diagnostics.map(d => d.code), error ? [error] : [], JSON.stringify(result.diagnostics));
  assert.deepEqual(scenarios[0], before);
  if (!error) assert.equal(result.scenario.status, 'passed');
  return result;
}

test('сквозная проверка входа и возврата в графах, покрытии, влиянии и мутациях', async t => {
  const { ir, root } = await fixture(t);
  await writeFile(join(root, 'main.feature'), feature);
  const report = await runValidation({ root, stage: 'all', graphs: true, thresholds: { flows: 100 },
    targets: ['App.run::parameters.request', 'App.read'], mutationKinds: ['replaceSource'] });
  assert.deepEqual(report.diagnostics, []);
  assert.equal(report.ok, true);
  assert.equal(report.coverage.flows.covered, 2);
  assert.equal(report.coverage.flows.total, 2);
  assert.equal(report.mutations.detected, 2);
  assert.deepEqual(report.mutations.results.map(r => r.scenarios[0].code), ['FLOW_ORIGIN', 'FLOW_ORIGIN']);
  assert.ok(report.graphs.structural.nodes.some(n => n.key === 'App.run::parameters.request'));
  for (const kind of ['inputFlow', 'returnFlow']) {
    for (const graph of ['behavior', 'data']) assert.ok(report.graphs[graph].edges.some(e => e.attributes.kind === kind));
    const flow = report.impact.flows.find(f => f.kind === kind);
    assert.equal(flow.observations.length, 1);
    const [seen] = flow.observations;
    assert.equal(seen.source.line, kind === 'inputFlow' ? 4 : 8);
    assert.equal(seen.field, kind === 'inputFlow' ? 'id' : 'token');
    assert.ok(report.graphs.scenarios.edges.some(e => e.source === seen.from && e.target === seen.to &&
      e.attributes.kind === 'dataFlow' && e.attributes.rule === flow.rule));
  }
  assert.ok(report.impact.results.every(row => ['App.run', 'App.read'].every(op => row.operations.includes(op))));
  const formal = analyzeFormalization(ir);
  assert.match(formal.operations.evidence.find(e => e.id === 'App.run').rule, /@inputFlow:/);
});

test('прямую ссылку нельзя заменить совпадающим значением, другим источником или поздним ответом', async t => {
  const { ir } = await fixture(t);
  run(ir, feature);
  for (const [from, to, code] of [
    ['$p::arg.request.id', '"same"', 'FLOW_ORIGIN'],
    ['$p::arg.request.id', '$p::arg.second.id', 'FLOW_ORIGIN'],
    ['$p::arg.request.id', '$p::arg.unknown', 'INVALID_REFERENCE'],
    ['$p::arg.request.id', '$p::arg.request', 'TYPE_MISMATCH'],
    ['$x.token', '"same"', 'FLOW_ORIGIN'],
    ['$x.token', '$y.token', 'FLOW_ORIGIN'],
    ['$x.token', '$x.number', 'TYPE_MISMATCH'],
    ['$x.token', '$x.missing', 'INVALID_REFERENCE'],
    ['$p::arg.request.id', '$p', 'INVALID_REFERENCE'],
    ['When I call App.read(id="same")', 'When I call App.read(id=$p)', 'INVALID_REFERENCE'],
  ]) run(ir, feature.replace(from, to), code);
  const late = feature.replace('    Then x is App.Response = {"token":"same","number":0}\n', '')
    .replace('And p is string = $x.token','Then p is string = $x.token\n    And x is App.Response = {"token":"same","number":0}');
  run(ir, late, 'INVALID_REFERENCE');
});

test('словарь связывает непосредственного родителя, отклоняет будущие и перекрёстные ссылки', () => {
  const prefix = 'Feature: A\n Scenario: Parent\n  When I call run() as p\n  And I call run() as q\n  ';
  const call = 'And I call read(x=$p::arg.id) as x at p.S.read\n  ';
  const end = 'Then p is string = $x';
  for (const [body, code] of [
    [call + end, undefined],
    [call.replace('$p', '$q') + end, 'FLOW_ORIGIN'],
    [call + end.replace('p is', 'q is'), 'FLOW_ORIGIN'],
    [call + end.replace('$x', '$p'), 'FLOW_ORIGIN'],
    [call + end.replace('$x', '$next'), 'UNKNOWN_ALIAS'],
    [call.replace('$p', '$later') + end, 'UNKNOWN_ALIAS'],
  ]) assert.equal(parseFeature(prefix + body).diagnostics[0]?.code, code);
  const ru = parseFeature(`# language: ru
Функция: Вычисление
  Сценарий: Ответ
    Когда вызываю run(id="один") как p
    И вызываю read(id=$p::arg.id) как x на p.S.read
    Тогда p имеет тип string = $x.token`);
  assert.deepEqual(ru.diagnostics, []);
  assert.equal(ru.scenarios[0].steps[0].expected.ref, 'x.token');
});

test('вложенный возврат связывает отдельные пути и проверяет их в графах и аудите', async t => {
  const { ir } = await fixture(t, `
    model Token { value: string; }
    model Detail { token: string; }
    model Reply { detail: Detail; label: string; quoted: string; }
    enum S { read, other, name }
    op read(): Token;
    op name(): string;
    @call(S.read, read)
    @call(S.other, read)
    @call(S.name, name)
    @returnFlow(S.read, Token, Reply, { field: "value", targetField: "detail.token" })
    @returnFlow(S.name, string, Reply, { targetField: "label" })
    op run(): Reply | void;
    @requires(#{eq: #[#{path: "arg.value"}, "same"]})
    @requires(#{eq: #[#{path: "arg.quoted"}, "$x.value"]})
    op use(value: string, quoted: string): void;
  `);
  const content = `Feature: Transfer
  Scenario: Fields
    When I call App.run() as p
    And I call App.read() as x at p.App.S.read
    Then x is App.Token = {"value":"same"}
    When I call App.read() as y at p.App.S.other
    Then y is App.Token = {"value":"same"}
    When I call App.name() as n at p.App.S.name
    Then n is string = "name"
    And p is App.Reply = {"detail":{"token":$x.value},"label":$n,"quoted":"$x.value"}
    When I call App.use(value=$p.detail.token, quoted=$p.quoted) as u
    Then u is void`;
  const { scenario, graph } = run(ir, content);
  const { data } = analyzeSpec(ir);
  const declaration = data.findEdge((_, attr) => attr.kind === 'returnFlow' && attr.targetField === 'detail.token');
  assert.ok(declaration);
  assert.equal(data.getEdgeAttribute(declaration, 'field'), 'value');
  assert.equal(data.target(declaration), 'App.run::result:App.Reply');
  const observed = graph.findEdge((_, attr) => attr.kind === 'dataFlow' && attr.targetField === 'detail.token');
  assert.ok(observed);
  assert.equal(graph.getEdgeAttribute(observed, 'rule'), data.getEdgeAttribute(declaration, 'rule'));
  assert.equal(graph.getEdgeAttribute(observed, 'field'), 'value');
  const report = analyzeDataFlow(ir, { graph, scenarios: [scenario] });
  assert.equal(report.results.total, 3);
  assert.equal(report.results.linked, 1);
  assert.equal(report.transfers.total, 2);
  assert.equal(report.transfers.linked, 2);
  assert.deepEqual(analyzeDataFlow(ir, { scenarios: [scenario] }), report);
  graph.setEdgeAttribute(observed, 'targetField', 'label');
  const changed = analyzeDataFlow(ir, { graph, scenarios: [scenario] });
  assert.equal(changed.transfers.status, 'partial');
  assert.equal(changed.transfers.linked, 1);
  assert.ok(changed.findings.some(row => row.code === 'DATAFLOW_UNDECLARED' && row.targetField === 'label'));

  run(ir, content.replace('"token":$x.value', '"token":"same"'), 'FLOW_ORIGIN');
  run(ir, content.replace('"token":$x.value', '"token":$y.value'), 'FLOW_ORIGIN');
  run(ir, content.replace('"token":$x.value', '"token":$x'), 'TYPE_MISMATCH');
  const late = content.replace('    Then x is App.Token = {"value":"same"}\n', '')
    .replace('    When I call App.use', '    And x is App.Token = {"value":"same"}\n    When I call App.use');
  run(ir, late, 'INVALID_REFERENCE');
  for (const replacement of ['"token":$x.value,"token":"same"', '"constructor":$x.value', '"dot.token":$x.value']) {
    assert.equal(parseFeature(content.replace('"token":$x.value', replacement)).diagnostics[0]?.code, 'GHERKIN_STEP');
  }
});

test('путь назначения проверяется во всех ветвях составного исхода', async t => {
  const { ir } = await fixture(t, `
    model A { token: string; }
    model B { token: string; count: int32; }
    model Reply { info: A | B; }
    enum S { read, other }
    op read(): string;
    @call(S.read, read)
    @call(S.other, read)
    @returnFlow(S.read, string, Reply, { targetField: "info.token" })
    op run(): Reply;
  `);
  for (const [path, expected] of [['info.count', 'flow.target-field'], ['info', 'flow.type'],
    ['info.token.next', 'flow.target-field'], ['info.__proto__', 'flow.target-field']]) {
    const changed = { ...ir, rules: structuredClone(ir.rules) };
    const rule = changed.rules.find(rule => rule.kind === 'returnFlow');
    rule.args[3].targetField = path;
    assert.deepEqual(analyzeSpec(changed).diagnostics.map(d => d.code), [expected]);
    assert.equal(analyzeDataFlow(changed).results.linked, 0);
  }
  const first = ir.rules.find(rule => rule.kind === 'returnFlow');
  const duplicate = { ...first, id: 'duplicate' };
  assert.deepEqual(analyzeSpec({ ...ir, rules: [...ir.rules, duplicate] }).diagnostics.map(d => d.code),
    ['rule.duplicate', 'flow.target-conflict']);
  const competing = { ...first, id: 'competing', args: ['App.S.other', ...first.args.slice(1)] };
  assert.deepEqual(analyzeSpec({ ...ir, rules: [...ir.rules, competing] }).diagnostics.map(d => d.code), ['flow.target-conflict']);
});

test('вложенный возврат сохраняет проверенный подтип и источник через аргументы', async t => {
  const { ir } = await fixture(t, `
    model Base { name: string; }
    model Child extends Base { extra: string; }
    model Detail { item: Base; }
    model Reply { detail: Detail; }
    enum S { make, use }
    op make(): Child;
    @call(S.make, make)
    @returnFlow(S.make, Child, Reply, { targetField: "detail.item" })
    op run(): Reply;
    @requires(#{sameOrigin: #[#{path: "arg.item"}, #{path: "arg.expected"}]})
    op use(item: Child, expected: Child): void;
    @call(S.use, use)
    @requires(#{sameOrigin: #[#{path: "arg.reply.detail.item"}, #{path: "arg.expected"}]})
    @requires(#{sameOrigin: #[#{path: "vars.p.detail.item"}, #{path: "arg.expected"}]})
    op relay(reply: Reply, expected: Child): void;
  `);
  const content = `Feature: Transfer
  Scenario: Subtypes
    When I call App.run() as p
    And I call App.make() as x at p.App.S.make
    Then x is App.Child = {"name":"one","extra":"two"}
    And p is App.Reply = {"detail":{"item":$x}}
    When I call App.make() as y
    Then y is App.Child = {"name":"one","extra":"two"}
    When I call App.relay(reply=$p, expected=$x) as q
    And I call App.use(item=$q::arg.reply.detail.item, expected=$x) as z at q.App.S.use
    Then z is void
    And q is void`;
  run(ir, content);
  run(ir, content.replace('detail.item, expected=$x', 'detail.item, expected=$y'), 'PRECONDITION_FAILED');
  run(ir, content.replace('"item":$x', '"item":{"type":"App.Child","name":"one","extra":"two"}'), 'RESULT_VALUE');
});

test('инвариант объединения использует тип результата, переданного во вложенное поле', async t => {
  const { ir } = await fixture(t, `
    @invariant(#{eq: #[#{path: "self.label"}, "first"]})
    model A { label: string; type: string; }
    @invariant(#{eq: #[#{path: "self.label"}, "second"]})
    model B { label: string; type: string; }
    model Other { label: string; type: string; }
    model Reply { item: A | B; }
    enum S { load }
    op load(): B;
    @call(S.load, load)
    @returnFlow(S.load, B, Reply, { targetField: "item" })
    op run(): Reply;
    op inspect(reply: Reply): void;
  `);
  const content = `Feature: Transfer
  Scenario: Union member
    When I call App.run() as p
    And I call App.load() as x at p.App.S.load
    Then x is App.B = {"label":"second","type":"App.A"}
    And p is App.Reply = {"item":$x}
    When I call App.inspect(reply=$p) as q
    Then q is void`;
  run(ir, content);
  run(ir, content.replace('"second"', '"first"'), 'INVARIANT_FAILED');
  const literal = `Feature: Transfer
  Scenario: Untagged fixture
    When I call App.inspect(reply={"item":{"label":"second","type":"App.B"}}) as q
    Then q is void`;
  run(ir, literal, 'CONDITION_UNKNOWN');
  run(ir, literal.replace('"label":"second"', '"$type":"App.Other","label":"second"'), 'TYPE_MISMATCH');
});

test('составные ссылки повторно используют поддерево происхождения', () => {
  const index = typeIndex({ types: [{ kind: 'Array', id: 'Row', element: 'string' },
    { kind: 'Array', id: 'Rows', element: 'Row' }] });
  const make = (type: string, resolve: Parameters<typeof fieldTemplate>[4]) => fieldTemplate(
    Array(512).fill(null), Array.from({ length: 512 }, (_, i) => ({ targetField: String(i), ref: 'x' + i })),
    type, index, resolve, (code, message) => assert.fail(code + ' ' + message));
  const child = make('Row', ref => ({ type: 'string', origin: ref, value: 'one' }));
  const parent = make('Rows', ref => ({ type: 'Row', origin: ref, ...child }));
  assert.equal(parent.origins.get('511')?.origins, child.origins);
  const binding = { type: 'Rows', origin: 'p', ...parent };
  assert.equal(index.project(binding, ['511']).origins, child.origins);
  assert.equal(index.project(binding, ['511', '17']).origin, 'x17');
  assert.ok(index.project(binding, ['511', '512']).error);
});

test('при повторе равные элементы и результаты различаются по индексу', async t => {
  const { ir } = await fixture(t, `
    enum S { read }
    op read(id:string):string;
    @call(S.read,read,{forEach:"arg.ids",parameter:read::parameters.id})
    @inputFlow(run::parameters.ids,S.read,read::parameters.id)
    @returnFlow(S.read,string,string,{index:1})
    op run(ids:string[]):string;`);
  const body = `Feature: Batch
    Scenario: Index
      When I call App.run(ids=["A","A"]) as p
      And I call App.read(id=$p::arg.ids.0) as a at p.App.S.read
      Then a is string = "A"
      When I call App.read(id=$p::arg.ids.1) as b at p.App.S.read
      Then b is string = "A"
      And p is string = $b`;
  run(ir, body);
  run(ir, body.replace('ids.1', 'ids.0'), 'FLOW_ORIGIN');
  run(ir, body.replace('$b', '$a'), 'FLOW_ORIGIN');
  run(ir, body.replace('ids.1', 'ids.2'), 'INVALID_REFERENCE');
  const outcome = ir.rules.find(r => r.kind === 'returnFlow');
  for (const index of [undefined, -1, 0.1]) {
    const rules = ir.rules.map(r => r !== outcome ? r : { ...r, args: [...r.args.slice(0, 3), { index }] });
    assert.deepEqual(analyzeSpec({ ...ir, rules }).diagnostics.map(d => d.code), ['flow.index']);
  }
});

const repeatedWrite = `
  enum S { write, other }
  model Written { file:string; note:string; }
  @error model FileFailure { file:string; note:string; }
  op write(file:string):Written | FileFailure;`;

const writeStep = (alias: string, file: string, outcome: string, site = 'write') =>
  'When I call App.write(file="' + file + '") as ' + alias + ' at p.App.S.' + site + '\n' +
  'Then ' + alias + ' is App.' + outcome + ' = {"file":"same","note":"same"}';

function batch(...lines: string[]) {
  return 'Feature: Batch\n  Scenario: Write\n' + lines.join('\n').split('\n').map(line => '    ' + line).join('\n');
}

test('stopOn оставляет второй вызов источником возврата для каждого символьного селектора', async t => {
  const parent = (name: string, index: string) => `
    @call(S.write,write,{forEach:"arg.files",parameter:write::parameters.file,stopOn:FileFailure})
    @call(S.other,write)
    @returnFlow(S.write,FileFailure,string,{index:"${index}",field:"file"})
    op ${name}(files:string[]):string;`;
  const selectors = [['chooseLast', 'last'], ['chooseFirst', 'firstOutcome'],
    ['chooseAny', 'anyOutcome'], ['chooseLatestFailure', 'lastOutcome']];
  const { ir } = await fixture(t, repeatedWrite + selectors.map(([operation, index]) => parent(operation, index)).join(''));
  const analysis = analyzeSpec(ir);
  const one = writeStep('a', 'a', 'Written'), two = writeStep('b', 'b', 'FileFailure');
  const extra = writeStep('c', 'c', 'FileFailure'), other = writeStep('x', 'x', 'FileFailure', 'other');
  for (const [operation, index] of selectors) {
    const start = 'When I call App.' + operation + '(files=["a","b","c"]) as p';
    const finish = 'Then p is string = $b.file';
    const result = run(ir, batch(start, one, two, other, finish));
    const { graph, scenario } = result;
    const rule = ir.rules.find(r => r.owner === 'App.' + operation && r.kind === 'returnFlow')!;
    assert.deepEqual(scenario.hits.flows, [rule.id]);
    for (const staticGraph of [analysis.data, analysis.behavior]) {
      const attrs = staticGraph.findEdge((_, a) => a.kind === 'returnFlow' && a.rule === rule.id);
      assert.equal(staticGraph.getEdgeAttribute(attrs!, 'index'), index);
    }
    const edge = graph.findEdge((_, a) => a.kind === 'dataFlow' && a.rule === rule.id)!;
    assert.equal(graph.source(edge), scenario.id + '/b');
    assert.equal(graph.target(edge), scenario.id + '/p');
    assert.equal(graph.getEdgeAttribute(edge, 'field'), 'file');
    assert.equal(graph.getEdgeAttribute(edge, 'returnCount'), 2);
    assert.equal(analyzeDataFlow(ir, { graph, scenarios:[scenario] }).transfers.linked, 1);
    run(ir, batch(start, one, two, other, finish.replace('$b', '$x')), 'FLOW_ORIGIN');
    run(ir, batch(start, one, two, other, finish.replace('.file', '.note')), 'FLOW_ORIGIN');
    run(ir, batch(start, one, two, extra, other, finish), 'CALL_COUNT');
    run(ir, batch(start.replace('["a","b","c"]', '[]'), other, finish.replace('$b', '$x')), 'FLOW_ORIGIN');
    const mutation = assessMutations(ir, [scenario], { kinds:['replaceSource'] }).results.find(r => r.rule === rule.id)!;
    assert.deepEqual([mutation.after, mutation.status, mutation.scenarios[0].code], ['App.S.other', 'detected', 'FLOW_ORIGIN']);
  }
});

test('выбор исхода повторного шага проверяет конкретный вызов и вложенный путь', async t => {
  const parent = (name: string, index: string) => `
    @call(S.write,write,{forEach:"arg.files",parameter:write::parameters.file})
    @call(S.other,write)
    @returnFlow(S.write,FileFailure,Reply,{index:"${index}",field:"file",targetField:"detail.file"})
    op ${name}(files:string[]):Reply;`;
  const { ir } = await fixture(t, repeatedWrite + 'model Reply { detail: { file:string; }; }' +
    parent('chooseAny', 'anyOutcome') + parent('chooseLatestFailure', 'lastOutcome'));
  const any = 'When I call App.chooseAny(files=["a","b","c","d","e"]) as p';
  const latest = any.replace('chooseAny', 'chooseLatestFailure');
  const steps = [writeStep('a', 'a', 'Written'), writeStep('b', 'b', 'FileFailure'),
    writeStep('c', 'c', 'Written'), writeStep('d', 'd', 'FileFailure'), writeStep('e', 'e', 'Written'),
    writeStep('x', 'x', 'FileFailure', 'other')];
  const result = (value: string) => 'Then p is App.Reply = {"detail":{"file":' + value + '}}';
  for (const start of [any, latest]) {
    const { graph, scenario } = run(ir, batch(start, ...steps, result('$d.file')));
    const edge = graph.findEdge((_, attr) => attr.kind === 'dataFlow')!;
    assert.equal(graph.getEdgeAttribute(edge, 'returnCount'), 5);
    assert.equal(graph.getEdgeAttribute(edge, 'targetField'), 'detail.file');
    assert.equal(analyzeDataFlow(ir, { graph }).transfers.linked, 1);
    const attrs = { ...graph.getEdgeAttributes(edge) };
    graph.dropEdge(edge);
    graph.addDirectedEdge(scenario.id + '/b', scenario.id + '/p', attrs);
    assert.equal(analyzeDataFlow(ir, { graph }).transfers.linked, start === any ? 1 : 0);
    assert.equal(analyzeDataFlow(ir, { graph, scenarios:[scenario] }).transfers.linked, 0);
    graph.removeNodeAttribute(scenario.id + '/d', 'outcome');
    const incomplete = analyzeDataFlow(ir, { graph });
    assert.equal(incomplete.transfers.linked, 0);
    assert.deepEqual(incomplete.findings.filter(f => f.code === 'DATAFLOW_UNDECLARED').map(f => f.from), [scenario.id + '/b']);
    for (const value of ['$e.file', '$x.file', '$d.note', '"same"']) {
      run(ir, batch(start, ...steps, result(value)), 'FLOW_ORIGIN');
    }
    run(ir, batch(start.replace('["a","b","c","d","e"]', '["a"]'), steps[0], steps[5], result('$x.file')), 'FLOW_ORIGIN');
  }
  run(ir, batch(any, ...steps, result('$b.file')));
  run(ir, batch(latest, ...steps, result('$b.file')), 'FLOW_ORIGIN');

  // Проверка Then для d после возврата, хотя вызов d уже начался.
  const [startD, finishD] = steps[3].split('\n');
  const [startB, finishB] = steps[1].split('\n');
  for (const start of [any, latest]) {
    const prefix = [start, ...steps.slice(0, 3), startD, steps[4], steps[5]];
    const { graph, scenario } = run(ir, batch(...prefix, result('$b.file'), finishD));
    run(ir, batch(...prefix, result('$d.file'), finishD), 'INVALID_REFERENCE');
    assert.equal(analyzeDataFlow(ir, { graph }).transfers.linked, 1);
    const edge = graph.findEdge((_, attr) => attr.kind === 'dataFlow')!;
    const attrs = { ...graph.getEdgeAttributes(edge) };
    assert.equal(attrs.returnCount, 5);
    graph.setEdgeAttribute(edge, 'returnCount', 4);
    assert.equal(analyzeDataFlow(ir, { graph }).transfers.linked, 0);
    graph.dropEdge(edge);
    graph.addDirectedEdge(scenario.id + '/d', scenario.id + '/p', attrs);
    assert.equal(analyzeDataFlow(ir, { graph }).transfers.linked, 0);
    run(ir, batch(start, steps[0], startB, steps[2], steps[3], finishB, steps[4], steps[5], result('$d.file')));
  }
});

test('первый подходящий вызов и последний вызов различаются при продолжении обхода', async t => {
  const parent = (name: string, index: string) => `
    @call(S.write,write,{forEach:"arg.files",parameter:write::parameters.file})
    @returnFlow(S.write,FileFailure,string,{index:"${index}",field:"file"})
    op ${name}(files:string[]):string;`;
  const { ir } = await fixture(t, repeatedWrite + parent('chooseLast', 'last') + parent('chooseFirst', 'firstOutcome'));
  const first = 'When I call App.chooseFirst(files=["a","b","c"]) as p';
  const last = first.replace('chooseFirst', 'chooseLast');
  const one = writeStep('a', 'a', 'Written'), two = writeStep('b', 'b', 'FileFailure');
  const three = writeStep('c', 'c', 'FileFailure');
  const fromSecond = 'Then p is string = $b.file', fromThird = 'Then p is string = $c.file';
  const acceptedFirst = run(ir, batch(first, one, two, three, fromSecond));
  const acceptedLast = run(ir, batch(last, one, two, three, fromThird));
  const incompleteFirst = acceptedFirst.graph.copy();
  incompleteFirst.removeNodeAttribute(acceptedFirst.scenario.id + '/c', 'outcome');
  assert.equal(analyzeDataFlow(ir, { graph:incompleteFirst }).transfers.linked, 0);
  run(ir, batch(first, one, two, three, fromThird), 'FLOW_ORIGIN');
  run(ir, batch(last, one, two, three, fromSecond), 'FLOW_ORIGIN');
  run(ir, batch(last, one, two, three.replace('FileFailure', 'Written'), fromSecond), 'FLOW_ORIGIN');
  const noMatch = first.replace('["a","b","c"]', '["a"]');
  run(ir, batch(noMatch, one, fromSecond.replace('$b', '$a')), 'FLOW_ORIGIN');
  const late = run(ir, batch(last, one, two, fromSecond, three));
  const lateReturn = late.graph.findEdge((_, a) => a.kind === 'dataFlow')!;
  assert.equal(late.graph.getEdgeAttribute(lateReturn, 'returnCount'), 2);
  assert.equal(analyzeDataFlow(ir, { graph:late.graph, scenarios:[late.scenario] }).transfers.linked, 1);
  const stale = analyzeDataFlow(ir, { graph:late.graph, scenarios:[acceptedLast.scenario] });
  assert.equal(stale.transfers.linked, 0);
  assert.equal(stale.transfers.status, 'partial');
  assert.ok(stale.diagnostics.some(d => d.code === 'DATAFLOW_GRAPH'));
  late.graph.removeNodeAttribute(late.scenario.id + '/c', 'outcome');
  assert.equal(analyzeDataFlow(ir, { graph:late.graph }).transfers.linked, 1);

  // Имитируем подмену ребра между двумя вызовами с тем же типом и значением.
  for (const [result, wrong] of [[acceptedFirst, 'c'], [acceptedLast, 'b']] as const) {
    const { graph, scenario } = result;
    const edge = graph.findEdge((_, a) => a.kind === 'dataFlow')!;
    const attrs = graph.getEdgeAttributes(edge);
    graph.dropEdge(edge);
    graph.addDirectedEdge(scenario.id + '/' + wrong, scenario.id + '/p', attrs);
    const audited = analyzeDataFlow(ir, { graph, scenarios:[scenario] });
    assert.equal(audited.transfers.linked, 0);
    assert.equal(audited.findings.filter(f => f.code === 'DATAFLOW_UNDECLARED').length, 1);
  }
});

test('подмена источника учитывает порядок подтверждений обычного и вложенного ответа', async t => {
  const { ir } = await fixture(t, `
    enum S { first, other, nested }
    op read():string;
    @call(S.nested,read)
    @returnFlow(S.nested,string,string)
    op wrap():string;
    @call(S.first,read)
    @call(S.other,read)
    @returnFlow(S.first,string,string,{index:"last"})
    op plain():string;
    @call(S.first,read)
    @call(S.other,wrap)
    @returnFlow(S.first,string,string,{index:"firstOutcome"})
    op nested():string;`);
  const first = 'When I call App.read() as a at p.App.S.first';
  const returned = 'Then p is string = $a';
  for (const [op, steps, then] of [
    ['plain', ['When I call App.read() as b at p.App.S.other'], 'Then b is string = "same"'],
    ['nested', ['When I call App.wrap() as b at p.App.S.other',
      'When I call App.read() as c at b.App.S.nested'], 'Then b is string = $c'],
  ] as const) {
    const prefix = ['When I call App.' + op + '() as p', first, ...steps, 'Then a is string = "same"'];
    if (op === 'nested') prefix.push('Then c is string = "same"');
    const rule = ir.rules.find(r => r.kind === 'returnFlow' && r.owner === 'App.' + op)!;
    function mutation(order: string[]) {
      const { scenario } = run(ir, batch(...prefix, ...order));
      return assessMutations(ir, [scenario], { kinds:['replaceSource'] }).results.find(r => r.rule === rule.id)!;
    }
    const absent = mutation([returned, then]);
    assert.deepEqual([absent.after, absent.status, absent.reason], ['App.S.other', 'untested', 'alternative-unobserved']);
    const available = mutation([then, returned]);
    assert.deepEqual([available.status, available.scenarios[0].code], ['detected', 'FLOW_ORIGIN']);
  }
});

test('статическая принадлежность параметров, альтернативы, поля и типы', async t => {
  const { ir } = await fixture(t);
  const input = ir.rules.find(r => r.kind === 'inputFlow');
  const output = ir.rules.find(r => r.kind === 'returnFlow');
  for (const [rule, i, replacement, kind] of [
    [input, 0, 'App.read::parameters.id', 'parameter'],
    [input, 1, 'App.S.missing', 'site'],
    [input, 2, 'App.run::parameters.request', 'parameter'],
    [input, 3, {}, 'type'],
    [input, 3, { field: 'absent' }, 'field'],
    [input, 3, { field: 'id', each: true }, 'index'],
    [output, 0, 'App.S.missing', 'site'],
    [output, 1, 'int32', 'result'],
    [output, 2, 'int32', 'result'],
    [output, 3, { field: 'number' }, 'type'],
    [output, 3, { field: 'unknown' }, 'field'],
    [output, 3, { field: 'token', index: 1 }, 'index'],
  ]) {
    const rules = ir.rules.map(r => r !== rule ? r : { ...r, args: r.args.with(i, replacement) });
    assert.deepEqual(analyzeSpec({ ...ir, rules }).diagnostics.map(d => d.code), ['flow.' + kind]);
  }
});

test('явное поле пересечения с Record точнее индексатора в передачах, условиях и границах', async t => {
  const { ir } = await fixture(t, `
    model Note { @minLength(2) subject:string; meta:{key:string;}; }
    alias Open = Note & Record<unknown>;
    enum Step { send }
    op send(text:string):Open;
    @call(Step.send,send)
    @inputFlow(publish::parameters.note,Step.send,send::parameters.text,{field:"subject"})
    @returnFlow(Step.send,Open,string,{field:"meta.key"})
    @ensures(#{exists:#{path:"arg.note.extension.label"}})
    op publish(note:Open):string;
    @call(Step.send,send)
    @inputFlow(deliver::parameters.fields,Step.send,send::parameters.text,{field:"extra"})
    op deliver(fields:Record<string>):void;`);
  run(ir, `Feature: Records
    Scenario: Transfer
      When I call App.publish(note={"subject":"hi","meta":{"key":"a"},"extension":{"label":"x"}}) as p
      And I call App.send(text=$p::arg.note.subject) as x at p.App.Step.send
      Then x is App.Open = {"subject":"hi","meta":{"key":"b"}}
      And p is string = $x.meta.key`);
  assert.deepEqual(analyzeBoundaries(ir, []).points.map(p => [p.path, p.value]),
    [1, 2, 3].map(n => ['arg.note.subject', n]));
  for (const [kind, replacement, code] of [
    ['inputFlow', { field: 'subject.missing' }, 'flow.field'],
    ['inputFlow', { field: 'meta' }, 'flow.type'],
    ['returnFlow', { field: 'meta.missing' }, 'flow.field'],
    ['ensures', { exists: { path: 'arg.note.subject.missing' } }, 'condition.path'],
    ['ensures', { gt: [{ get: [{ path: 'arg.note' }, 'subject'] }, 0] }, 'condition.type'],
  ]) {
    const rules = ir.rules.map(r => r.owner === 'App.publish' && r.kind === kind
      ? { ...r, args: r.args.with(-1, replacement) } : r);
    assert.deepEqual(analyzeSpec({ ...ir, rules }).diagnostics.map(d => d.code), [code]);
  }
});

test('вложенный возврат обновляет историю до чтения массива потребителем', async t => {
  const { ir } = await fixture(t, `
    enum S { read, build, save }
    op read():string[];
    @call(S.read, read)
    @returnFlow(S.read, string[], string[])
    op build(): string[];
    op save(text:string):void;
    @call(S.build, build)
    @call(S.save, save, { forEach:"steps.App.S.build.result", parameter:save::parameters.text })
    @ensures(#{eq: #[#{path:"history.App.S.build.0.result.0"}, "A"]})
    op run():void;`);
  const body = `Feature: Batch
    Scenario: Build
      When I call App.run() as p
      And I call App.build() as b at p.App.S.build
      And I call App.read() as a at b.App.S.read
      Then a is string[] = ["A"]
      And b is string[] = $a
      When I call App.save(text="A") as c at p.App.S.save
      Then p is void`;
  run(ir, body);
  const early = body.split('\n');
  early.splice(4, 0, early.splice(7, 1)[0]);
  run(ir, early.join('\n'), 'CALL_ORDER');
});

test('прежний путь $alias.arg.id по-прежнему указывает на поле результата', async t => {
  const { ir } = await fixture(t, `
    model Response { arg: { id:string }; }
    op read():Response;
    @requires(#{eq: #[#{path:"arg.value"}, "A"]})
    op check(value:string):void;`);
  run(ir, `Feature: Field
    Scenario: Result
      When I call App.read() as p
      Then p is App.Response = {"arg":{"id":"A"}}
      When I call App.check(value=$p.arg.id) as c
      Then c is void`);
});

test('потомок не читает ещё не подтверждённый ответ предка, ранняя ссылка в соседней ветви допустима', async t => {
  const { ir } = await fixture(t, `
    enum S { read, nested, sibling }
    op read(x:string):void;
    @call(S.read, read) op nested():string;
    @call(S.sibling, read)
    @call(S.nested, nested) op run(x:string):string;`);
  const body = `Feature: Responses
    Scenario: Nested
      When I call App.run(x="abc") as p
      And I call App.nested() as q at p.App.S.nested
      And I call App.read(x=$q) as s at p.App.S.sibling
      And I call App.read(x="abc") as c at q.App.S.read
      Then p is string = "abc"
      And q is string = "abc"`;
  run(ir, body);
  run(ir, body.replace('x=$q', 'x=$p::arg.x'));
  run(ir, body.replace('x=$q', 'x=$p'), 'INVALID_REFERENCE');
  run(ir, body.replace('x="abc") as c', 'x=$p) as c'), 'INVALID_REFERENCE');
  run(ir, body.replace('      Then p is string = "abc"\n', '')
    .replace('      And I call App.nested', '      Then p is string = "abc"\n      When I call App.nested')
    .replace('x="abc") as c', 'x=$p) as c').replace('And q is', 'Then q is'));
});

test('снимок потомка проверяет подтверждение предка именно в месте наблюдения', async t => {
  const { ir } = await fixture(t, `
    model Base { n:int32; }
    enum S { snap, nested, other }
    @snapshot(Base) @ensures(#{unchanged:"data"}) op snap():void;
    @call(S.snap, snap) op parent():Base;
    @call(S.nested, parent) op outer():Base;
    op other():Base;
    @call(S.other, other) @call(S.snap, snap) op branches():void;`);
  const start = 'Feature: Snapshots\nScenario: Snap\nWhen I call App.parent() as p\n';
  const confirm = 'Then p is App.Base = {"n":1}\n';
  const before = 'Given snapshot before c = $p\n';
  const snap = 'When I call App.snap() as c at p.App.S.snap\n';
  const after = 'Then snapshot after c = $p\n';
  run(ir, start + before + snap + after + confirm, 'INVALID_REFERENCE');
  run(ir, start + before + confirm + snap + after, 'INVALID_REFERENCE');
  run(ir, start + before.replace('$p', '{"n":1}') + snap + after + confirm, 'INVALID_REFERENCE');
  run(ir, start + confirm + before + snap + after);
  const outer = start.replace('App.parent', 'App.outer');
  const nested = 'When I call App.parent() as q at p.App.S.nested\n';
  run(ir, outer + before + nested + snap.replace('at p.', 'at q.') + after + confirm, 'INVALID_REFERENCE');
  const sibling = 'Feature: Snapshots\nScenario: Snap\nWhen I call App.branches() as a\n' +
    'And I call App.other() as p at a.App.S.other\n';
  run(ir, sibling + before + snap.replace('at p.', 'at a.') + after + confirm + 'Then a is void');
});

test('vars скрывает неподтверждённое значение и его метаданные от потомка', async t => {
  const { ir } = await fixture(t, `
    model Base { n:int32; }
    enum S { read, nested, other }
    @requires(#{eq: #[#{path:"vars.p.n"}, 1]}) op read():void;
    @call(S.read, read) op parent():Base;
    @call(S.nested, parent) op outer():Base;
    op other():Base;
    @call(S.read, read) @call(S.other, other) op branches():void;`);
  const start = 'Feature: Vars\nScenario: Read\nWhen I call App.parent() as p\n';
  const confirm = 'Then p is App.Base = {"n":1}\n';
  const read = 'When I call App.read() as c at p.App.S.read\n';
  const requirement = ir.rules.find(r => r.kind === 'requires');
  const path = { path: 'vars.p' };
  const sibling = start.replace('App.parent() as p', 'App.branches() as a') +
    'When I call App.other() as p at a.App.S.other\n' + read.replace('at p.', 'at a.') + confirm +
    'Then a is void';
  for (const expr of [requirement.args[0], { is: [path, 'App.Base'] }, { sameOrigin: [path, path] },
    { exists: { get: [{ path: 'vars' }, 'p'] } }]) {
    requirement.args[0] = expr;
    assert.equal(run(ir, start + read + confirm, 'CONDITION_UNKNOWN').scenario.status, 'unknown');
    run(ir, start + confirm + read);
    run(ir, sibling);
    const outer = start.replace('App.parent', 'App.outer') + 'When I call App.parent() as q at p.App.S.nested\n';
    run(ir, outer + read.replace('at p.', 'at q.') + confirm, 'CONDITION_UNKNOWN');
  }
  requirement.args[0] = { eq: [{ keys: { path: 'vars' } }, []] };
  run(ir, start + read + confirm);
  requirement.args[0] = { absent: path };
  run(ir, start + read + confirm, 'CONDITION_UNKNOWN');
});

test('измерение времени родителя не подтверждает его результат для лимита потомка', async t => {
  const { ir } = await fixture(t, `
    enum S { read }
    @timeout(#{path:"vars.p"}) op read():void;
    @timeout(1) @call(S.read, read, {when:{path:"arg.go"}}) op parent(go:boolean):1;`);
  const start = 'Feature: Limits\nScenario: Verify\nWhen I call App.parent(go=false) as p\n' +
    'Then timing p = {"duration":1}\n';
  const call = 'When I call App.read() as x at p.App.S.read\nThen timing x = {"duration":1}\n';
  const rejection = 'And violation CALL_FORBIDDEN';
  const blocked = run(ir, start + call + rejection, 'CONDITION_UNKNOWN');
  assert.equal(blocked.scenario.status, 'unknown');
  assert.equal(blocked.scenario.rejection, undefined);
  const input = parseFeature(start + 'Then p is 1\n' + call + rejection);
  assert.deepEqual(input.diagnostics, []);
  const result = simulate(ir, input.scenarios[0]);
  assert.equal(result.scenario.status, 'negative');
  assert.equal(result.scenario.rejection.code, 'CALL_FORBIDDEN');
});

test('ключ состояния после дочернего шага не использует неподтверждённый ответ предка', async t => {
  const { ir } = await fixture(t, `
    scalar Id extends string;
    @protocol(P.Off, Id, {instances:true,terminal:[P.On]}) enum P {Off, On}
    enum S { start }
    @transition(P.Off, P.On, void) op start(id:Id):void;
    @call(S.start, start) op parent():Id;`);
  const start = 'Feature: Key\nScenario: Check\nWhen I call App.parent() as p\n';
  const confirm = 'Then p is App.Id = "id"\n';
  const check = 'When I call App.start(id="id") as x at p.App.S.start\nThen state App.P.On for $p\n';
  run(ir, start + check + confirm, 'INVALID_REFERENCE');
  run(ir, start + confirm + check);
});
