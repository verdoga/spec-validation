import type { MutationKind, MutationResult, Scenario, Spec } from '../src/index.mjs';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { compileSpec } from '../src/compiler.mjs';
import { analyzeSpec } from '../src/analysis.mjs';
import { parseFeature } from '../src/gherkin.mjs';
import { simulate } from '../src/trace.mjs';
import { assessMutations, mutationKinds } from '../src/mutations.mjs';

async function fixture(t: TestContext, source: string) {
  const root = await mkdtemp(join(tmpdir(), 'spec-mutations-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.tsp'),
    'import "@spec-validation/contracts"; using Spec; namespace App;\n' + source);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  assert.deepEqual(analyzeSpec(ir).diagnostics.filter(d => d.severity === 'error'), []);
  return ir;
}

function example(ir: Spec, steps: string, file = 'demo.feature') {
  const input = parseFeature('Feature: X\nScenario: Y\n' + steps, file);
  assert.deepEqual(input.diagnostics, []);
  const { scenario, diagnostics } = simulate(ir, input.scenarios[0]);
  assert.deepEqual(diagnostics, []);
  return scenario;
}

function scores(ir: Spec, suite: readonly Scenario[], ...kinds: MutationKind[]) {
  return assessMutations(ir, suite, kinds.length ? { kinds } : {});
}

function diagnostic(item: MutationResult, code: string) {
  assert.equal(item.status, 'detected');
  assert.equal(item.scenarios.at(-1).code, code);
  assert.ok(item.scenarios.at(-1).source.line);
  assert.ok(item.source.line);
}

test('повтор изменяет один переход, сохраняет исходные данные и учитывает лимит', async t => {
  const ir = await fixture(t, `
    @protocol(P.Start) enum P { Start, End }
    @transition(P.Start,P.End,void) op open():void;
  `);
  const base = 'When I call App.open() as x\nThen x is void';
  const weak = example(ir, base);
  const strong = example(ir, base + '\nThen state App.P.End', 'strong.feature');
  const snapshot = structuredClone([ir.rules, strong, weak]);
  const suite = [weak, strong];
  const full = assessMutations(ir, suite);
  assert.equal(full.replays, 2);
  assert.equal(full.detected, 1);
  assert.equal(full.percent, 100);
  diagnostic(full.results[0], 'STATE_MISMATCH');
  assert.deepEqual(full, assessMutations(ir, suite));
  assert.deepEqual(snapshot, [ir.rules, strong, weak]);
  assert.equal(scores(ir, [weak]).survived, 1);
  const limited = assessMutations(ir, suite, { budget: 1 });
  assert.equal(limited.truncated, true);
  assert.equal(limited.percent, null);
  assert.equal(limited.untested, 1);
  assert.equal(limited.results[0].reason, 'budget');
  assert.equal(assessMutations(ir, suite, { budget: 0 }).replays, 0);
  assert.equal(scores(ir, [{ ...strong, status: 'invalid' }]).results[0].reason, 'uncovered');
  assert.equal(scores(ir, [{ ...strong, status: 'unknown' }]).replays, 0);
});

test('инверсия предусловия подтверждается и положительным, и целевым отрицательным примером', async t => {
  const ir = await fixture(t, `
    @requires(#{gt: #[#{path:"arg.n"}, 0]})
    @ensures(#{isNull: #{path:"result"}})
    op send(n:int32): null;
  `);
  const accepted = example(ir, 'When I call App.send(n=1) as r\nThen r is null');
  const rejected = example(ir, 'When I call App.send(n=0) as r\nThen violation PRECONDITION_FAILED');
  const positive = scores(ir, [accepted], 'invertCondition');
  assert.equal(positive.total, 2);
  diagnostic(positive.results[0], 'PRECONDITION_FAILED');
  diagnostic(positive.results[1], 'POSTCONDITION_FAILED');
  const negative = scores(ir, [rejected], 'invertCondition');
  assert.equal(negative.status, 'partial');
  assert.equal(negative.percent, 50);
  diagnostic(negative.results[0], 'VIOLATION_MISSING');
  assert.equal(negative.results[1].reason, 'uncovered');
});

test('инверсия условий перехода, вызова и инварианта различает место отказа и обе ветви', async t => {
  const ir = await fixture(t, `
    @protocol(P.Start) enum P { Start, End }
    @transition(P.Start,P.End,void,{},#{gt: #[#{path:"arg.n"},0]})
    @invariant(#{ge: #[#{path:"arg.n"},0]})
    op issue(n:int32):void;
    enum Site { issue }
    @call(Site.issue,issue,{when:{gt:[{path:"arg.n"},0]}})
    op submit(n:int32):void;
  `);
  const active = example(ir, `When I call App.submit(n=2) as p
    When I call App.issue(n=2) as r at p.App.Site.issue
    Then p is void`);
  const [transition, invariant, call] = scores(ir, [active], 'invertCondition').results;
  diagnostic(transition, 'TRANSITION_FORBIDDEN');
  diagnostic(invariant, 'INVARIANT_FAILED');
  diagnostic(call, 'CALL_FORBIDDEN');
  const inactive = example(ir, 'When I call App.submit(n=0) as p\nThen p is void');
  const alternative = scores(ir, [inactive]);
  assert.equal(alternative.byKind.removeCall.untested, 1);
  assert.equal(alternative.byKind.changeCount.untested, 1);
  diagnostic(alternative.results.find(r => r.kind === 'invertCondition' && r.owner === 'App.submit'), 'CALL_COUNT');
});

test('объявление эффекта без наблюдаемых последствий не увеличивает результат', async t => {
  const ir = await fixture(t, `
    @reads("cache",#{path:"arg.enabled"})
    op load(enabled:boolean): void;
  `);
  const active = example(ir, 'When I call App.load(enabled=true) as p\nThen p is void');
  const report = scores(ir, [active]);
  assert.equal(report.status, 'not-evaluated');
  assert.equal(report.percent, null);
  assert.equal(report.skipped, 1);
  assert.equal(report.results[0].reason, 'unmodeled-effect');
  assert.equal(report.total, 0);
});

test('обязательный вызов меняется независимо от кратности, включая forEach', async t => {
  const ir = await fixture(t, `
    enum Site { save }
    op save(id:string):void;
    @call(Site.save, save, {forEach:"arg.ids", parameter:save::parameters.id,
      when:{absent:{path:"arg.disabled"}}})
    op submit(ids:string[], disabled?:boolean):void;
  `);
  const active = example(ir, `When I call App.submit(ids=["a","b"]) as p
    When I call App.save(id="a") as first at p.App.Site.save
    When I call App.save(id="b") as last at p.App.Site.save
    Then p is void`);
  const kinds = ['removeCall', 'changeCount'];
  const [remove, change] = scores(ir, [active], ...kinds).results;
  diagnostic(remove, 'CALL_FORBIDDEN');
  diagnostic(change, 'CALL_COUNT');
  assert.deepEqual(change.after, { length: 'arg.ids', plus: 1 });
  assert.equal(remove.after, 0);
  const empty = example(ir, 'When I call App.submit(ids=[]) as p\nThen p is void');
  assert.deepEqual(empty.hits.calls, []);
  const zero = scores(ir, [empty], ...kinds);
  assert.equal(zero.byKind.removeCall.untested, 1);
  diagnostic(zero.results[1], 'CALL_COUNT');
  const inactive = example(ir, 'When I call App.submit(ids=[],disabled=true) as p\nThen p is void');
  assert.equal(scores(ir, [inactive], ...kinds).untested, 2);
  assert.equal(scores(ir, [inactive], ...kinds).replays, 0);
});

test('обращение порядка сохраняет фильтр исхода, шаг с обеих сторон скрывает ошибку', async t => {
  const ir = await fixture(t, `
    enum Site { copy, announce }
    op copy(): true | false;
    op announce(): void;
    @call(Site.copy, copy, {count:2})
    @call(Site.announce, announce, {after:Site.copy,on:true})
    op submit():void;
  `);
  const trace = (value: boolean) => example(ir, `When I call App.submit() as p
    When I call App.copy() as first at p.App.Site.copy
    Then first is true
    When I call App.announce() as a at p.App.Site.announce
    When I call App.copy() as next at p.App.Site.copy
    Then next is ${value}
    Then p is void`);
  const both = trace(true), first = trace(false);
  assert.equal(scores(ir, [both], 'reverseOrder').survived, 1);
  diagnostic(scores(ir, [first], 'reverseOrder').results[0], 'CALL_ORDER');
  const counts = scores(ir, [both], 'changeCount');
  assert.equal(counts.detected, 2);
  assert.deepEqual(counts.results.map(r => [r.before, r.after]), [[2, 3], [1, 2]]);
  assert.equal(scores(ir, [both], 'removeCall').detected, 2);
});

test('совпадающие поля двух результатов сохраняют происхождение в одном вызове', async t => {
  const ir = await fixture(t, `
    enum Site { approved, draft, save }
    model Version { revision: int32; }
    op read(): Version;
    op save(n:int32):void;
    @call(Site.approved,read)
    @call(Site.draft,read)
    @call(Site.save,save,{after:Site.approved})
    @flow(Site.approved,Version,Site.save,save::parameters.n,{field:"revision",when:{path:"arg.active"}})
    op submit(active:boolean):void;
  `);
  const start = `When I call App.submit(active=true) as p
    When I call App.read() as a at p.App.Site.approved
    Then a is App.Version = {"revision":1}`;
  const draft = 'When I call App.read() as d at p.App.Site.draft\nThen d is App.Version = {"revision":1}';
  const save = 'When I call App.save(n=$a.revision) as out at p.App.Site.save';
  const submit = 'Then p is void';
  const both = example(ir, [start, draft, save, submit].join('\n'));
  const early = example(ir, [start, save, draft, submit].join('\n'));
  const full = scores(ir, [both]);
  const flow = full.results.find(r => r.kind === 'replaceSource');
  diagnostic(flow, 'FLOW_ORIGIN');
  assert.equal(flow.after, 'App.Site.draft');
  const late = scores(ir, [early], 'replaceSource').results[0];
  assert.equal(late.reason, 'alternative-unobserved');
  assert.equal(late.status, 'untested');
  assert.equal(late.after, flow.after);
  assert.equal(full.byKind.invertCondition.survived, 1);
  assert.equal(full.byKind.reverseOrder.skipped, 1);
  assert.equal(full.results.find(r => r.kind === 'reverseOrder').reason, 'order-conflict');
});

test('подмена источника группы проверяет доступный исход и сохраняет весь набор вариантов', async t => {
  const ir = await fixture(t, `
    enum Site { source, partial, mirror, save }
    model Busy { revision: int32; }
    model Denied { revision: int32; }
    model Missing { }
    alias Failures = Busy | Denied;
    op read(): Failures | Missing;
    op readOne(): Busy;
    op save(revision: int32): void;
    @call(Site.source, read)
    @call(Site.partial, readOne)
    @call(Site.mirror, read)
    @call(Site.save, save, {after: Site.source})
    @flow(Site.source, Failures, Site.save, save::parameters.revision, {field: "revision"})
    op submit(): void;`);
  const start = `When I call App.submit() as p
    And I call App.read() as source at p.App.Site.source
    Then source is App.Busy = {"revision":1}
    When I call App.readOne() as only at p.App.Site.partial
    Then only is App.Busy = {"revision":1}
    When I call App.read() as mirror at p.App.Site.mirror`;
  const save = 'When I call App.save(revision=$source.revision) as saved at p.App.Site.save';
  const denied = 'Then mirror is App.Denied = {"revision":1}';
  const end = 'Then p is void';
  const check = (...steps: string[]) => scores(ir, [example(ir, [start, ...steps, end].join('\n'))], 'replaceSource').results[0];
  const observed = check(denied, save);
  assert.equal(observed.after, 'App.Site.mirror');
  diagnostic(observed, 'FLOW_ORIGIN');
  for (const unobserved of [check(save, denied), check('Then mirror is App.Missing', save)]) {
    assert.equal(unobserved.after, observed.after);
    assert.equal(unobserved.reason, 'alternative-unobserved');
  }
  const withoutMirror = { ...ir, rules: ir.rules.filter(rule =>
    rule.kind !== 'call' || rule.args[0] !== 'App.Site.mirror') };
  assert.equal(scores(withoutMirror, [], 'replaceSource').results[0].reason, 'no-alternative');
});

test('источник @derive должен быть доступен до вызова преобразователя', async t => {
  const ir = await fixture(t, `
    enum Site { approved, other, parse, save }
    op read(): string;
    op parse(text:string): int32;
    op write(n:int32):void;
    @call(Site.approved,read)
    @call(Site.other,read)
    @call(Site.parse,parse)
    @call(Site.save,write)
    @derive(Site.approved,string,Site.save,write::parameters.n,parse)
    op submit():void;
  `);
  const base = 'When I call App.submit() as p\nWhen I call App.read() as a at p.App.Site.approved';
  const second = 'When I call App.read() as b at p.App.Site.other';
  const map = 'When I call App.parse(text=$a) as n at p.App.Site.parse';
  const consume = 'When I call App.write(n=$n) as out at p.App.Site.save\nThen p is void';
  const report = (order: string[]) => scores(ir, [example(ir, [base, ...order, consume].join('\n'))], 'replaceSource');
  diagnostic(report([second, map]).results[0], 'FLOW_ORIGIN');
  assert.equal(report([map, second]).results[0].reason, 'alternative-unobserved');
});

test('неподходящий тип, другой владелец и заведомо более позднее место не служат источником', async t => {
  const ir = await fixture(t, `
    enum Site { read, save, other, late }
    op read(): string;
    op save(name:string):void;
    op other():int32;
    @call(Site.read,read)
    @call(Site.other,other)
    @call(Site.save,save)
    @call(Site.late,read,{after:Site.save})
    @flow(Site.read,string,Site.save,save::parameters.name)
    op submit():void;
    @call(Site.other,read)
    op otherOwner():void;
  `);
  const report = scores(ir, [], 'replaceSource');
  assert.equal(report.skipped, 1);
  assert.equal(report.total, 0);
  assert.equal(report.results[0].reason, 'no-alternative');
});

test('API проверяет фильтры, лимиты и отсутствие подходящих правил', () => {
  assert.ok(Object.isFrozen(mutationKinds));
  for (const budget of [NaN, -1, 0.1, '1']) {
    assert.throws(() => assessMutations(null, [], { budget }), RangeError);
  }
  for (const kinds of [[], ['removeCall', 'removeCall'], ['bad'], 'changeCount', Array(1)]) {
    assert.throws(() => assessMutations(null, [], { kinds }), TypeError);
  }
  const empty = scores(null, []);
  assert.equal(empty.percent, null);
  assert.equal(empty.total, 0);
  assert.deepEqual(Object.keys(empty.byKind), mutationKinds);
});

test('одинаковый код двух отказов может скрыть нарушение первой предпосылки', async t => {
  const ir = await fixture(t, `
    @requires(#{gt: #[#{path:"arg.a"},0]})
    @requires(#{gt: #[#{path:"arg.b"},0]})
    op one(a:int32,b:int32):void;
  `);
  const reject = (a: number, b: number) => example(ir,
    'When I call App.one(a=' + a + ',b=' + b + ') as result\nThen violation PRECONDITION_FAILED',
    'negative-' + a + '-' + b + '.feature');
  const shared = reject(0, 0);
  const blind = scores(ir, [shared]);
  assert.equal(blind.survived, 1);
  assert.equal(blind.untested, 1);
  assert.equal(blind.detected, 0);
  const isolated = scores(ir, [shared, reject(1, 0), reject(0, 1)]);
  assert.equal(isolated.detected, 2);
  assert.equal(isolated.percent, 100);
  for (const result of isolated.results) diagnostic(result, 'VIOLATION_MISSING');
});
