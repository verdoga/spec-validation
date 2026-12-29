import type { EvaluatedScenario, Spec } from '../src/index.mjs';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { analyzeImpact, analyzeSpec, compileSpec, exploreBehavior, parseFeature,
  runScenarios, runValidation, simulate } from '../src/index.mjs';
import { traceCalls } from '../src/trace.mjs';

const root = fileURLToPath(new URL('../examples/counters/', import.meta.url));
const entries = ['main.tsp'], features = ['meters.feature'];
const parse = (body: string) => parseFeature('Feature: Meter\n  Scenario: Test\n' + body);

async function model(t: TestContext, source: string, valid = true) {
  const root = await mkdtemp(join(tmpdir(), 'spec-state-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, entries[0]), 'import "@spec-validation/contracts"; using Spec; namespace App;\n' + source);
  const ir = await compileSpec({ root, entries });
  assert.deepEqual(ir.diagnostics, []);
  if (valid) assert.deepEqual(analyzeSpec(ir).diagnostics.filter(d => d.severity === 'error'), []);
  return ir;
}

function replay(ir: Spec, steps: string, code?: string, status?: EvaluatedScenario["status"]) {
  const parsed = parse(steps);
  assert.deepEqual(parsed.diagnostics, []);
  const item = parsed.scenarios[0], saved = structuredClone(item);
  const { diagnostics, scenario } = simulate(ir, item);
  assert.deepEqual(item, saved);
  assert.deepEqual(diagnostics.map(d => d.code), code ? [code] : [], steps + JSON.stringify(diagnostics));
  assert.equal(scenario.status, status ?? (code === 'CONDITION_UNKNOWN' ? 'unknown' : code ? 'invalid' : 'passed'));
  if (code) assert.ok(Object.values(scenario.hits).every(x => !x.length));
  return scenario;
}

test('две независимые записи, отказ, сведения в графах и сильная проверка от TypeSpec до Gherkin', async () => {
  const ir = await compileSpec({ root, entries });
  const result = await runScenarios(ir, { root, features });
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result.scenarios.map(s => s.status), ['passed', 'negative']);
  const [good, rejected] = result.scenarios;
  assert.equal(rejected.rejection.alias, 'bad');
  const calls = traceCalls(ir, good);
  assert.deepEqual(calls.map(c => c.old.Meter.Phase), ['Idle', 'Idle', 'Active', 'Active', 'Active']);
  assert.deepEqual(calls.map(c => c.new.Meter.Phase), ['Active', 'Active', 'Active', 'Done', 'Done']);
  assert.deepEqual(calls.map(c => c.old.data.total), [0, 0, 3, 3, 8]);
  const edges = result.graph.export().edges;
  assert.deepEqual(edges.filter(e => e.attributes.kind === 'afterState').map(e => e.attributes.instance), [0,1,0,0,1]);
  assert.ok(edges.some(e => e.attributes.kind === 'continues' && e.source.endsWith('/b:new') && e.target.endsWith('/last:old')));
  const impact = analyzeImpact(ir, { targets: ['Meter.Reading.total'], scenarios: result.scenarios });
  assert.deepEqual(impact.results[0].operations.sort(), ['Meter.finish', 'Meter.start']);
  assert.deepEqual(impact.results[0].scenarios.sort(), [good.id, rejected.id].sort());
  assert.equal(exploreBehavior(ir).reachability.reason, 'condition-unknown');
  assert.equal(exploreBehavior(ir, result).reachability.confirmed, 3);
  const full = await runValidation({ root, entries, features, stage: 'strong', requireFormalization: true });
  assert.deepEqual(full.diagnostics, []);
  assert.ok(full.ok);
  assert.equal(full.formalization.models.covered, 2);
  assert.equal(full.formalization.properties.covered, 3);
  assert.equal(full.sensitivity.detected, 3);
  assert.equal(full.mutations.detected, full.mutations.total);
  assert.equal(full.coverage.conditions.percent, 100);
  assert.equal(full.coverage.branches.percent, 100);
  assert.equal(full.minimize.verified, true);
});

const keyed = `
  scalar Id extends string;
  @protocol(P.Off, Id, {instances:true}) enum P {Off, On}
  @transition(P.Off, P.On, void)
  @requires(#{inState:"App.P.Off"})
  @ensures(#{entered:"App.P.On"})
  op start(id:Id):void;
  @transition(P.On, P.Off, void)
  @ensures(#{exited:"App.P.On"})
  op stop(id:Id):void;
  op identify():Id;
`;

test('условия и явные сверки используют один ключ, чужой экземпляр не засчитывает проверку', async t => {
  const ir = await model(t, keyed);
  const start = `Given a App.Id "a" as id
    Given state App.P.Off for $id
    When I call App.start(id=$id) as a
    Then state App.P.On for "a"`;
  const both = start + `
    When I call App.start(id="b") as b
    Then state App.P.On for "b"
    When I call App.stop(id="a") as c
    Then state App.P.Off for $id
    And state App.P.On for "b"`;
  replay(ir, both);
  replay(ir, start.replace(' for "a"', ''), 'STATE_SCOPE');
  replay(ir, start.replace('On for "a"', 'Off for "b"'), 'UNCHECKED_CALL');
  replay(ir, start.replace('On for "a"', 'On for "b"'), 'STATE_MISMATCH');
  replay(ir, start.replace('On for "a"', 'On for 1'), 'TYPE_MISMATCH');
  replay(ir, start + '\nWhen I call App.stop(id="b") as z\nThen z is void', 'TRANSITION_FORBIDDEN');
  replay(ir, start + '\nWhen I call App.stop(id="b") as z\nThen violation TRANSITION_FORBIDDEN', null, 'negative');
  const missing = 'When I call App.identify() as id\nThen id is App.Id\nWhen I call App.start(id=$id) as x\n';
  replay(ir, missing + 'Then x is void', 'CONDITION_UNKNOWN');
  replay(ir, missing + 'Then violation PRECONDITION_FAILED', 'CONDITION_UNKNOWN');
  replay(ir, missing + 'Then state App.P.On for $id', 'CONDITION_UNKNOWN');
  assert.equal(exploreBehavior(ir).reachability.confirmed, 2);
});

test('продолжение готовой трассы в поиске возвращается к ранее выбранному ключу', async t => {
  const ir = await model(t, `
    scalar Id extends string;
    @protocol(P.Off, Id, {instances:true,terminal:[P.Done,P.Final]}) enum P {Off, On, Done, Final}
    @snapshot(Data, Id) @transition(P.Off,P.On,void) op start(id:Id):void;
    model Data { n:int32; }
    @transition(P.Off,P.Done,void) @requires(#{eq: #[#{path:"arg.id"}, "b"]}) op skip(id:Id):void;
    @transition(P.On,P.Done,void) @requires(#{eq: #[#{path:"arg.id"}, "a"]}) op finish(id:Id):void;
    @transition(P.On,P.Final,void) @requires(#{eq: #[#{path:"arg.id"}, "a"]}) op confirm(id:Id):void;
  `);
  const scenario = replay(ir, `Given snapshot before x = {"n":0}
    When I call App.start(id="a") as x
    Then snapshot after x = {"n":3}
    When I call App.skip(id="b") as b
    Then state App.P.Done for "b"`);
  const { reachability } = exploreBehavior(ir, { scenarios: [scenario] });
  const path = reachability.protocols['App.P'].paths['App.P.Final'];
  assert.equal(path.steps.at(-1).operation, 'App.confirm');
  assert.equal(path.steps.at(-1).arguments.id, 'a');
});

test('проверяем типы, инварианты, непрерывность и атомарность до зачёта результата', async () => {
  const ir = await compileSpec({ root, entries });
  const base = `Given snapshot before x = {"total":0,"unit":"m"}
    When I call Meter.start(id="a",amount=3) as x
    Then snapshot after x = {"total":3,"unit":"m"}`;
  const failed = `\nGiven snapshot before y = {"unit":"m","total":3}
    When I call Meter.finish(id="a") as y
    Then y is Meter.Refused = {"reason":"busy"}
    And snapshot after y = {"total":3,"unit":"m"}`;
  replay(ir, base + failed);
  replay(ir, base + failed.replace('total":3}', 'total":4}'), 'SNAPSHOT_MISMATCH');
  replay(ir, base + failed.replace('total":3,', 'total":4,'), 'ATOMIC_CHANGED');
  replay(ir, base + failed.replace('id="a"', 'id="b"'), 'TRANSITION_FORBIDDEN');
  replay(ir, base.replace('"total":3', '"total":2'), 'POSTCONDITION_FAILED');
  replay(ir, base.replace('"total":3', '"total":0'), 'POSTCONDITION_FAILED');
  replay(ir, base.replace('"total":3', '"total":1001'), 'INVARIANT_FAILED');
  replay(ir, base.replace('"total":3', '"total":"3"'), 'TYPE_MISMATCH');
  replay(ir, base.replace('"total":0', '"other":0'), 'TYPE_MISMATCH');
  replay(ir, base.replace('total":0', 'total":1'), 'PRECONDITION_FAILED');
  replay(ir, base.replace('total":0', 'total":1') + '\nAnd violation PRECONDITION_FAILED', null, 'negative');
  replay(ir, base.replace('total":0', 'total":1').replace('"total":3', '"total":1001') +
    '\nAnd violation INVARIANT_FAILED', 'INVARIANT_FAILED');
  replay(ir, base.split('\n').slice(1).join('\n'), 'CONDITION_UNKNOWN');
  replay(ir, base.split('Then')[0] + 'Then x is void', 'CONDITION_UNKNOWN');
  replay(ir, base.split('Then')[0] + 'Then violation PRECONDITION_FAILED', 'CONDITION_UNKNOWN');
});

test('подтипы вложенных моделей и отсутствие наблюдения не дают мнимой неизменности', async t => {
  const ir = await model(t, `
    model Base { n:int32; }
    model A extends Base {}
    model B extends Base {}
    model Data { row:Base; }
    @snapshot(Data) @ensures(#{unchanged:"data.row"}) op read():void;
    op noop():void;
  `);
  const before = '{"row":{"$type":"App.A","n":1}}';
  const base = 'Given snapshot before x = ' + before +
    '\nWhen I call App.read() as x\nThen snapshot after x = ' + before;
  replay(ir, base);
  replay(ir, base.replace('App.A', 'App.B'), 'POSTCONDITION_FAILED');
  replay(ir, base + '\n' + base.replaceAll('App.A', 'App.B').replaceAll(' x', ' y'), 'SNAPSHOT_MISMATCH');
  replay(ir, base.replace('App.read', 'App.noop'), 'UNRELATED_SNAPSHOT');
  replay(ir, 'Given a App.Data ' + before + ' as start\n' + base.replace(before, '$start.row'), 'TYPE_MISMATCH');
});

test('ошибки ссылок, порядка и повторов видны уже в Gherkin', () => {
  const head = 'Given snapshot before x = {}\n';
  const call = 'When I call op() as x\nThen snapshot after x = {}';
  for (const [body, code] of [
    [head + head + call, 'DUPLICATE_SNAPSHOT'],
    [head + call + '\nThen snapshot after x = {}', 'DUPLICATE_SNAPSHOT'],
    [head.replace(' x', ' y') + call, 'UNKNOWN_CALL'],
    [head.replace('{}', '$absent') + call, 'UNKNOWN_ALIAS'],
    ['Given state A.P.Open for $absent\n' + call, 'UNKNOWN_ALIAS'],
    [call + '\n' + head, 'SNAPSHOT_POSITION'],
    [call.replace(' x =', ' y ='), 'UNKNOWN_CALL'],
  ]) assert.equal(parse(body).diagnostics[0]?.code, code, body);
});

test('статическая проверка путей, типов и области снимков', async t => {
  const ir = await model(t, `
    scalar Id extends string;
    @protocol(P.Open,Id,{instances:true}) enum P {Open}
    @protocol(Q.Open,Id,{instances:"yes"}) enum Q {Open}
    model Data { items:int32[]; }
    @transition(P.Open,P.Open,void) op missing():void;
    @transition(P.Open,P.Open,void) op double(a:Id,b:Id):void;
    @snapshot(Data,Id) op optional(id?:Id):void;
    @snapshot(Data,Id) @snapshot(Data,Id) op duplicate(id:Id):void;
    @snapshot(Data) op global():void;
    @snapshot(Data,Id) @ensures(#{changed:"data.missing"}) op bad(id:Id):void;
    @snapshot(Data,Id) @ensures(#{gt: #[#{path:"old.data.items.0"}, "s"]}) op wrong(id:Id):void;
    @ensures(#{unchanged:"data"}) op noDeclaration():void;
  `, false);
  const errors = analyzeSpec(ir).diagnostics.filter(d => d.severity === 'error');
  for (const [op, code] of [['Q', 'rule.option'], ['missing', 'protocol.scope'], ['double', 'protocol.scope'],
    ['optional', 'snapshot.scope'], ['duplicate', 'snapshot.duplicate'], ['global', 'snapshot.scope'],
    ['bad', 'condition.path'], ['wrong', 'condition.type'], ['noDeclaration', 'condition.path']]) {
    assert.ok(errors.some(d => d.rule.startsWith('App.' + op + '@') && d.code === code), op + JSON.stringify(errors));
  }
});

test('глубина и бюджет ограничивают снимок и при прямом вызове API', async t => {
  const ir = await model(t, 'model Data { x:unknown; } @snapshot(Data) op update():void;');
  const source = 'Given snapshot before c = {"x":1}\nWhen I call App.update() as c\nThen snapshot after c = {"x":2}';
  const { scenarios: [item] } = parse(source);
  for (const x of [Array(100_001).fill(0), 'x'.repeat(65_537)]) {
    item.steps[0].value.x = x;
    assert.equal(simulate(ir, item).scenario.status, 'unknown');
  }
  let deep = {};
  for (let i = 0; i < 10_000; i++) deep = { x: deep };
  item.steps[0].value = deep;
  assert.equal(simulate(ir, item).scenario.status, 'unknown');
  item.steps[0].value.x = item.steps[0].value;
  assert.equal(simulate(ir, item).scenario.status, 'unknown');
  const feature = source.replace('{"x":1}', '['.repeat(5000) + '0' + ']'.repeat(5000));
  assert.equal(parse(feature).diagnostics[0].code, 'GHERKIN_STEP');
});

test('снимок по ссылке сохраняет конкретную модель, её поля и инварианты', async t => {
  const ir = await model(t, `
    model Base { n:int32; }
    model Child extends Base {}
    model Twin extends Base {}
    model Extended extends Base {
      @invariant(#{gt: #[#{path:"self"}, 0]}) t:int32;
    }
    @error model E {}
    @snapshot(Base) @atomic(Base) op run():E;
    @snapshot(Base) @ensures(#{unchanged:"data"}) op inspect():void;
  `);
  const given = 'Given a App.Child {"n":1} as a\nAnd a App.Twin {"n":1} as b\n';
  const step = 'Given snapshot before p = $a\nWhen I call App.run() as p\nThen p is App.E\nAnd snapshot after p = $b';
  replay(ir, given + step.replace('$b', '$a'));
  replay(ir, given + step, 'ATOMIC_CHANGED');
  replay(ir, step.replace('$a', '{"$type":"App.Child","n":1}').replace('$b', '{"$type":"App.Twin","n":1}'),
    'ATOMIC_CHANGED');
  replay(ir, given + step.replace('run()', 'inspect()').replace('App.E', 'void'), 'POSTCONDITION_FAILED');
  const extra = 'Given a App.Extended {"n":1,"t":2} as a\n' + step.replace('$b', '$a');
  const ok = replay(ir, extra);
  const invariant = ir.rules.find(r => r.kind === 'invariant');
  assert.equal(ok.hits.conditions.filter(id => id === invariant.id).length, 3);
  replay(ir, extra.replace('after p = $a', 'after p = {"$type":"App.Extended","n":1,"t":0}'), 'INVARIANT_FAILED');
  replay(ir, given + step.replace('$b', '$a') + '\n' +
    step.replaceAll(' p', ' q').replace('$a', '$b'), 'SNAPSHOT_MISMATCH');
});
