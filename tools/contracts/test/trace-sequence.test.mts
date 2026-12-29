import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyzeSpec, assessMutations, compileSpec, parseFeature, simulate } from '../src/index.mjs';
import { createSimulator } from '../src/trace.mjs';
import type { Step } from '../src/scenario-model.mjs';

async function fixture(t: TestContext, source: string) {
  const root = await mkdtemp(join(tmpdir(), 'spec-plan-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.tsp'), 'import "@spec-validation/contracts"; using Spec; namespace App;\n' + source);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);
  function run(steps: string[], code?: string, line?: number) {
    const input = parseFeature(['Feature: Calls', 'Scenario: Sequence', ...steps].join('\n'));
    assert.deepEqual(input.diagnostics, []);
    const result = simulate(ir, input.scenarios[0]);
    const { diagnostics, scenario, graph } = result;
    assert.deepEqual(diagnostics.map(d => [d.code, d.source?.line]), code ? [[code, line]] : [], JSON.stringify(diagnostics));
    assert.equal(scenario.status, code === 'CONDITION_UNKNOWN' ? 'unknown' : code ? 'invalid' : 'passed');
    if (code) {
      assert.ok(Object.values(scenario.hits).every(ids => !ids.length));
      assert.ok(!graph.someEdge((_, e) => e.rule !== undefined || e.planIndex !== undefined));
    }
    return result;
  }
  return { ir, run };
}

const spec = `
  enum S { set, tag }
  @error model Failure { reason:string; }
  model Pending { index:int32; }
  model Args { id:int32; title?:string; }
  model Action { key:string; args:Args; reply?:string | Failure; type?:string; }
  model Visit { key:string; args:Args; reply:string | Failure; type?:string; }
  model Log { visits:Visit[]; }
  op set(...Args):string | Failure;
  op tag(...Args):string | Failure;
  @snapshot(Log)
  @call(S.set, set, {sequence:"arg.actions", key:"set", stopOn:Failure, pauseOn:Pending, observed:"new.data.visits"})
  @call(S.tag, tag, {sequence:"arg.actions", key:"tag", stopOn:Failure, pauseOn:Pending, observed:"new.data.visits"})
  op run(actions:Action[]):void | Pending | Failure;`;

const action = (key: string) => ({ key, args: { id: 1, title: 'x' } });
const actions = ['set', 'tag', 'set'].map(action);
const visits = actions.map(step => ({ ...step, reply: 'OK', type: 'string' }));
const failure = { ...actions[1], reply: { reason: 'no' }, type: 'App.Failure' };
const start = (plan: unknown[] = actions) => ['Given snapshot before p = {"visits":[]}',
  'When I call App.run(actions=' + JSON.stringify(plan) + ') as p'];
const row = (i: number, key = actions[i].key, ref = '$p::arg.actions.' + i) => [
  `When I call App.${key}(id=${ref}.args.id, title=${ref}.args.title) as c${i} at p.App.S.${key}`,
  `Then c${i} is string = "OK"`,
];
const end = (log: unknown[], type = 'void') => ['Then p is ' + type,
  'And snapshot after p = ' + JSON.stringify({ visits: log })];

test('sequence проверяет общий порядок, исходные ссылки всех параметров и необязательные ответы плана', async t => {
  const { ir, run } = await fixture(t, spec);
  const calls = [...row(0), ...row(1), ...row(2)];
  const { scenario, graph } = run([...start(visits), ...calls, ...end(visits)]);
  assert.equal(scenario.hits.calls.length, 3);
  const children = graph.filterEdges((_, e) => e.kind === 'step' && e.site !== undefined);
  assert.deepEqual(children.map(edge => graph.getEdgeAttribute(edge, 'iteration')), [0, 0, 1]);
  assert.deepEqual(children.map(edge => graph.getEdgeAttribute(edge, 'planIndex')), [0, 1, 2]);
  const flows = graph.filterEdges((_, e) => e.kind === 'dataFlow');
  assert.equal(flows.length, 6);
  for (const edge of flows) {
    const { argument, planIndex, parameter, field, rule, rules } = graph.getEdgeAttributes(edge);
    assert.equal(argument, 'actions');
    assert.equal(field, planIndex + '.args.' + parameter);
    assert.deepEqual(rules, [rule]);
    assert.equal(rule, graph.getEdgeAttribute(children[planIndex!], 'rule'));
  }
  const replace = (a: string, b: string) => [...start(), ...calls.map(s => s.replace(a, b)), ...end(visits)];
  run(replace('2.args.title', '0.args.title'), 'FLOW_ORIGIN', 9);
  run(replace('$p::arg.actions.1.args.id', '1'), 'FLOW_ORIGIN', 7);
  run(replace(', title=$p::arg.actions.1.args.title', ''), 'CALL_ELEMENT', 7);
  run([...start(), ...row(1), ...row(0), ...row(2), ...end(visits)], 'CALL_ORDER', 5);
  run([...start(), ...row(0), ...row(2), ...end(visits)], 'CALL_ORDER', 7);
  run([...start(), ...row(0), ...row(1), ...end(visits.slice(0, 2))], 'CALL_COUNT', 4);
  run([...start([...actions, action('bad')]), ...calls, ...end(visits)], 'CALL_ELEMENT', 4);
  run([...start(), ...calls, ...row(3, 'set', '$p::arg.actions.2'), ...end(visits)], 'CALL_COUNT', 11);
  for (const field of [{ reply: 'other' }, { type: 'App.Failure' }]) {
    run([...start([{ ...actions[0], ...field }]), ...row(0), ...end(visits.slice(0, 1))], 'CALL_REPLY', 6);
  }
  const empty = run([...start([]), ...end([])]).scenario;
  assert.equal(empty.hits.calls.length, 0);
  assert.equal(empty.emptyIterations?.length, 2);
  const score = assessMutations(ir, [empty, scenario], { kinds: ['removeCall', 'changeCount'] });
  assert.equal(score.detected, 4);
});

test('остановка включает ошибку, пауза исключает ожидающее действие, журнал не определяет длину', async t => {
  const { run } = await fixture(t, spec);
  const error = [...row(0), row(1)[0], 'Then c1 is App.Failure = {"reason":"no"}'];
  const rejected = end([visits[0], failure], 'App.Failure = {"reason":"no"}');
  run([...start(), ...error, ...rejected]);
  run([...start(), ...error, ...row(2), ...rejected], 'CALL_COUNT', 9);
  for (const bad of [{ ...failure, key: 'set' }, { ...failure, args: { id: 2 } },
    { ...failure, reply: { reason: 'other' } }, { ...failure, type: 'string' }]) {
    run([...start(), ...error, ...end([visits[0], bad])], 'CALL_OBSERVED', 10);
  }
  run([...start(), ...error, ...end([visits[0]])], 'CALL_OBSERVED', 10);
  run([...start(), ...error.slice(0, -1), 'Then c1 is App.Failure', ...rejected], 'CONDITION_UNKNOWN', 10);
  const pause = (i: number) => end(visits.slice(0, i), 'App.Pending = {"index":' + i + '}');
  run([...start(), ...pause(0)]);
  run([...start(), ...row(0), ...pause(1)]);
  run([...start(), ...pause(1)], 'CALL_COUNT', 4);
  run([...start(), ...row(0), ...row(1), ...pause(1)], 'CALL_COUNT', 7);
  run([...start(), ...error, ...pause(2)], 'CALL_PAUSE', 7);
  for (const i of [-1, 3]) run([...start(), ...pause(i)], 'CALL_PAUSE', 5);
  run([...start([]), ...pause(0)], 'CALL_PAUSE', 5);
  run([...start(), ...end([], 'App.Pending')], 'CONDITION_UNKNOWN', 5);
});

test('план после подготовки требует уже полученный результат конкретного шага', async t => {
  const { run } = await fixture(t, `
    enum S { prepare, set }
    model Args { id:int32; title:string; }
    model Action { key:string; args:Args; }
    model Batch { actions:Action[]; }
    op prepare():Batch;
    op set(...Args):void;
    @call(S.prepare, prepare)
    @call(S.set, set, {sequence:"steps.App.S.prepare.result.actions", key:"set", after:S.prepare})
    op run(raw:Batch):void;`);
  const data = JSON.stringify({ actions: [actions[0]] });
  const initial = 'When I call App.run(raw=' + data + ') as p';
  const prep = 'When I call App.prepare() as prep at p.App.S.prepare';
  const answer = 'Then prep is App.Batch = ' + data;
  const set = row(0, 'set', '$prep.actions.0')[0], check = 'Then p is void';
  const good = [initial, prep, answer, set, check];
  run(good);
  run([initial.replace('"x"', '"raw"'), prep, answer, set, check]);
  run([initial, prep, set, answer, check], 'CALL_ORDER', 5);
  run([initial, prep, answer, set.replace('$prep.actions', '$p::arg.raw.actions'), check], 'FLOW_ORIGIN', 6);
  run([initial, prep, 'Then prep is App.Batch', check], 'CONDITION_UNKNOWN', 5);
});

test('forEach останавливается на первом из нескольких исходов, зависимые шаги сохраняют исходные индексы', async t => {
  const { run } = await fixture(t, `
    enum S { read, save, all }
    @error model Failure { reason:string; }
    op read(i:int32):string | true | false | Failure;
    op save(i:int32):void;
    @call(S.read, read, {forEach:"arg.ids", parameter:read::parameters.i, stopOn:[false,Failure]})
    @call(S.save, save, {forEach:{path:"arg.ids"}, parameter:save::parameters.i, after:S.read, on:string})
    @call(S.all, save, {forEach:"arg.ids", parameter:save::parameters.i, after:S.read})
    @inputFlow(run::parameters.ids,S.save,save::parameters.i)
    @inputFlow(run::parameters.ids,S.all,save::parameters.i)
    op run(ids:int32[]):void;`);
  const begin = 'When I call App.run(ids=[7,7,7,7]) as p', check = 'Then p is void';
  const read = (i: number, type: string) => ['When I call App.read(i=7) as a' + i + ' at p.App.S.read', 'Then a' + i + ' is ' + type];
  const save = (i: number, site = 'all') => `When I call App.save(i=$p::arg.ids.${i}) as ${site}${i} at p.App.S.${site}`;
  const initial = [begin, ...read(0, 'true'), ...read(1, 'string = "a"')];
  const saved = [save(1, 'save'), save(0), save(1), save(2)];
  for (const type of ['false', 'App.Failure']) {
    const stopped = [...initial, ...read(2, type)];
    run([...stopped, ...saved, check]);
    run([...stopped, save(0, 'save'), ...saved.slice(1), check], 'FLOW_ORIGIN', 10);
    run([...stopped, ...read(3, 'true'), ...saved, save(3), check], 'CALL_COUNT', 3);
  }
  run([...initial, ...read(2, 'true'), ...saved, check], 'CALL_COUNT', 3);
  run([...initial, ...read(2, 'true'), ...read(3, 'true'), ...saved, save(3), check]);
});

test('условие отключает группу целиком, но не позволяет пропустить действие активного плана', async t => {
  const { run } = await fixture(t, `
    enum S { set, tag }
    model Args { id:int32; }
    model Action { key:string; args:Args; }
    model Log { visits:Action[]; }
    op apply(...Args):void;
    @snapshot(Log)
    @call(S.set, apply, {sequence:"arg.items", key:"set", observed:"new.data.visits", when:{path:"arg.go"}})
    @call(S.tag, apply, {sequence:"arg.items", key:"tag", observed:"new.data.visits", when:{path:"arg.more"}})
    op run(items:Action[], go:boolean, more:boolean):void;`);
  const item = { key: 'set', args: { id: 1 } };
  const initial = (go: boolean, key = 'set') => [start()[0],
    `When I call App.run(items=${JSON.stringify([{ ...item, key }])},go=${go},more=false) as p`];
  const child = 'When I call App.apply(id=$p::arg.items.0.args.id) as a at p.App.S.set';
  run([...initial(false), ...end([])]);
  run([...initial(false), child, ...end([item])], 'CALL_FORBIDDEN', 5);
  run([...initial(true, 'tag'), ...end([])], 'CALL_ELEMENT', 4);
  run([...initial(true), child, ...end([item])]);
});

test('журнал во вложенном необязательном контейнере проверяется после активации всей группы', async t => {
  const { ir, run } = await fixture(t, `
    enum S { gate, prepare, set, tag }
    model Args { id:int32; }
    model Action { key:string; args:Args; }
    model Batch { actions:Action[]; }
    model Log { visits:Action[]; }
    model Data { transaction?:Log; }
    op gate():string | false;
    op prepare():Batch;
    op apply(...Args):void;
    @snapshot(Data)
    @call(S.gate,gate)
    @call(S.prepare,prepare,{after:S.gate,on:string},#{path:"arg.enabled"})
    @call(S.set,apply,{after:S.prepare,sequence:"steps.App.S.prepare.result.actions",key:"set",
      observed:"new.data.transaction.visits"})
    @call(S.tag,apply,{after:S.prepare,sequence:"steps.App.S.prepare.result.actions",key:"tag",
      observed:"new.data.transaction.visits"})
    op run(enabled:boolean):void;`);
  const { data } = analyzeSpec(ir), observed = 'App.run::new.data.transaction.visits';
  for (const key of ['set', 'tag']) {
    assert.ok(data.someEdge('App.run#App.S.' + key, observed, (_, edge) => edge.kind === 'observed'));
  }
  const before = (enabled = true) => ['Given snapshot before p = {}',
    `When I call App.run(enabled=${enabled}) as p`, 'And I call App.gate() as g at p.App.S.gate'];
  const passed = 'Then g is string = "ok"';
  const prepare = (items: unknown[]) => ['When I call App.prepare() as q at p.App.S.prepare',
    'Then q is App.Batch = ' + JSON.stringify({ actions: items })];
  const items = [{ key: 'set', args: { id: 1 } }, { key: 'tag', args: { id: 2 } }];
  const calls = items.map(({ key }, i) => `When I call App.apply(id=$q.actions.${i}.args.id) as c${i} at p.App.S.${key}`);
  const finish = (visits?: unknown[]) => ['Then p is void', 'And snapshot after p = ' +
    JSON.stringify(visits === undefined ? {} : { transaction: { visits } })];
  run([...before(), 'Then g is false', ...finish()]);
  run([...before(false), passed, ...finish()]);
  run([...before(), 'Then g is false', calls[0].replace('$q.actions.0.args.id', '1'), ...finish()], 'CALL_FORBIDDEN', 7);

  const prepared = [...before(), passed, ...prepare(items)];
  const { graph } = run([...prepared, ...calls, ...finish(items)]);
  const actions = graph.filterEdges((_, edge) => edge.kind === 'step' && edge.planIndex !== undefined);
  assert.deepEqual(actions.map(edge => graph.getEdgeAttribute(edge, 'planIndex')), [0, 1]);
  run([...prepared, ...calls, ...finish()], 'CALL_OBSERVED', 12);
  run([...prepared, ...calls, ...finish(items.slice(0, 1))], 'CALL_OBSERVED', 12);
  run([...prepared, ...calls, ...finish([...items].reverse())], 'CALL_OBSERVED', 12);
  run([...prepared, ...calls, ...finish([items[0], { ...items[1], args: { id: 1 } }])], 'CALL_OBSERVED', 12);
  run([...prepared, calls[0], ...finish(items.slice(0, 1))], 'CALL_COUNT', 4);

  const empty = [...before(), passed, ...prepare([])];
  assert.equal(run([...empty, ...finish([])]).scenario.emptyIterations?.length, 2);
  run([...empty, ...finish()], 'CALL_OBSERVED', 10);
  run([...empty, ...finish(items)], 'CALL_OBSERVED', 10);
});

test('forEach и отдельный sequence с нулём вызовов отключают зависимую группу', async t => {
  const { run } = await fixture(t, `
    enum S { previous, apply }
    model Action { key:string; args:apply::parameters; }
    model Log { journal?:{ visits:Action[]; }; }
    op apply(id:int32):void;
    @snapshot(Log)
    @call(S.previous,apply,{forEach:"arg.ids",parameter:apply::parameters.id})
    @call(S.apply,apply,{after:S.previous,sequence:"arg.plan",key:"apply",observed:"new.data.journal.visits"})
    op afterList(ids:int32[],plan:Action[]):void;
    @snapshot(Log)
    @call(S.previous,apply,{sequence:"arg.previousPlan",key:"previous"})
    @call(S.apply,apply,{after:S.previous,sequence:"arg.plan",key:"apply",observed:"new.data.journal.visits"})
    op afterPlan(previousPlan:Action[],plan:Action[]):void;`);
  const item = { key: 'apply', args: { id: 1 } };
  const predecessor = { key: 'previous', args: { id: 1 } };
  const before = 'Given snapshot before p = {}';
  const apply = 'When I call App.apply(id=$p::arg.plan.0.args.id) as a at p.App.S.apply';
  const finish = (visits?: unknown[]) => ['Then p is void', 'And snapshot after p = ' +
    JSON.stringify(visits === undefined ? {} : { journal: { visits } })];
  for (const [operation, argument, full, ref] of [
    ['afterList', 'ids', [1], '1'],
    ['afterPlan', 'previousPlan', [predecessor], '$p::arg.previousPlan.0.args.id'],
  ] as const) {
    const start = (preceding: readonly unknown[], plan: unknown[] = [item]) => [before,
      `When I call App.${operation}(${argument}=${JSON.stringify(preceding)},plan=${JSON.stringify(plan)}) as p`];
    const previous = `When I call App.apply(id=${ref}) as q at p.App.S.previous`;
    run([...start([]), ...finish()]);
    run([...start(full), previous, apply, ...finish([item])]);
    run([...start(full), previous, apply, ...finish()], 'CALL_OBSERVED', 8);
    run([...start(full, []), previous, ...finish([])]);
    run([...start(full, []), previous, ...finish()], 'CALL_OBSERVED', 7);
  }
});

test('тысячи одинаковых действий с двумя ключами сохраняют общий индекс до последнего аргумента', async t => {
  const { ir } = await fixture(t, `
    enum S { set, tag }
    model Args { id:int32; }
    model Action { key:string; args:Args; }
    op apply(...Args):void;
    @call(S.set, apply, {sequence:"arg.items", key:"set"})
    @call(S.tag, apply, {sequence:"arg.items", key:"tag"})
    op run(items:Action[]):void;`);
  const items = Array.from({ length: 4000 }, (_, i) => ({ key: i % 2 ? 'set' : 'tag', args: { id: 1 } }));
  const steps: Step[] = [{ action: 'call', op: 'App.run', alias: 'p', parameters: [{ name: 'items', value: items }],
    expected: { type: 'void' } }];
  for (const [i, { key }] of items.entries()) {
    steps.push({ action: 'call', op: 'App.apply', parent: 'p', alias: 'a' + i, site: 'App.S.' + key,
      parameters: [{ name: 'id', ref: 'p::arg.items.' + i + '.args.id' }] });
  }
  const simulator = createSimulator(ir), sample = { id: 'long', steps };
  assert.equal(simulator.run(sample).scenario.hits.calls.length, items.length);
  const last = steps.at(-1)!;
  assert.equal(last.action, 'call');
  last.parameters[0].ref = 'p::arg.items.1.args.id';
  assert.equal(simulator.run(sample).diagnostics[0].code, 'FLOW_ORIGIN');
});
