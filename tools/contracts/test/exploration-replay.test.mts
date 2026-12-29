import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { compileSpec, exploreBehavior, parseFeature, simulate } from '../src/index.mjs';

async function model(t: TestContext, body: string) {
  const root = await mkdtemp(join(tmpdir(), 'exploration-replay-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.tsp'), 'import "@spec-validation/contracts"; using Spec; namespace App;\n' + body);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  return ir;
}

const protocol = '@protocol(P.Start,string,{terminal:[P.Done]}) enum P {Start,X,Y,Done}';
const order = '#{before:#["App.choose","App.later"]}';
const choose = (pair = order, params = '') => `const pair = ${pair};
@transition(P.Start,P.X,void,{},#{not:pair})
@transition(P.Start,P.Y,void,{},pair)
op choose(${params}):void;`;
const later = `@transition(P.X,P.Done,void)
@transition(P.Y,P.Done,void)
op later():void;`;

test('переход по порядку событий подтверждён только вместе с вызовом, изменившим префикс', async t => {
  const ir = await model(t, [protocol, choose(), later].join('\n'));
  for (const [options, limit] of [[{ depth: 1 }, 'depth'], [{ budget: 1 }, 'budget']] as const) {
    const { reachability: r } = exploreBehavior(ir, options);
    assert.equal(r.attempts, 1);
    assert.deepEqual(r.limits, [limit]);
    assert.deepEqual(r.protocols['App.P'].confirmed, ['App.P.Start', 'App.P.X']);
  }
  const { reachability: r } = exploreBehavior(ir, { budget: 2 });
  assert.equal(r.status, 'evaluated');
  assert.equal(r.attempts, 2);
  const p = r.protocols['App.P'];
  assert.deepEqual(p.unknown, []);
  assert.equal(p.paths['App.P.X'].steps.length, 1);
  for (const state of ['App.P.Y', 'App.P.Done']) {
    const { steps } = p.paths[state];
    assert.deepEqual(steps.map(s => s.operation), ['App.choose', 'App.later']);
    assert.deepEqual(steps.flatMap(s => s.transitions.map(t => [t.from, t.to, t.source.line])),
      [['App.P.Start', 'App.P.Y', 5], ['App.P.Y', 'App.P.Done', 8]]);
    const calls = [];
    const trial = simulate(ir, { id: state, steps: steps.map((s, i) => ({
      action: 'call', alias: 'op' + i, op: s.operation, parameters: [], expected: { type: s.outcome },
    })) }, undefined, calls);
    assert.equal(trial.scenario.status, 'passed');
    assert.deepEqual(calls.map(c => c.transitions['App.P']), steps.map(s => s.transitions[0].rule));
  }
});

test('переход допускается из нового состояния, даже если из прежнего нужно другое действие', async t => {
  for (const pair of [order, '#{next:#{eq:#[#{path:"event"},"App.later"]}}']) {
    const ir = await model(t, `${protocol}
${choose(pair)}
@transition(P.X,P.Done,void) op finish():void;
@transition(P.Y,P.Done,void) op later():void;`);
    const { reachability: r } = exploreBehavior(ir);
    assert.equal(r.status, 'evaluated');
    assert.equal(r.attempts, 3);
    assert.deepEqual(r.protocols['App.P'].paths['App.P.Y'].steps.map(s => s.operation), ['App.choose', 'App.later']);
  }
});

test('два входа с одинаковым первым переходом различаются после продолжения', async t => {
  const ir = await model(t, [protocol, choose(`#{and:#[#{path:"arg.y"},${order}]}`, 'y:boolean'), later].join('\n'));
  const { reachability: r } = exploreBehavior(ir);
  assert.equal(r.status, 'evaluated');
  assert.equal(r.protocols['App.P'].paths['App.P.Y'].steps[0].arguments.y, true);
  const stable = await model(t, [protocol, choose('#{path:"arg.y"}', 'y:boolean'), later].join('\n'));
  const { reachability: normal } = exploreBehavior(stable);
  assert.equal(normal.attempts, 4);
  assert.equal(normal.protocols['App.P'].paths['App.P.Y'].steps.length, 1);
});

test('отвергнутое продолжение не подтверждает путь, но сохраняет фактическое состояние контрпримера', async t => {
  for (const [condition, reason] of [
    ['@requires(#{inState:"App.P.X"})', 'PRECONDITION_FAILED'],
    ['@ensures(#{eq:#[#{path:"index"},0]})', 'POSTCONDITION_FAILED'],
    ['@requires(#{inState:"App.P.Y"}) @invariant(#{not:#{inState:"App.P.Done"}})', 'INVARIANT_FAILED'],
  ]) {
    const ir = await model(t, [protocol, choose(), condition, later].join('\n'));
    const { reachability: r, counterexamples: c } = exploreBehavior(ir);
    assert.deepEqual(r.protocols['App.P'].unknown, ['App.P.Y', 'App.P.Done']);
    assert.deepEqual(r.rejected, { [reason]: 1 });
    if (reason !== 'INVARIANT_FAILED') {
      assert.equal(c.total, 0);
      continue;
    }
    assert.equal(c.total, 1);
    const [proof] = c.results;
    assert.equal(proof.code, 'exploration.invariant');
    assert.equal(proof.state, 'App.P.Y');
    assert.equal(proof.steps[0].transitions[0].to, proof.state);
    assert.equal(proof.steps[1].state, proof.state);
  }
});

test('продолжение сценария сохраняет ссылки и состояние экземпляра для следующей операции', async t => {
  const ir = await model(t, `@pattern("^A$") scalar Key extends string;
@protocol(P.Start,Key,{terminal:[P.Done], instances:true}) enum P {Start,X,Y,Done}
@protocol(Q.Start,string,{terminal:[Q.Done]}) enum Q {Start,Done}
${choose(order, 'key:Key').replace('op choose', '@requires(#{exists:#{path:"time"}}) op choose')}
@transition(Q.Start,Q.Done,void) op later():void;
@transition(P.Y,P.Done,void) op finish(key:Key):void;`);
  const parsed = parseFeature(`Feature: Replay
    Scenario: Start
      Given a App.Key "A" as token
      And time 1
      When I call App.choose(key=$token) as first
      Then first is void`);
  assert.deepEqual(parsed.diagnostics, []);
  const { scenario } = simulate(ir, parsed.scenarios[0]);
  assert.equal(scenario.status, 'passed');
  const { reachability: r } = exploreBehavior(ir, { scenarios: [scenario] });
  const p = r.protocols['App.P'];
  assert.deepEqual(p.unknown, []);
  assert.equal(p.observations['App.P.Y'], undefined);
  const { steps, scenario: source } = p.paths['App.P.Done'];
  assert.equal(source, scenario.id);
  assert.deepEqual(steps.map(s => [s.operation, s.alias]),
    [['App.choose', 'first'], ['App.later', undefined], ['App.finish', undefined]]);
  assert.deepEqual(steps[0].links, [{ parameter: 'key', reference: 'token' }]);
  assert.equal(steps[0].transitions[0].to, steps[2].transitions[0].from);
  assert.equal(steps[0].arguments.key, steps[2].arguments.key);
});

test('свидетельство тупика включает шаг, от которого зависит выбор ветви', async t => {
  const ir = await model(t, `@protocol(P.Start,string,{terminal:[P.X]}) enum P {Start,X,Y}
@protocol(Q.Start,string,{terminal:[Q.Done]}) enum Q {Start,Done}
${choose()}
@transition(Q.Start,Q.Done,void) op later():void;`);
  const { counterexamples: c } = exploreBehavior(ir, { stage: 'counterexamples' });
  assert.equal(c.total, 1);
  const [proof] = c.results;
  assert.equal(proof.code, 'termination.no-exit');
  assert.equal(proof.state, 'App.P.Y');
  assert.equal(proof.reason, 'dead-end');
  assert.deepEqual(proof.steps.map(s => s.operation), ['App.choose', 'App.later']);
  assert.equal(proof.steps[0].transitions[0].to, proof.state);
});

test('проверка инварианта до перехода требует допустимого исходного состояния на новой трассе', async t => {
  const ir = await model(t, `${protocol}
${choose()}
@transition(P.X,P.Done,void)
@invariant(#{path:"arg.ok"}) op later(ok:boolean):void;
@transition(P.Y,P.Done,void) op finish():void;`);
  const { reachability: r, counterexamples: c } = exploreBehavior(ir);
  assert.equal(c.total, 0);
  assert.deepEqual(r.rejected, { INVARIANT_FAILED: 1, TRANSITION_FORBIDDEN: 1 });
  assert.deepEqual(r.protocols['App.P'].unknown, ['App.P.Y', 'App.P.Done']);
});

test('определившийся порядок первых событий не требует перебора повторяющихся префиксов', async t => {
  const ir = await model(t, `@protocol(P.Start,string,{terminal:[P.Done]}) enum P {Start,Done}
op prepare():void;
@transition(P.Start,P.Done,void,{},#{before:#["App.prepare","App.go"]}) op go():void;`);
  const { reachability: r } = exploreBehavior(ir, { budget: 8 });
  assert.equal(r.status, 'evaluated');
  assert.deepEqual(r.protocols['App.P'].paths['App.P.Done'].steps.map(s => s.operation), ['App.prepare', 'App.go']);
});
