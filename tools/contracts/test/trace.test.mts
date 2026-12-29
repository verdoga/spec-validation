import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { compileSpec } from '../src/compiler.mjs';
import { parseFeature } from '../src/gherkin.mjs';
import { simulate } from '../src/trace.mjs';
import type { Spec } from '../src/model.mjs';
import type { ExpectedResult, Trace } from '../src/scenario-model.mjs';

async function fixture(t: TestContext, source: string) {
  const root = await mkdtemp(join(tmpdir(), 'spec-trace-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  await writeFile(join(root, 'main.tsp'), 'import "@spec-validation/contracts"; using Spec; namespace App;\n' + source);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  return (steps: string, expected?: string) => {
    const { diagnostics, scenarios } = parseFeature('Feature: X\n Scenario: Y\n' + steps);
    assert.deepEqual(diagnostics, []);
    const result = simulate(ir, scenarios[0]);
    assert.deepEqual(result.diagnostics.map(d => d.code), expected ? [expected] : [], steps);
    assert.equal(result.scenario.status, expected === 'CONDITION_UNKNOWN' ? 'unknown' :
      expected ? 'invalid' : steps.includes('Then violation') ? 'negative' : 'passed');
    if (expected) assert.ok(Object.values(result.scenario.hits).every(h => !h.length));
    return result;
  };
}

function directCall(expected: ExpectedResult) {
  const source = { file: 'main.tsp', line: 1, column: 1 };
  const ir: Spec = {
    operations: ['root', 'leaf'].map(id => ({ id, parameters: [], returns: ['int32'] })),
    rules: [{ id: 'read', kind: 'call', owner: 'root', args: ['S.read', 'leaf'], source }],
    types: [], operationAliases: {}, formalizationExceptions: [], diagnostics: [],
  };
  const observations: Trace[] = [];
  const result = simulate(ir, { id: 'sample', steps: [
    { action: 'call', op: 'root', alias: 'x', parameters: [], expected },
    { action: 'call', op: 'leaf', alias: 'y', parent: 'x', site: 'S.read', parameters: [],
      expected: { type: 'int32', value: 2 } },
  ] }, undefined, observations);
  return { ...result, observations };
}

test('API выводит единственный исход при ссылке на ответ дочернего шага без типа', () => {
  const { diagnostics, scenario, graph, observations } = directCall({ ref: 'y' });
  assert.deepEqual(diagnostics, []);
  assert.equal(scenario.status, 'passed');
  assert.equal(observations[0].type, 'int32');
  assert.equal(observations[0].result, 2);
  assert.ok(graph.someEdge((_, edge, from, to) =>
    edge.kind === 'dataFlow' && edge.parameter === 'result' && from === 'sample/y' && to === 'sample/x'));
  assert.deepEqual(directCall({ ref: 'absent' }).diagnostics.map(d => d.code), ['FLOW_ORIGIN']);
});

test('API проверяет значение без явного типа по единственному исходу операции', () => {
  const { diagnostics, scenario, observations } = directCall({ value: 2 });
  assert.deepEqual(diagnostics, []);
  assert.equal(scenario.status, 'passed');
  assert.deepEqual(scenario.hits.outcomes, ['root -> int32', 'leaf -> int32']);
  assert.equal(observations[0].result, 2);
  assert.deepEqual(directCall({ value: '2' }).diagnostics.map(d => d.code), ['RESULT_VALUE']);
});

test('наблюдаемые исходы и недопустимые состояния, отрицательный пример не прячет ошибки', async t => {
  const run = await fixture(t, `
  model Ticket { id: string; }
  @protocol(Phase.Idle)
  enum Phase {Idle, Open}
  @transition(Phase.Idle, Phase.Open, Ticket)
  @requires(#{gt: #[#{path:"arg.n"}, 0]})
  @ensures(#{eq: #[#{path:"result.id"}, "ok"]})
  op issue(n: int32): Ticket;
  @transition(Phase.Open,Phase.Idle,void)
  op close(): void;
  `);
  const issue = 'When I call App.issue(n=3) as x\nThen x is App.Ticket = {"id":"ok"}';
  const again = '\nWhen I call App.issue(n=0) as wrong\nThen violation PRECONDITION_FAILED';
  const good = run('Given state App.Phase.Idle\n' + issue + '\nThen state App.Phase.Open');
  assert.equal(good.scenario.hits.transitions.length, 1);
  assert.equal(good.graph.getNodeAttribute('App.Phase.Open', 'kind'), 'state');
  run('Given state App.Phase.Open\n' + issue, 'STATE_MISMATCH');
  run('When I call App.close() as c\nThen c is void', 'TRANSITION_FORBIDDEN');
  run('When I call App.close() as c\nThen violation TRANSITION_FORBIDDEN');
  run(issue + '\nThen state App.Phase.Idle', 'STATE_MISMATCH');
  run(issue.replace('ok', 'WRONG') + again, 'POSTCONDITION_FAILED');
  run(issue.split(' = ')[0] + again, 'CONDITION_UNKNOWN');
  run(issue.replace('Ticket', 'Other'), 'INVALID_OUTCOME');
  run(issue.replace('"ok"', '3'), 'RESULT_VALUE');
  run(issue.replace('n=3',''), 'MISSING_ARGUMENT');
  run(issue.replace('n=3','q=3'), 'UNKNOWN_PARAMETER');
  run(issue.replace('App.issue','Other.issue'), 'UNKNOWN_OPERATION');
  run(issue + again);
  run(again.replace('n=0', 'n="0"'), 'TYPE_MISMATCH');
  run(again.replace('PRECONDITION_FAILED', 'OTHER'), 'PRECONDITION_FAILED');
  run(again.replace('n=0','n=2'), 'CONDITION_UNKNOWN');
});

test('выбор ветви и требование обоснованного результата', async t => {
  const run = await fixture(t, `
    @protocol(P.Off) enum P {Off, On}
    @transition(P.Off, P.On, true, {when:{gt:[{path:"arg.n"},0]}})
    @transition(P.Off, P.Off, false)
    op toggle(n:int32): true|false;
    op data(): string;
  `);
  const base = 'When I call App.toggle(n=1) as t\nThen t is true\nThen state App.P.On';
  run(base);
  run(base.replace('true','false').replace('P.On','P.Off'));
  run(base.replace('1','0'), 'TRANSITION_FORBIDDEN');
  run(base.replace('Then t is true\n',''), 'RESULT_REQUIRED');
  run('When I call App.data() as d\nThen state App.P.Off', 'UNRELATED_STATE');
  run('When I call App.data() as d\nThen violation PRECONDITION_FAILED', 'VIOLATION_MISSING');
  run('When I call App.data() as d\n' + base, 'UNCHECKED_CALL');
});

test('реальные метаданные TypeSpec, наследование, ограничения и JSON', async t => {
  const run = await fixture(t, `
    @minValue(1) @maxValue(5) scalar Count extends int32;
    model Id { @pattern("^[A-Z]+$") key: string; }
    model Batch extends Id { labels: Record<string>; pair: [Count,boolean]; day: plainDate; }
    interface Writer { save(input: Batch): void; }
    interface All extends Writer {}
  `);
  const source = `Given a App.Batch {"key":"A","labels":{"k":"v"},"pair":[3,true],"day":"2024-02-29"} as batch
  When I call App.All.save(input=$batch) as x
  Then x is void`;
  assert.deepEqual(run(source).scenario.hits.operations, ['App.Writer.save']);
  for (const [from,to] of [['2024','2025'], ['"A"','"a"'], ['"v"','1'], ['3,true','3'], ['3,true','6,true'],
    ['"key":"A",',''], ['"key":"A"','"key":"A","extra":3']]) {
    run(source.replace(from,to), 'TYPE_MISMATCH');
  }
  run(source.replace('App.Batch','App.Other'), 'UNKNOWN_TYPE');
  run(source.replace('$batch','$batch.unknown'), 'INVALID_REFERENCE');
  run(source.replace('$batch','$batch.key'), 'TYPE_MISMATCH');
});

test('контекст шагов, поток между вызовами и управление порядком', async t => {
  const run = await fixture(t, `
    enum Steps { open, save }
    model Data { id:string; }
    op open(): Data;
    op save(id:string): void;
    @call(Steps.open, open)
    @call(Steps.save, save, {after: Steps.open, on: Data, count:1})
    @flow(Steps.open, Data, Steps.save, save::parameters.id, {field:"id"})
    @ensures(#{eq: #[#{path:"steps.App.Steps.open.result.id"},"a"]})
    op run(): void;
  `);
  const base = `When I call App.run() as p
  When I call App.open() as a at p.App.Steps.open
  Then a is App.Data = {"id":"a"}
  When I call App.save(id=$a.id) as b at p.App.Steps.save
  Then p is void`;
  const result = run(base);
  assert.equal(result.scenario.hits.calls.length, 2);
  assert.equal(result.scenario.hits.flows.length, 1);
  assert.ok(result.graph.someEdge((e,a) => a.kind === 'dataFlow' && a.field === 'id'));
  run(base.replace('$a.id','"a"'), 'FLOW_ORIGIN');
  run(base.replace('p.App.Steps.open','p.App.Steps.save'), 'UNBOUND_CALL');
  run(base.replace(/  When I call App.save.*\n/,''), 'CALL_COUNT');
  const reordered = base.split('\n');
  reordered.splice(1,0,reordered.splice(3,1)[0].replace('$a.id','"a"'));
  run(reordered.join('\n'), 'CALL_ORDER');
});

test('неизвестные данные, проверка полного времени и будущего состояния', async t => {
  const run = await fixture(t, `
    @protocol(P.Ready) enum P {Ready, Issued, Done}
    @transition(P.Ready,P.Issued,void)
    @requires(#{next: #{inState:"App.P.Issued"}})
    @ensures(#{eventually: #{inState:"App.P.Done"}})
    @ensures(#{within: #["App.issue","App.consume",20]})
    op issue():void;
    @transition(P.Issued,P.Done,void)
    op consume():void;
  `);
  const base = `Given time 3
  When I call App.issue() as a
  Then a is void
  Given time 23
  When I call App.consume() as b
  Then b is void`;
  run(base);
  run(base.replace('23','24'), 'POSTCONDITION_FAILED');
  run(base.replace('23','2'), 'TIME_REVERSED');
  run(base.replace('Given time 3',''), 'CONDITION_UNKNOWN');
  run(base.replace('Given time 23',''), 'CONDITION_UNKNOWN');
});

test('одноразовое потребление, последовательность действий и фактический отказ', async t => {
  const run = await fixture(t, `
    scalar Token extends string;
    op lock(): Token;
    @waitsFor(lock)
    @consumes(Token)
    op use(t: Token): void;
  `);
  const scenario = 'When I call App.lock() as t\nThen t is App.Token = "a"\n' +
    'When I call App.use(t=$t) as x\nThen x is void';
  run(scenario);
  run(scenario + '\nWhen I call App.use(t="a") as y\nThen violation RESOURCE_REUSED');
  run(scenario + '\nWhen I call App.use(t=$t) as y\nThen y is void', 'RESOURCE_REUSED');
  run('When I call App.use(t="a") as x\nThen x is void', 'WAIT_REQUIRED');
});
test('один экземпляр протокола, подтверждение и отказ при подмене ключа', async t => {
  const run = await fixture(t,`
    scalar Id extends string;
    @protocol(P.Closed, Id) enum P {Closed, Open}
    @transition(P.Closed,P.Open,void)
    op open(id:Id):void;
    @transition(P.Open,P.Closed,void)
    op close(id:Id):void;
  `);
  const correct = 'When I call App.open(id="a") as o\nThen o is void\n' +
    'When I call App.close(id="a") as c\nThen c is void';
  run(correct);
  run(correct.replace('close(id="a")','close(id="b")'), 'SCOPE_MISMATCH');
});

test('преобразование связывает две ссылки на результаты, а не случайные совпадения', async t => {
  const run = await fixture(t,`
    enum Steps { fetch, map, save }
    op fetch(): string;
    op parse(text:string): int32;
    op save(n:int32): void;
    @call(Steps.fetch, fetch)
    @call(Steps.map, parse)
    @call(Steps.save, save)
    @derive(Steps.fetch,string,Steps.save,save::parameters.n,parse)
    op run():void;
  `);
  const correct = `When I call App.run() as p
    When I call App.fetch() as x at p.App.Steps.fetch
    When I call App.parse(text=$x) as n at p.App.Steps.map
    When I call App.save(n=$n) as s at p.App.Steps.save
    Then p is void`;
  run(correct);
  run(correct.replace('text=$x','text="2"'), 'FLOW_ORIGIN');
  run(correct.replace('n=$n','n=2'), 'FLOW_ORIGIN');
});
