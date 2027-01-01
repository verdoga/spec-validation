import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyzeSpec, compileSpec, parseFeature, runValidation, simulate } from '../src/index.mjs';
import { createSimulator } from '../src/trace.mjs';
import type { Trace } from '../src/scenario-model.mjs';

async function fixture(t: TestContext, source: string) {
  const root = await mkdtemp(join(tmpdir(), 'spec-trace-check-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.tsp'), 'import "@spec-validation/contracts"; using Spec; namespace App;\n' + source);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);
  function run(body: string, code?: string, line?: number) {
    const input = parseFeature('Feature: Trace\nScenario: Check\n' + body);
    assert.deepEqual(input.diagnostics, []);
    const observations: Trace[] = [];
    const item = input.scenarios[0];
    const result = simulate(ir, item, undefined, observations);
    assert.deepEqual(result.diagnostics.map(d => [d.code, d.source?.line]), code ? [[code, line]] : []);
    assert.equal(result.scenario.status, code === 'CONDITION_UNKNOWN' ? 'unknown' :
      code ? 'invalid' : body.includes(' violation ') ? 'negative' : 'passed');
    if (code) assert.deepEqual(observations, []);
    return { ...result, observations, item };
  }
  return { ir, root, run };
}

test('трасса сообщает предел строкового оператора и отличает его от ложного условия', async t => {
  const { run } = await fixture(t, `
    @ensures(#{eq: #[#{count: #{codePoints: #{path: "arg.text"}}}, 1]})
    op inspect(text: string): void;`);
  const call = (text: string, end = 'out is void') =>
    'When I call App.inspect(text=' + JSON.stringify(text) + ') as out\nThen ' + end;
  run(call('A'));
  run(call('AA', 'violation POSTCONDITION_FAILED'));
  const long = 'x'.repeat(16_385);
  const result = run(call(long), 'CONDITION_UNKNOWN', 3);
  assert.deepEqual(result.diagnostics.map(({ reason, limit }) => ({ reason, limit })),
    [{ reason: 'string-items', limit: 16_384 }]);
  assert.equal(result.scenario.rejection, undefined);
});

test('одноразовый ресурс сравнивается по типу и данным, неизвестное значение — по источнику', async t => {
  const { run } = await fixture(t, `
    scalar Token;
    model Ticket { token:Token; code:uint64; note?:string; }
    model Copy extends Ticket {}
    op issue():Ticket;
    @consumes(Ticket) op use(t:Ticket):void;
    @consumes(Copy) op copy(t:Copy):void;`);
  const left = '{"code":{"$integer":"9007199254740992"},"token":{"$opaque":"a"}}';
  const right = '{"token":{"$opaque":"a"},"code":{"$integer":"9007199254740992"}}';
  const pair = (a: string, b: string) => 'When I call App.use(t=' + a + ') as x\nThen x is void\n' +
    'When I call App.use(t=' + b + ') as y\nThen y is void';
  run(pair(left, right), 'RESOURCE_REUSED', 5);
  run(pair(left, right).replace('y is void', 'violation RESOURCE_REUSED'));
  run(pair(left, right.replace('992', '993')));
  run(pair(left, right.replace('"a"', '"b"')));
  run(pair(left, right).replace('App.use', 'App.copy'));
  const start = 'When I call App.issue() as a\nThen a is App.Ticket\nWhen I call App.issue() as b\nThen b is App.Ticket\n';
  run(start + pair('$a', '$b'));
  run(start + pair('$a', '$a'), 'RESOURCE_REUSED', 9);
  run(pair(left, right.replace('{', '{"note":"' + 'x'.repeat(65537) + '",')), 'CONDITION_UNKNOWN', 5);
});

test('привязка дочернего вызова обязательна до проверки входного инварианта', async t => {
  const { ir, run } = await fixture(t, `
    enum S { read, other }
    @call(S.read, read, {when:{path:"arg.go"}}) op run(go:boolean):void;
    op read(@invariant(#{gt: #[#{path:"self"}, 0]}) n:int32):void;
    op other(@invariant(#{gt: #[#{path:"self"}, 0]}) n:int32):void;`);
  const prefix = 'When I call App.run(go=false) as p\nThen p is void\n';
  const child = 'When I call App.read(n=0) as c at p.App.S.read\n';
  for (const call of [child.replace('S.read', 'S.other'), child.replace('App.read', 'App.other')]) {
    for (const end of ['Then c is void', 'Then violation INVARIANT_FAILED']) {
      run(prefix + call + end, 'UNBOUND_CALL', 5);
    }
  }
  const rejected = run(prefix + child.replace('n=0', 'n=1') + 'Then violation CALL_FORBIDDEN');
  const id = ir.rules.find(r => r.kind === 'call')!.id;
  assert.deepEqual(rejected.scenario.hits.branches, [id + ' = false']);
  assert.deepEqual(rejected.scenario.hits.conditions, [id]);
  run(prefix.replace('false', 'true') + child.replace('n=0', 'n=1'));
});

test('отказ по инварианту параметра сохраняет снимки, проверяет измерения и не завершает вызов', async t => {
  const { ir, run } = await fixture(t, `
    model X { @invariant(#{gt: #[#{path:"self"}, 0]}) n:int32; }
    @snapshot(X) @timeout(#{path:"arg.t"})
    op take(@invariant(#{gt: #[#{path:"self"}, 0]}) n:int32, t:int32):void;`);
  const body = `Given snapshot before a = {"n":1}
    When I call App.take(n=0,t=2) as a
    Then snapshot after a = {"n":1}
    Then timing a = {"duration":2}
    And violation INVARIANT_FAILED`;
  const { scenario, observations, graph } = run(body);
  const id = ir.rules.find(r => r.owner === 'App.take::parameters.n')!.id;
  assert.equal(scenario.rejection?.rule, id);
  assert.equal(scenario.rejection?.source?.line, 4);
  assert.deepEqual(scenario.hits.conditions, [id]);
  assert.equal(observations[0].old.data.n, 1);
  assert.equal(observations[0].new, undefined);
  for (const kind of ['beforeData', 'afterData', 'observation']) assert.ok(graph.someEdge((_, e) => e.kind === kind));
  run(body.replace(/.*timing.*\n/, ''));
  run(body.replace('duration":2', 'duration":3'), 'TIMEOUT_EXCEEDED', 4);
  run(body.replace('duration', 'retries'), 'UNRELATED_TIMING', 6);
  run(body.replace('t=2', 't=0'), 'INVALID_TIMING_LIMIT', 4);
  run(body.replace(/.*after.*\n/, ''), 'CONDITION_UNKNOWN', 4);
  run(body.replace('after a = {"n":1}', 'after a = {"n":false}'), 'TYPE_MISMATCH', 5);
  run(body.replace('after a = {"n":1}', 'after a = {"n":0}'), 'INVARIANT_FAILED', 5);
  run(body.replace('n=0', 'n=1'), 'VIOLATION_MISSING', 7);
  const positive = body.split('\n').slice(0, -1).join('\n');
  run(positive.replace('n=0', 'n=1'));
  const bad = run(positive, 'INVARIANT_FAILED', 4);
  assert.equal(bad.diagnostics[0].rule, id);
  const simulator = createSimulator(ir);
  assert.equal(simulator.probe(bad.item).observations[0].new, undefined);
  assert.deepEqual(simulator.probe(run(positive.replace('n=0', 'n=false'), 'TYPE_MISMATCH', 4).item).observations, []);
});

test('смешанные формы forEach сохраняют исходный индекс после отбора on', async t => {
  for (const [a, b] of [['"arg.ids"', '{path:"arg.ids"}'], ['{path:"arg.ids"}', '"arg.ids"']]) {
    const { run } = await fixture(t, `
      enum S { read, save }
      op read(i:int32):string | false;
      op save(i:int32):void;
      @call(S.read, read, {forEach:${a}, parameter:read::parameters.i})
      @call(S.save, save, {forEach:${b}, parameter:save::parameters.i, after:S.read, on:string})
      @inputFlow(run::parameters.ids,S.save,save::parameters.i)
      op run(ids:int32[]):void;`);
    const body = `When I call App.run(ids=[7,7]) as p
      When I call App.read(i=7) as a at p.App.S.read
      Then a is false
      When I call App.read(i=7) as b at p.App.S.read
      Then b is string = "A"
      When I call App.save(i=$p::arg.ids.1) as x at p.App.S.save
      Then p is void`;
    assert.equal(run(body).scenario.hits.flows.length, 1);
    run(body.replace('ids.1', 'ids.0'), 'FLOW_ORIGIN', 8);
    run(body.replace(/.*App.save.*\n/, ''), 'CALL_COUNT', 3);
  }
});

test('отказ по активному waitsFor не покрывает ложную ветвь префикса в strong', async t => {
  const { ir, root } = await fixture(t, `
    @formalizationException("Внешний запуск") op start():void;
    @waitsFor(start, #{path:"arg.active"}) op check(active:boolean):void;`);
  const file = join(root, 'check.feature');
  const feature = `Feature: Check
  Scenario: Allowed
    When I call App.start() as s
    Then s is void
    When I call App.check(active=true) as c
    Then c is void
  Scenario: Reject
    When I call App.check(active=false) as a
    Then a is void
    When I call App.check(active=true) as b
    Then violation WAIT_REQUIRED
  Scenario: Reject again
    When I call App.check(active=true) as b
    Then violation WAIT_REQUIRED`;
  await writeFile(file, feature);
  const report = await runValidation({ root });
  const id = ir.rules.find(r => r.kind === 'waitsFor')!.id;
  assert.equal(report.ok, false);
  assert.deepEqual(report.diagnostics.map(d => d.code), ['COVERAGE_LOW']);
  assert.deepEqual(report.coverage.branches.missing, [id + ' = false']);
  assert.deepEqual(report.scenarios[1].hits.conditions, [id]);
  assert.deepEqual(report.scenarios[1].hits.branches, []);
  await writeFile(file, feature + '\n  Scenario: Inactive\n    When I call App.check(active=false) as a\n    Then a is void');
  const complete = await runValidation({ root });
  assert.equal(complete.ok, true, JSON.stringify(complete.diagnostics));
  assert.deepEqual(complete.coverage.branches.evidence[id + ' = false'], ['check.feature:15']);
});
