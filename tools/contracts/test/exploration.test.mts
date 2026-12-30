import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { compileSpec } from '../src/compiler.mjs';
import { exploreBehavior } from '../src/exploration.mjs';
import { simulate } from '../src/trace.mjs';
import { parseFeature } from '../src/gherkin.mjs';
import { analyzeSpec } from '../src/analysis.mjs';

type OutcomeConflict = [operation: string, from: string, to: string, outcome: string];

async function model(t: TestContext, source: string, conflicts: OutcomeConflict[] = []) {
  const root = await mkdtemp(join(tmpdir(), 'exploration-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.tsp'),
    'import "@spec-validation/contracts"; using Spec; namespace App;\n' + source);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  const errors = analyzeSpec(ir).diagnostics.filter(d => d.severity === 'error');
  if (!conflicts.length) {
    assert.deepEqual(errors, []);
    return ir;
  }
  const expected = conflicts.map(([operation, state, to, value]) => {
    const edge = ir.rules.find(r => r.owner === operation && r.kind === 'transition' &&
      r.args[0] === state && r.args[1] === to && r.args[2] === value)!;
    const ensures = ir.rules.find(r => r.owner === operation && r.kind === 'ensures')!;
    return { code: 'transition.outcome-conflict', operation, state, value, rule: edge.id,
      otherRule: ensures.id, rules: [edge.id, ensures.id].toSorted(), source: edge.source };
  });
  assert.deepEqual(errors.map(d => ({ code: d.code, operation: d.operation, state: d.state, value: d.value,
    rule: d.rule, otherRule: d.otherRule, rules: d.rules?.toSorted(), source: d.source })), expected);
  return ir;
}

const retry = `
@protocol(P.New, string, {terminal:[P.Done]}) enum P { New, Waiting, Retry, Done }
@transition(P.New,P.Done,void) op accept():void;
@transition(P.New,P.Waiting,void) op defer():void;
@transition(P.Waiting,P.Retry,void) op repeat():void;
@transition(P.Retry,P.Waiting,void) op again():void;
`;

test('закрытый цикл и путь к завершению различаются при одинаковом числе циклов', async t => {
  const ir = await model(t, retry);
  const bad = exploreBehavior(ir);
  const p = bad.termination.protocols['App.P'];
  assert.deepEqual(p.closedCycles, [['App.P.Retry','App.P.Waiting']]);
  assert.deepEqual(p.withoutExit, ['App.P.Waiting','App.P.Retry']);
  assert.deepEqual(p.deadEnds, []);
  assert.equal(bad.reachability.confirmed, 4);
  assert.deepEqual(bad.diagnostics.map(d => d.code), ['termination.no-exit','termination.no-exit']);
  assert.deepEqual(bad.counterexamples.results.map(r => [r.state, r.length, r.reason]),
    [['App.P.Waiting',1,'closed-cycle'],['App.P.Retry',2,'closed-cycle']]);
  const good = exploreBehavior(await model(t, retry + '@transition(P.Retry,P.Done,void) op complete():void;'));
  assert.equal(good.termination.withoutExit, 0);
  assert.equal(good.termination.closedCycles, 0);
  assert.equal(good.termination.openCycles, 1);
  assert.equal(good.counterexamples.total, 0);
  const only = exploreBehavior(ir, { stage: 'termination' });
  assert.deepEqual(only.termination, bad.termination);
  assert.equal(only.reachability.status, 'not-evaluated');
  assert.equal(only.diagnostics[0].code, 'termination.no-exit');
});

test('без terminal нет автоматических ловушек. Начальная вершина и недостижимые разделены', async t => {
  const ir = await model(t, `
    @protocol(P.New) enum P {New, Done, Ghost}
    @transition(P.New,P.Done,void) op accept():void;
    @transition(P.Ghost,P.Ghost,void) op haunt():void;
  `);
  const result = exploreBehavior(ir);
  assert.equal(result.termination.status, 'not-evaluated');
  assert.equal(result.termination.reason, 'no-terminal');
  assert.equal(result.termination.closedCycles, 0);
  assert.equal(result.counterexamples.total, 0);
  assert.deepEqual(result.reachability.protocols['App.P'].unreachable, ['App.P.Ghost']);
  assert.equal(result.reachability.unreachable, 1);
  assert.equal(result.reachability.confirmed, 2);
});

test('кратчайший путь до тупика учитывает допустимые аргументы и известные состояния', async t => {
  const ir = await model(t, `
    @protocol(P.Start,string,{terminal:[P.Ok]}) enum P {Start,Middle,Oops,Ok}
    @transition(P.Start,P.Middle,void) op open():void;
    @transition(P.Middle,P.Oops,void) op indirect():void;
    @transition(P.Start,P.Ok,void) op close():void;
    @requires(#{gt: #[#{path:"arg.job.id"},41]})
    @transition(P.Start,P.Oops,void,{when:{eq:[{path:"arg.job.id"},42]}})
    op fail(job:Job):void;
    model Job {id:int32;}
  `);
  const { counterexamples } = exploreBehavior(ir);
  const trap = counterexamples.results.find(r => r.state === 'App.P.Oops');
  assert.equal(trap.length, 1);
  assert.equal(trap.steps[0].operation, 'App.fail');
  assert.equal(trap.steps[0].outcome, 'void');
  assert.equal(trap.steps[0].arguments.job.id, 42);
  assert.equal(trap.reason, 'dead-end');
  assert.equal(trap.source.file, 'main.tsp');
  assert.equal(trap.steps[0].transitions[0].source.file, 'main.tsp');
});

function decisions(upper: string, lower: string, gate = '') {
  return `
    @protocol(P.Idle, string, {terminal:[P.Low,P.High]}) enum P {Idle,Ready,Low,High}
    @transition(P.Idle,P.Ready,void) op prepare():void;
    ${gate}
    @transition(P.Ready,P.Low,void,{when:{${upper}:[{path:"arg.n"},100]}})
    @transition(P.Ready,P.High,void,{when:{${lower}:[{path:"arg.n"},100]}})
    op commit(n:int32):void;
  `;
}

test('точная граница 100 отличает пропуск от пересечения на втором шаге', async t => {
  for (const [upper, lower, expected] of [['lt','gt','exploration.gap'],['le','ge','exploration.overlap'],['lt','ge',null]]) {
    const ir = await model(t, decisions(upper, lower));
    const { counterexamples, diagnostics } = exploreBehavior(ir);
    assert.deepEqual(diagnostics.map(d => d.code), expected ? [expected] : []);
    if (!expected) continue;
    const witness = counterexamples.results[0];
    assert.equal(witness.steps[1].arguments.n, 100);
    assert.deepEqual(witness.steps.map(s => s.operation), ['App.prepare','App.commit']);
    assert.equal(witness.alternatives.length, 2);
    assert.equal(witness.length, 2);
    assert.equal(witness.state, 'App.P.Ready');
  }
  const forbidden = await model(t, decisions('lt','gt','@requires(#{ne: #[#{path:"arg.n"},100]})'));
  assert.equal(exploreBehavior(forbidden).counterexamples.total, 0);
});

test('неизвестное время и отклонённое постусловие оставляют путь неподтверждённым', async t => {
  const ir = await model(t, `
    @protocol(P.Idle, string,{terminal:[P.Expired,P.Ok]}) enum P { Idle, Gone, Expired, Ok }
    @requires(#{gt:#[#{path:"time"},0]})
    @transition(P.Idle,P.Expired,void) op tick():void;
    @transition(P.Idle,P.Gone,void,{when:{gt:[{path:"arg.n"},50]}})
    @ensures(#{le:#[#{path:"arg.n"},50]})
    op maybe(n:int32):void;
    @transition(P.Idle,P.Ok,void) op finish():void;
  `, [['App.maybe', 'App.P.Idle', 'App.P.Gone', 'void']]);
  const result = exploreBehavior(ir);
  assert.equal(result.termination.withoutExit, 1);
  assert.equal(result.reachability.confirmed, 2);
  assert.equal(result.reachability.unknown, 2);
  assert.equal(result.reachability.unreachable, 0);
  assert.equal(result.counterexamples.total, 0);
  assert.equal(result.reachability.status, 'partial');
  assert.ok(result.reachability.rejected.CONDITION_UNKNOWN);
  assert.ok(result.reachability.rejected.POSTCONDITION_FAILED);
});

test('реальные связи сценария могут подтвердить составную операцию', async t => {
  const ir = await model(t, `
    @protocol(P.Idle,string,{terminal:[P.Closed]}) enum P {Idle,Done,Closed}
    enum S { read, save }
    op read():string;
    op save(text:string):void;
    @call(S.read, read)
    @call(S.save, save, {after:S.read})
    @flow(S.read,string,S.save,save::parameters.text)
    @transition(P.Idle,P.Done,void)
    op run():void;
    @transition(P.Done,P.Closed,void)
    op close():void;
  `);
  const baseline = exploreBehavior(ir);
  assert.equal(baseline.reachability.unknown, 2);
  const parsed = parseFeature(`Feature: Save
    Scenario: Carry reference
      When I call App.run() as p
      And I call App.read() as input at p.App.S.read
      And I call App.save(text=$input) as saved at p.App.S.save
      Then p is void`);
  assert.deepEqual(parsed.diagnostics, []);
  const accepted = simulate(ir, parsed.scenarios[0]).scenario;
  assert.equal(accepted.status, 'passed');
  const confirmed = exploreBehavior(ir, { scenarios: [accepted] });
  const state = confirmed.reachability.protocols['App.P'];
  assert.equal(state.paths['App.P.Done'].scenario, accepted.id);
  assert.equal(state.observations['App.P.Done'][0].alias, 'p');
  assert.equal(confirmed.reachability.confirmed, 3);
  const extended = state.paths['App.P.Closed'];
  assert.deepEqual(extended.steps.map(s => s.operation), ['App.run', 'App.read', 'App.save', 'App.close']);
  assert.deepEqual(extended.steps[2].links, [{ parameter: 'text', reference: 'input' }]);
  const wrong = structuredClone(accepted);
  Object.assign(wrong.steps[2].parameters[0], { ref: undefined, value: 'fake' });
  const problem = simulate(ir, wrong);
  assert.equal(problem.diagnostics[0].code, 'FLOW_ORIGIN');
  assert.equal(exploreBehavior(ir, { scenarios: [problem.scenario] }).reachability.unknown, 2);
});

test('ограничения глубины и бюджета не превращают неизвестное в доказательство', async t => {
  const ir = await model(t, retry);
  const zero = exploreBehavior(ir, { budget: 0 });
  assert.equal(zero.reachability.attempts, 0);
  assert.equal(zero.reachability.truncated, true);
  assert.equal(zero.reachability.unknown, 3);
  assert.equal(zero.counterexamples.total, 0);
  const short = exploreBehavior(ir, { depth: 1 });
  assert.equal(short.reachability.unknown, 1);
  assert.deepEqual(short.reachability.limits, ['depth']);
  const full = exploreBehavior(ir, { strong: true });
  assert.ok(full.reachability.budget > zero.reachability.budget);
  assert.equal(full.reachability.depth, 12);
  for (const n of [-1, 0.1, '12', Number.MAX_SAFE_INTEGER+1]) {
    assert.throws(() => exploreBehavior(ir, { depth: n }), RangeError);
    assert.throws(() => exploreBehavior(ir, { budget: n }), RangeError);
  }
});

test('порядок первых вызовов добавляет предшественника без собственного перехода', async t => {
  for (const rule of ['@requires(#{before:#["App.prepare","App.open"]})',
    '@requires(#{after:#["App.open","App.prepare"]})', '@waitsFor(prepare)']) {
    const ir = await model(t, `
      @protocol(S.Idle,string,{terminal:[S.Mid]}) enum S { Idle, Mid }
      op prepare():void;
      ${rule}
      @transition(S.Idle,S.Mid,void) op open():void;
    `);
    const { reachability } = exploreBehavior(ir);
    assert.deepEqual(reachability.protocols['App.S'].paths['App.S.Mid'].steps.map(s => s.operation),
      ['App.prepare','App.open']);
    assert.equal(reachability.status, 'evaluated');
    assert.ok(reachability.attempts < 10);
  }
});

test('инвариант, нарушенный после перехода, обнаруживается отдельно от запрещённого входа', async t => {
  const ir = await model(t, `
    @protocol(P.Idle,string,{terminal:[P.Ready]}) enum P { Idle, Ready }
    @requires(#{ge: #[#{path:"arg.n"},0]})
    @invariant(#{implies: #[#{inState:"App.P.Ready"}, #{gt: #[#{path:"arg.n"},0]}]})
    @transition(P.Idle,P.Ready,void)
    op run(n:int32):void;
  `);
  const { counterexamples } = exploreBehavior(ir);
  assert.deepEqual(counterexamples.results.map(r => [r.code, r.steps[0].arguments.n]),
    [['exploration.invariant',0]]);
});

test('один вызов переводит два протокола и допускает только согласованный с постусловием исход', async t => {
  const ir = await model(t, `
    @protocol(P.Idle,string,{terminal:[P.Ready,P.Refused]}) enum P { Idle, Ready, Refused }
    @protocol(Q.Idle,string,{terminal:[Q.Done]}) enum Q { Idle, Done }
    @transition(P.Idle,P.Ready,true)
    @transition(P.Idle,P.Refused,false)
    @transition(Q.Idle,Q.Done,true)
    @transition(Q.Idle,Q.Done,false)
    @ensures(#{eq: #[#{path:"result"},true]})
    op run():true|false;
  `, [
    ['App.run', 'App.P.Idle', 'App.P.Refused', 'false'],
    ['App.run', 'App.Q.Idle', 'App.Q.Done', 'false'],
  ]);
  const { reachability, counterexamples } = exploreBehavior(ir);
  assert.equal(reachability.confirmed, 4);
  assert.deepEqual(reachability.protocols['App.P'].unknown, ['App.P.Refused']);
  assert.equal(reachability.protocols['App.Q'].paths['App.Q.Done'].steps[0].outcome, 'true');
  assert.equal(counterexamples.total, 0);
});
