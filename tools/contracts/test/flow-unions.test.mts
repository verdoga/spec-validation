import type { Spec } from '../src/index.mjs';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyzeSpec, compileSpec, parseFeature, runValidation, simulate } from '../src/index.mjs';
import { analyzeDataFlow } from '../src/dataflow.mjs';

async function fixture(t: TestContext, declarations: string) {
  const root = await mkdtemp(join(tmpdir(), 'flow-unions-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.tsp'), `import "@spec-validation/contracts";
    using Spec; namespace Mail;
    enum Site { read, convert, write }
    ${declarations}`);
  return root;
}

function run(ir: Spec, body: string, error?: string) {
  const feature = parseFeature('Feature: Route\nScenario: Transfer\n' + body);
  assert.deepEqual(feature.diagnostics, []);
  const result = simulate(ir, feature.scenarios[0]);
  assert.deepEqual(result.diagnostics.map(d => d.code), error ? [error] : [], JSON.stringify(result.diagnostics));
  if (!error) assert.equal(result.scenario.status, 'passed');
  return result.scenario;
}

const direct = `
  op read(): Receipt;
  op write(name: string): void;
  @call(Site.read, read)
  @call(Site.write, write, {after: Site.read, on: Receipt})
  @flow(Site.read, Receipt, Site.write, write::parameters.name, {field: "place.label"})
  op send(): void;`;

test('один @flow связывает два отказа и подтверждает фактический исход источника', async t => {
  const root = await fixture(t, `
    enum Extra { mirror }
    model Ready { label: string; }
    model Busy { label: string; }
    model Denied { label: string; }
    op read(): Ready | Busy | Denied;
    op write(name: string): void;
    @call(Site.read, read)
    @call(Extra.mirror, read)
    @call(Site.write, write, {after: Site.read})
    @flow(Site.read, Busy | Denied, Site.write, write::parameters.name, {field: "label"})
    op send(): void;`);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  const { data, diagnostics } = analyzeSpec(ir);
  assert.deepEqual(diagnostics, []);
  const flow = ir.rules.find(rule => rule.kind === 'flow')!;
  const edges = data.filterEdges((_, attrs) => attrs.kind === 'flow').map(id => data.getEdgeAttributes(id));
  assert.deepEqual(edges.map(attrs => [attrs.rule, attrs.result, attrs.origin, attrs.conditional]), [
    [flow.id, 'Mail.Busy', 'Mail.read::result:Mail.Busy', true],
    [flow.id, 'Mail.Denied', 'Mail.read::result:Mail.Denied', true],
  ]);
  const body = (type: string, reference = '$r.label', mirror = 'Mail.Denied') => `When I call Mail.send() as p
    And I call Mail.read() as r at p.Mail.Site.read
    Then r is Mail.${type} = {"label":"same"}
    When I call Mail.read() as m at p.Mail.Extra.mirror
    Then m is ${mirror} = {"label":"same"}
    When I call Mail.write(name=${reference}) as w at p.Mail.Site.write
    Then p is void`;
  for (const type of ['Busy', 'Denied']) {
    const feature = parseFeature('Feature: Route\nScenario: Transfer\n' + body(type));
    assert.deepEqual(feature.diagnostics, []);
    const { graph, scenario, diagnostics: errors } = simulate(ir, feature.scenarios[0]);
    assert.deepEqual(errors, []);
    assert.deepEqual(scenario.hits.flows, [flow.id]);
    const link = graph.findEdge((_, attrs) => attrs.kind === 'dataFlow')!;
    assert.equal(graph.getEdgeAttribute(link, 'result'), 'Mail.' + type);
    const audit = analyzeDataFlow(ir, { graph, scenarios: [scenario] });
    assert.equal(audit.results.linked, 2);
    assert.equal(audit.inputs.linked, 1);
    assert.equal(audit.transfers.linked, 1);
  }
  run(ir, body('Busy', '$m.label'), 'FLOW_ORIGIN');
  run(ir, body('Busy', '$m.label', 'Mail.Ready'), 'FLOW_ORIGIN');
  run(ir, body('Denied', '"same"'), 'FLOW_ORIGIN');
  assert.deepEqual(run(ir, body('Ready')).hits.flows, []);
  const late = body('Busy').replace('    Then r is Mail.Busy = {"label":"same"}\n', '')
    .replace('    Then p is void', '    Then r is Mail.Busy = {"label":"same"}\n    And p is void');
  run(ir, late, 'FLOW_ORIGIN');
  const withoutRead = { ...ir, rules: ir.rules.map(rule => {
    if (rule.kind !== 'call' || rule.args[0] === 'Mail.Extra.mirror') return rule;
    return { ...rule, args: [...rule.args.slice(0, 2), { when: rule.args[0] !== 'Mail.Site.read' }] };
  }) };
  const omitted = body('Busy', '$m.label').replace(/    And I call Mail\.read\(\) as r[^\n]*\n    Then r[^\n]*\n/, '');
  run(withoutRead, omitted, 'FLOW_ORIGIN');
});

test('в повторных вызовах группа сохраняет номера источников и засчитывает вариант один раз', async t => {
  const root = await fixture(t, `
    op read(): "ok" | "busy" | "denied";
    op write(name: string): void;
    union Retriable { "busy" }
    union Failed { "busy", Retriable, "denied" }
    @call(Site.read, read, {count: 2})
    @call(Site.write, write, {after: Site.read, count: 2})
    @flow(Site.read, Failed, Site.write, write::parameters.name)
    op send(): void;`);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);
  const flow = ir.rules.find(rule => rule.kind === 'flow')!;
  const body = (first: string, argument: string, second = '$b') => `When I call Mail.send() as p
    And I call Mail.read() as a at p.Mail.Site.read
    Then a is "${first}"
    When I call Mail.read() as b at p.Mail.Site.read
    Then b is "denied"
    When I call Mail.write(name=${argument}) as x at p.Mail.Site.write
    And I call Mail.write(name=${second}) as y at p.Mail.Site.write
    Then p is void`;
  assert.deepEqual(run(ir, body('busy', '$a')).hits.flows, [flow.id, flow.id]);
  assert.deepEqual(run(ir, body('ok', '$a')).hits.flows, [flow.id]);
  run(ir, body('busy', '$b', '$a'), 'FLOW_ORIGIN');
  run(ir, body('ok', '$b'), 'FLOW_ORIGIN');
  const exact = ['"busy"', '"denied"'].map(type => ({...flow, id: flow.id + type,
    args: [flow.args[0], type, ...flow.args.slice(2)]}));
  run({ ...ir, rules: [...ir.rules.filter(rule => rule !== flow), ...exact] }, body('busy', '$a'), 'FLOW_ORIGIN');
});

test('группа с неверным вариантом не создаёт графовых рёбер и обязательств', async t => {
  const transfer = (name: string, outcomes: string, field = 'label', on?: string, target = 'write') => `
    @call(Site.read, read)
    @call(Site.write, ${target}${on ? ', {after: Site.read, on: ' + on + '}' : ''})
    @flow(Site.read, ${outcomes}, Site.write, ${target}::parameters.name${field ? ', {field: "' + field + '"}' : ''})
    op ${name}(): void;`;
  const root = await fixture(t, `
    model Busy { label: string; }
    model Denied { label: string; }
    model Foreign { label: string; }
    model NoLabel { position: string; }
    model BadLabel { label: int32; }
    model OptionalLabel { label?: string; }
    union Empty { }
    op read(): Busy | Denied | NoLabel | BadLabel | OptionalLabel | void;
    op write(name: string): void;
    op acceptBusy(name: Busy): void;
    ${transfer('foreign', 'Busy | Foreign')}
    ${transfer('voidMember', 'Busy | void')}
    ${transfer('empty', 'Busy | Empty')}
    ${transfer('missing', 'Busy | NoLabel')}
    ${transfer('incompatible', 'Busy | BadLabel')}
    ${transfer('narrow', 'Busy | Denied', '', undefined, 'acceptBusy')}
    ${transfer('optional', 'Busy | OptionalLabel')}
    ${transfer('filtered', 'Busy | Denied', 'label', 'Busy')}`);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  const { data, diagnostics } = analyzeSpec(ir);
  const expected = [['foreign', 'flow.result'], ['voidMember', 'flow.result'], ['empty', 'flow.result'],
    ['missing', 'flow.field'], ['incompatible', 'flow.type'], ['narrow', 'flow.type'], ['optional', 'flow.field'],
    ['filtered', 'flow.outcome']];
  assert.deepEqual(diagnostics.map(d => [d.owner, d.code]), expected.map(([owner, code]) => ['Mail.' + owner, code]));
  assert.deepEqual(data.filterEdges((_, attrs) => attrs.kind === 'flow'), []);
  const audit = analyzeDataFlow(ir);
  assert.equal(audit.inputs.linked, 0);
  assert.equal(audit.results.linked, 0);
});

test('общая ссылка работает с известной ветвью, при совпадении форм и без фикстуры', async t => {
  const root = await fixture(t, `
    model Room { label: string; }
    model Desk { label: string; }
    model Receipt { place: Room | Desk; }
    ${direct}`);
  const report = await runValidation({ root, stage: 'check', graphs: true });
  assert.deepEqual(report.diagnostics, []);
  assert.ok(report.ok);
  const edge = report.graphs.data.edges.find(e => e.attributes.kind === 'flow');
  assert.equal(edge.attributes.field, 'place.label');
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  const body = (value: unknown) => `When I call Mail.send() as p
    And I call Mail.read() as r at p.Mail.Site.read
    Then r is Mail.Receipt${value}
    When I call Mail.write(name=$r.place.label) as w at p.Mail.Site.write
    Then p is void`;
  for (const value of ['', ' = {"place":{"label":"A"}}', ' = {"place":{"$type":"Mail.Desk","label":"A"}}']) {
    assert.deepEqual(run(ir, body(value)).hits.flows, [edge.attributes.rule]);
  }
  run(ir, body(' = {"place":{"label":"A"}}').replace('$r.place.label', '"A"'), 'FLOW_ORIGIN');
});

test('вложенные объединения, наследование и разные совместимые типы поля у @flow и @derive', async t => {
  const root = await fixture(t, `
    model Area { label: "a" | "b"; }
    model Room extends Area { }
    scalar Name extends string;
    model Desk { label: Name; }
    union Place { Room, Desk }
    model Floor { place: Place; }
    model Wing { place: {label: "c"}; }
    model Receipt { address: Floor | Wing; }
    ${direct.replace('place.label', 'address.place.label')}
    op convert(name: string): int32;
    op store(n: int32): void;
    @call(Site.read, read)
    @call(Site.convert, convert)
    @call(Site.write, store)
    @derive(Site.read, Receipt, Site.write, store::parameters.n, convert, {field:"address.place.label"})
    op save(): void;`);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);
  const common = `When I call Mail.save() as p
    And I call Mail.read() as r at p.Mail.Site.read
    Then r is Mail.Receipt
    When I call Mail.convert(name=$r.address.place.label) as c at p.Mail.Site.convert
    And I call Mail.store(n=$c) as w at p.Mail.Site.write
    Then p is void`;
  assert.equal(run(ir, common).hits.flows.length, 1);
  run(ir, common.replace('$r.address.place.label', '"a"'), 'FLOW_ORIGIN');
  run(ir, common.replace('Mail.Receipt', 'Mail.Receipt = {"address":{"$type":"Mail.Floor","place":{"$type":"Mail.Room","label":"b"}}}'));
});

test('отсутствие, необязательность, null в середине и несовместимый конец пути дают разные ошибки', async t => {
  const flow = (name: string, field = name, operation = 'write') => `
    @call(Site.read, read)
    @call(Site.write, ${operation})
    @flow(Site.read, Receipt, Site.write, ${operation}::parameters.name, {field:"${field}.label"})
    op ${name}(): void;`;
  const root = await fixture(t, `
    model Desk { label: string; }
    model Missing { position: string; }
    model Optional { label?: string; }
    model Wrong { label: int32; }
    model Nullable { label: string | null; }
    union Empty {}
    model Receipt {
      missing: Desk | Missing;
      optional: Optional | Desk;
      prefix?: Desk | {label:"a"};
      middle: Desk | null;
      empty: Desk | Empty;
      mixed: Desk | Wrong;
      nullable: Desk | Nullable;
    }
    op read(): Receipt;
    op write(name: string): void;
    op permitNull(name: string | null): void;
    op permitBoth(name: string | int32): void;
    op convert(name: string): string;
    ${['missing', 'optional', 'prefix', 'middle', 'empty', 'mixed', 'nullable'].map(name => flow(name)).join('')}
    ${flow('acceptedNull', 'nullable', 'permitNull')}
    ${flow('acceptedBoth', 'mixed', 'permitBoth')}
    @call(Site.read, read)
    @call(Site.convert, convert)
    @call(Site.write, write)
    @derive(Site.read, Receipt, Site.write, write::parameters.name, convert, {field:"mixed.label"})
    op map(): void;`);
  const report = await runValidation({ root, stage: 'check' });
  assert.equal(report.ok, false);
  assert.deepEqual(report.diagnostics.map(d => [d.owner, d.code]), [
    ['Mail.missing', 'flow.field'], ['Mail.optional', 'flow.field'], ['Mail.prefix', 'flow.field'],
    ['Mail.middle', 'flow.field'], ['Mail.empty', 'flow.field'], ['Mail.mixed', 'flow.type'],
    ['Mail.nullable', 'flow.type'], ['Mail.map', 'flow.via'],
  ]);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  const body = `When I call Mail.acceptedNull() as p
    And I call Mail.read() as r at p.Mail.Site.read
    Then r is Mail.Receipt
    When I call Mail.permitNull(name=$r.nullable.label) as w at p.Mail.Site.write
    Then p is void`;
  run(ir, body);
  run(ir, body.replace('acceptedNull', 'nullable').replace('permitNull', 'write'), 'TYPE_MISMATCH');
  run(ir, body.replace('acceptedNull', 'optional').replace('nullable', 'optional').replace('permitNull', 'write'), 'INVALID_REFERENCE');
});

test('правило общего поля действует и при передаче аргумента родителя и возврате', async t => {
  const root = await fixture(t, `
    model Room { label: "a"; }
    model Desk { label: "b"; }
    model Receipt { place: Room | Desk; }
    op read(name: string): Receipt;
    @call(Site.read, read)
    @inputFlow(send::parameters.place, Site.read, read::parameters.name, {field: "label"})
    @returnFlow(Site.read, Receipt, string, {field: "place.label"})
    op send(place: Room | Desk): string;`);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);
  const body = `When I call Mail.send(place={"label":"b"}) as p
    And I call Mail.read(name=$p::arg.place.label) as r at p.Mail.Site.read
    Then r is Mail.Receipt
    And p is string = $r.place.label`;
  assert.equal(run(ir, body).hits.flows.length, 2);
  const field = ir.types.find(t => t.id === 'Mail.Room').properties[0];
  for (const [change, code] of [[{ type: 'int32' }, 'flow.type'], [{ optional: true }, 'flow.field']]) {
    Object.assign(field, { type: '"a"', ...change });
    assert.deepEqual(analyzeSpec(ir).diagnostics.map(d => d.code), [code, code]);
  }
});

test('@inputFlow без field проверяет все варианты аргумента, в том числе при цикле', async t => {
  const transfer = (name: string, type: string) => `
    @call(Site.write, write)
    @inputFlow(${name}::parameters.key, Site.write, write::parameters.name)
    op ${name}(key:${type}):void;`;
  const root = await fixture(t, `
    union Codes { Codes, "a", "b" }
    union Empty {}
    union Cycle { Cycle }
    op write(name:string):void;
    ${transfer('send', '"a" | "b"')}
    ${transfer('recursive', 'Codes')}
    ${transfer('mixed', '"a" | int32')}
    ${transfer('nullable', '"a" | null')}
    ${transfer('empty', 'Empty')}
    ${transfer('cycle', 'Cycle')}`);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  const { diagnostics } = analyzeSpec(ir);
  assert.deepEqual(diagnostics.map(d => [d.code, d.owner]), ['mixed', 'nullable', 'empty', 'cycle']
    .map(name => ['flow.type', 'Mail.' + name]));
  for (const d of diagnostics) {
    const rule = ir.rules.find(r => r.owner === d.owner && r.kind === 'inputFlow')!;
    assert.deepEqual([d.rule, d.source], [rule.id, rule.source]);
  }
  const body = (op: string, value: string) => `When I call Mail.${op}(key="${value}") as p
    And I call Mail.write(name=$p::arg.key) as w at p.Mail.Site.write
    Then p is void`;
  for (const op of ['send', 'recursive']) for (const value of ['a', 'b']) {
    assert.equal(run(ir, body(op, value)).hits.flows.length, 1);
  }
  run(ir, body('send', 'a').replace('$p::arg.key', '"a"'), 'FLOW_ORIGIN');
  for (const op of ['mixed', 'nullable']) run(ir, body(op, 'a'), 'TYPE_MISMATCH');
});

test('each и forEach без field проверяют элементы всех массивов объединения', async t => {
  const root = await fixture(t, `
    alias Batch = "a"[] | "b"[];
    op write(name:string):void;
    @call(Site.write, write, {count:2})
    @inputFlow(send::parameters.keys, Site.write, write::parameters.name, {each:true})
    op send(keys:Batch):void;
    @call(Site.write, write, {forEach:"arg.keys", parameter:write::parameters.name})
    @inputFlow(copy::parameters.keys, Site.write, write::parameters.name)
    op copy(keys:Batch):void;
    @call(Site.write, write, {count:2})
    @inputFlow(bad::parameters.keys, Site.write, write::parameters.name, {each:true})
    op bad(keys:"a"[] | int32[]):void;`);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  assert.deepEqual(analyzeSpec(ir).diagnostics.map(d => [d.code, d.owner]), [['flow.type', 'Mail.bad']]);
  const body = (op: string) => `When I call Mail.${op}(keys=["a","a"]) as p
    And I call Mail.write(name=$p::arg.keys.0) as x at p.Mail.Site.write
    And I call Mail.write(name=$p::arg.keys.1) as y at p.Mail.Site.write
    Then p is void`;
  for (const op of ['send', 'copy']) {
    assert.equal(run(ir, body(op)).hits.flows.length, 2);
    run(ir, body(op).replace('keys.1', 'keys.0'), 'FLOW_ORIGIN');
  }
  run(ir, body('bad'), 'TYPE_MISMATCH');
});

test('при each совместимость нужна для всех типов элементов общего массива', async t => {
  const root = await fixture(t, `
    model Room { labels: string[]; }
    model Desk { labels: ("a" | "b")[]; }
    op write(name: string): void;
    @call(Site.write, write, {count:2})
    @inputFlow(send::parameters.place, Site.write, write::parameters.name, {field: "labels", each:true})
    op send(place: Room | Desk): void;`);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);
  run(ir, `When I call Mail.send(place={"labels":["a","b"]}) as p
    And I call Mail.write(name=$p::arg.place.labels.0) as x at p.Mail.Site.write
    And I call Mail.write(name=$p::arg.place.labels.1) as y at p.Mail.Site.write
    Then p is void`);
  ir.types.find(t => t.kind === 'Union' && t.variants.includes('"a"')).variants.push('int32');
  assert.deepEqual(analyzeSpec(ir).diagnostics.map(d => d.code), ['flow.type']);
});

test('прежний путь без объединения допускает необязательное поле только с фикстурой в трассе', async t => {
  const root = await fixture(t, `
    model Receipt { place: { label?: string; }; }
    ${direct}`);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);
  const body = `When I call Mail.send() as p
    And I call Mail.read() as r at p.Mail.Site.read
    Then r is Mail.Receipt
    When I call Mail.write(name=$r.place.label) as w at p.Mail.Site.write
    Then p is void`;
  run(ir, body, 'INVALID_REFERENCE');
  run(ir, body.replace('Mail.Receipt', 'Mail.Receipt = {"place":{"label":"A"}}'));
});

test('необязательное поле с конечным типом string | null можно передать целиком', async t => {
  const root = await fixture(t, `
    model Receipt { title?: string | null; }
    ${direct.replace('place.label', 'title').replace('name: string', 'name: string | null')}`);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);
  const body = (value: unknown) => `When I call Mail.send() as p
    And I call Mail.read() as r at p.Mail.Site.read
    Then r is Mail.Receipt${value}
    When I call Mail.write(name=$r.title) as w at p.Mail.Site.write
    Then p is void`;
  run(ir, body(' = {"title":"A"}'));
  run(ir, body(' = {"title":null}'));
  run(ir, body(' = {}'), 'INVALID_REFERENCE');
  run(ir, body(''), 'INVALID_REFERENCE');
  ir.operations.find(op => op.id === 'Mail.write').parameters[0].type = 'string';
  assert.deepEqual(analyzeSpec(ir).diagnostics.map(d => d.code), ['flow.type']);
});

test('общие поддеревья и цикл объединений не размножают обход и не скрывают ошибку', () => {
  const types = [{ id: 'Receipt', kind: 'Model', properties: [{ name: 'place', type: 'U0' }] },
    { id: 'Desk', kind: 'Model', properties: [{ name: 'label', type: 'string' }] }];
  for (let i = 0; i < 1000; i++) {
    const child = 'U' + (i + 1);
    types.push({ id: 'U' + i, kind: 'Union', variants: [child, child] });
  }
  const last = { id: 'U1000', kind: 'Union', variants: ['U0', 'Desk'] };
  types.push(last);
  const ir = { types, operations: [
    { id: 'read', parameters: [], returns: ['Receipt'] },
    { id: 'write', parameters: [{ name: 'name', type: 'string' }], returns: ['void'] },
    { id: 'send', parameters: [], returns: ['void'] },
  ], rules: [
    { id: 'r', owner: 'send', kind: 'call', args: ['R', 'read'] },
    { id: 'w', owner: 'send', kind: 'call', args: ['W', 'write'] },
    { id: 'f', owner: 'send', kind: 'flow', args: ['R', 'Receipt', 'W', 'write::parameters.name', { field: 'place.label' }] },
  ] };
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);
  last.variants.push('null');
  assert.deepEqual(analyzeSpec(ir).diagnostics.map(d => d.code), ['flow.field']);
  last.variants = ['U0'];
  assert.deepEqual(analyzeSpec(ir).diagnostics.map(d => d.code), ['flow.field']);
});
