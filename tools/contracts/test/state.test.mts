import type { EvaluatedScenario, Spec } from '../src/index.mjs';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { analyzeFeasibility, analyzeImpact, analyzeSpec, compileSpec, exploreBehavior, parseFeature,
  runScenarios, runValidation, simulate } from '../src/index.mjs';
import { traceCalls } from '../src/trace.mjs';
import { basicSampleCaps, inputs } from '../src/exploration-values.mjs';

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

const receiverModel = `
  @minLength(1) scalar Id extends string;
  @protocol(Phase.Draft, Id, {instances:true, terminal:[Phase.Done]})
  enum Phase { Draft, Ready, Done }
  model Data { version: int32; }

  @receiver(Id) @snapshot(Data, Id)
  @ensures(#{unchanged:"data"})
  op getSnapshot(): Data;

  @receiver(Id) @snapshot(Data, Id)
  @transition(Phase.Draft, Phase.Ready, void)
  @requires(#{inState:"App.Phase.Draft"})
  @ensures(#{entered:"App.Phase.Ready"})
  @ensures(#{changed:"data.version"})
  op validate(): void;

  @receiver(Id) @transition(Phase.Ready, Phase.Done, void)
  op finish(): void;

  @snapshot(Data, Id) @ensures(#{unchanged:"data"})
  op legacyRead(id:Id): void;

  model Shared { version: int32; }
  @receiver(Id) @snapshot(Shared)
  op updateShared(): void;
`;

const equalSnapshots = `Given an App.Id "receiver-A" as keyA
    Given snapshot before a = {"version":0}
    And snapshot before b = {"version":0}
    When I call App.getSnapshot() on $keyA as a
    Then a is App.Data = {"version":0}
    And snapshot after a = {"version":0}
    When I call App.getSnapshot() on "receiver-B" as b
    Then b is App.Data = {"version":0}
    And snapshot after b = {"version":0}`;

const validateA = equalSnapshots + `
    Given snapshot before checked = {"version":0}
    When I call App.validate() on $keyA as checked
    Then snapshot after checked = {"version":1}
    And state App.Phase.Ready for $keyA
    And state App.Phase.Draft for "receiver-B"`;

test('получатель разделяет равные снимки, переходы и рёбра continues', async t => {
  const ir = await model(t, receiverModel);
  assert.deepEqual(ir.operations.find(op => op.id === 'App.validate').parameters, []);
  const receiver = ir.rules.find(rule => rule.kind === 'receiver' && rule.owner === 'App.validate');
  assert.deepEqual(receiver.args, ['App.Id']);
  const analysis = analyzeSpec(ir);
  assert.equal(analysis.behavior.getNodeAttribute('App.validate', 'receiverType'), 'App.Id');
  assert.ok(ir.structural.edges('App.validate', 'App.Id').some(edge => ir.structural.getEdgeAttribute(edge, 'kind') === 'receiver'));

  const readA = `Given snapshot before again = {"version":1}
    When I call App.getSnapshot() on $keyA as again
    Then again is App.Data = {"version":1}
    And snapshot after again = {"version":1}`;
  const both = validateA + `
    Given snapshot before legacy = {"version":0}
    When I call App.legacyRead(id="receiver-B") as legacy
    Then snapshot after legacy = {"version":0}
    ` + readA;
  const accepted = replay(ir, both);
  const { graph } = simulate(ir, accepted);
  const edges = graph.export().edges;
  const continues = edges.filter(edge => edge.attributes.kind === 'continues')
    .map(({ source, target }) => [source.split('/').at(-1), target.split('/').at(-1)]);
  assert.deepEqual(continues, [['a:new','checked:old'], ['b:new','legacy:old'], ['checked:new','again:old']]);
  const trace = traceCalls(ir, accepted);
  assert.deepEqual(trace.map(call => call.receiver), ['receiver-A','receiver-B','receiver-A',undefined,'receiver-A']);
  assert.deepEqual(trace.map(call => call.old.App.Phase), ['Draft','Draft','Draft','Draft','Ready']);
  assert.deepEqual(trace.map(call => call.new.App.Phase), ['Draft','Draft','Ready','Draft','Ready']);
  assert.ok(edges.some(e => e.attributes.kind === 'receiverSource' && e.source.endsWith('/keyA') && e.target.endsWith('/again')));

  replay(ir, both.replace('on $keyA as again', 'on "receiver-B" as again'), 'SNAPSHOT_MISMATCH');
  replay(ir, both.replace('before again = {"version":1}', 'before again = {"version":0}'), 'SNAPSHOT_MISMATCH');
  replay(ir, validateA + '\nWhen I call App.finish() on "receiver-B" as end\nThen end is void', 'TRANSITION_FORBIDDEN');
  replay(ir, validateA + '\nWhen I call App.finish() on $keyA as end\nThen state App.Phase.Done for $keyA');
  const reachability = exploreBehavior(ir, { scenarios: [accepted] }).reachability;
  const path = reachability.protocols['App.Phase'].paths['App.Phase.Done'];
  assert.equal(path.steps.at(-1).operation, 'App.finish');
  assert.equal(path.steps.at(-1).receiver, 'receiver-A');
  assert.deepEqual(path.steps.at(-1).arguments, {});
});

test('локальная выполнимость и поиск подставляют ключ получателя без наблюдений', async t => {
  const ir = await model(t, `
    scalar Id extends string;
    @protocol(P.Off, Id, {instances:true, terminal:[P.Done]}) enum P {Off, On, Done}
    @receiver(Id) @transition(P.Off, P.On, void) op start(): void;
    @receiver(Id) @transition(P.On, P.Done, void) op finish(): void;
  `);
  const steps = exploreBehavior(ir).reachability.protocols['App.P'].paths['App.P.Done'].steps;
  assert.deepEqual(steps.map(step => step.operation), ['App.start', 'App.finish']);
  assert.ok(steps[0].receiver);
  assert.equal(steps[0].receiver, steps[1].receiver);
  assert.deepEqual(steps.map(step => step.arguments), [{}, {}]);

  const modelWithSnapshot = await model(t, receiverModel);
  const row = analyzeFeasibility(modelWithSnapshot).results.find(r => r.operation === 'App.validate');
  assert.equal(row.status, 'possible', JSON.stringify(row));
  assert.ok(row.witness.receiver);
  assert.deepEqual(row.witness.arg, {});
  assert.equal(row.witness.states['App.Phase'], 'App.Phase.Draft');
  assert.equal(row.witness.afterStates['App.Phase'], 'App.Phase.Ready');
});

const receiverSearch = `
  @protocol(P.Off, Id, {instances:true, terminal:[P.Discarded,P.Done]}) enum P { Off, On, Discarded, Done }
  model Data { n:int32; }
  @receiver(Id) @snapshot(Data, Id) @transition(P.Off, P.On, void) op start():void;
  @receiver(Id) @transition(P.On, P.Discarded, void) op discard():void;
  @receiver(Id) @transition(P.On, P.Done, void) op finish():void;
`;

test('поиск продолжает второй экземпляр с наблюдаемым строковым, точным и непрозрачным ключом', async t => {
  for (const [scalar, values] of [
    ['scalar Id extends string;', ['second-branch-A', 'second-branch-B']],
    ['scalar Id extends uint64;', [{ $integer: '9007199254740993' }, { $integer: '9007199254740994' }]],
    ['scalar Id;', [{ $opaque: 'fixture-opaque-A' }, { $opaque: 'fixture-opaque-B' }]],
  ] as const) {
    const ir = await model(t, scalar + receiverSearch);
    const [keyA, keyB] = values.map(value => JSON.stringify(value));
    const start = (key: string, alias: string) => `Given snapshot before ${alias} = {"n":0}
      When I call App.start() on ${key} as ${alias}
      Then snapshot after ${alias} = {"n":1}`;
    const scenario = replay(ir, start(keyA, 'first') + `
      When I call App.discard() on ${keyA} as discarded
      Then state App.P.Discarded for ${keyA}
      ` + start(keyB, 'second'));
    const path = exploreBehavior(ir, { scenarios: [scenario] }).reachability.protocols['App.P'].paths['App.P.Done'];
    assert.ok(path, scalar);
    assert.equal(path.steps.at(-1).operation, 'App.finish');
    assert.deepEqual(JSON.parse(JSON.stringify(path.steps.at(-1).receiver)), values[1]);
  }
});

test('усечение пула наблюдаемых ключей отражается на действии продолжения', async t => {
  const ir = await model(t, 'scalar Id extends string;' + receiverSearch);
  const op = ir.operations.find(op => op.id === 'App.finish');
  const observations = new Map([['App.start', Array.from({ length: basicSampleCaps.values + 1 },
    (_, i) => ({ arg: {}, result: undefined, receiver: 'fixture-' + i }))]]);
  const sampleLimits = [];
  const sample = inputs(ir, undefined, false, new Set(), observations, sampleLimits)(op);
  assert.ok(sample.receivers.includes('fixture-' + (basicSampleCaps.values - 1)));
  assert.equal(sample.receivers.length, basicSampleCaps.values);
  assert.ok(sampleLimits.some(row => row.operation === 'App.finish' && row.path === 'receiver' &&
    row.limit === 'values' && row.reason === 'scope'));
});

test('вызов требует типизированный ключ, а снимок без области остаётся общим', async t => {
  const ir = await model(t, receiverModel);
  replay(ir, equalSnapshots.replace(' on $keyA', ''), 'RECEIVER_REQUIRED');
  replay(ir, equalSnapshots.replace('on $keyA', 'on 1'), 'TYPE_MISMATCH');
  replay(ir, equalSnapshots.replace('on $keyA', 'on ""'), 'TYPE_MISMATCH');
  assert.deepEqual(parse(equalSnapshots.replace('$keyA as a', '$absent as a')).diagnostics.map(d => d.code), ['UNKNOWN_ALIAS']);
  const shared = `Given snapshot before a = {"version":0}
    When I call App.updateShared() on "A" as a
    Then snapshot after a = {"version":1}
    Given snapshot before b = {"version":1}
    When I call App.updateShared() on "B" as b
    Then snapshot after b = {"version":2}`;
  replay(ir, shared);
  replay(ir, shared.replace('before b = {"version":1}', 'before b = {"version":0}'), 'SNAPSHOT_MISMATCH');
  replay(ir, 'When I call App.legacyRead(id="A") on "B" as read\nThen read is void', 'UNRELATED_RECEIVER');
  const plain = await model(t, '@receiver(string) @ensures(#{literal:true}) op run():void;');
  const quoted = 'When I call App.run() on "A) as prefix" as real\nThen real is void';
  replay(plain, quoted);
  replay(plain, quoted.replace('"A) as prefix"', '""'), 'CONDITION_UNKNOWN');
});

test('статически проверяются дубликат получателя и несовпадающий тип ключа', async t => {
  const ir = await model(t, `
    scalar Id extends string;
    scalar Other extends string;
    @protocol(P.Open, Id, {instances:true, terminal:[P.Done]}) enum P { Open, Done }
    model Data { version:int32; }
    @receiver(Id) @receiver(Other) op duplicate():void;
    @receiver(Other) @snapshot(Data, Id) op snapshotOnly():void;
    @receiver(Other) @transition(P.Open, P.Done, void) op transitionOnly():void;
    @receiver(Other) @requires(#{inState:"App.P.Open"}) op read():void;
  `, false);
  const errors = analyzeSpec(ir).diagnostics.filter(d => d.severity === 'error');
  for (const [owner, code] of [['duplicate','receiver.duplicate'], ['snapshotOnly','snapshot.scope'],
    ['transitionOnly','protocol.scope'], ['read','protocol.scope']]) {
    assert.ok(errors.some(d => d.owner === 'App.' + owner && d.code === code), JSON.stringify(errors));
  }
});

test('история общих снимков учитывает родство вызовов, ключ и модель', async t => {
  const ir = await model(t, `
    scalar Id extends string;
    model Data { n:int32; }
    model Other { n:int32; }
    enum S { bridge, first, second }
    @snapshot(Data, Id) op write(id:Id):void;
    @snapshot(Other, Id) op other(id:Id):void;
    @call(S.first, write) op bridge():void;
    @snapshot(Data, Id)
    @call(S.bridge, bridge) @call(S.second, write) op update(id:Id):void;
  `);
  const before = (name: string, n: number) => 'Given snapshot before ' + name + ' = ' + JSON.stringify({ n });
  const after = (name: string, n: number) => 'Then snapshot after ' + name + ' = ' + JSON.stringify({ n });
  const body = [
    before('initial', -1), 'When I call App.write(id="A") as initial', after('initial', 0),
    before('parent', 0), before('first', 0),
    'When I call App.update(id="A") as parent',
    'When I call App.bridge() as bridge at parent.App.S.bridge',
    'When I call App.write(id="A") as first at bridge.App.S.first', after('first', 1),
    before('foreign', 8), 'When I call App.write(id="B") as foreign', after('foreign', 9),
    before('other', 8), 'When I call App.other(id="A") as other', after('other', 9),
    before('second', 1), 'When I call App.write(id="A") as second at parent.App.S.second', after('second', 2),
    after('parent', 3),
    before('next', 3), 'When I call App.write(id="A") as next', after('next', 4),
  ].join('\n');
  const scenario = replay(ir, body);
  assert.deepEqual(traceCalls(ir, scenario).filter(c => ['parent', 'first', 'second', 'next'].includes(c.alias))
    .map(c => [c.alias, c.old.data.n, c.new.data.n]), [
    ['parent', 0, 3], ['first', 0, 1], ['second', 1, 2], ['next', 3, 4],
  ]);
  const { graph } = simulate(ir, scenario);
  assert.deepEqual(graph.export().edges.filter(e => e.attributes.kind === 'continues')
    .map(e => [e.source.split('/').at(-1), e.target.split('/').at(-1)]), [
    ['initial:new', 'parent:old'], ['parent:old', 'first:old'],
    ['first:new', 'second:old'], ['parent:new', 'next:old'],
  ]);
  for (const [alias, n] of [['parent', 0], ['first', 0], ['second', 1], ['next', 3]] as const) {
    replay(ir, body.replace(before(alias, n), before(alias, 7)), 'SNAPSHOT_MISMATCH');
  }
  replay(ir, body.replace('id="B") as foreign', 'id="A") as foreign'), 'SNAPSHOT_POSITION');
  replay(ir, body.replace('id="A") as second', 'id="B") as second'), 'SNAPSHOT_MISMATCH');

  const delayed = body.replace(after('parent', 3) + '\n', '') + '\n' + after('parent', 3);
  replay(ir, delayed);
  const early = body.replace(after('parent', 3) + '\n', '')
    .replace('When I call App.bridge()', after('parent', 3) + '\nWhen I call App.bridge()');
  replay(ir, early, 'SNAPSHOT_MISMATCH');
  const earlyResult = simulate(ir, replay(ir, early.replace(before('first', 0), before('first', 3))
    .replace(before('next', 3), before('next', 2))));
  assert.ok(earlyResult.graph.someEdge((_, attrs, source, target) =>
    attrs.kind === 'continues' && source.endsWith('/parent:new') && target.endsWith('/first:old')));
});

test('вложенные снимки образуют участки истории любой глубины', async t => {
  const ir = await model(t, `
    model Data { n:int32; }
    enum S { child }
    @snapshot(Data) @call(S.child, walk, {when:{path:"arg.more"}})
    op walk(more:boolean):void;
  `, false);
  const depth = 2048;
  const before = Array.from({ length: depth }, (_, i) => 'Given snapshot before x' + i + ' = {"n":0}');
  const calls = Array.from({ length: depth }, (_, i) => 'When I call App.walk(more=' + (i < depth - 1) + ') as x' + i +
    (i === 0 ? '' : ' at x' + (i - 1) + '.App.S.child'));
  const after = Array.from({ length: depth }, (_, i) => 'Then snapshot after x' + i + ' = {"n":' + (depth - i) + '}');
  replay(ir, [...before, ...calls, ...after.slice().reverse()].join('\n'));
  replay(ir, [...before, ...calls.slice(0, 2), after[0], ...calls.slice(2), ...after.slice(1).reverse()].join('\n'),
    'SNAPSHOT_POSITION');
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
