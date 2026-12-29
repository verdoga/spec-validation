import type { ValidationReport } from '../src/index.mjs';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runValidation } from '../src/index.mjs';

async function check(t: TestContext, body: string, feature?: string) {
  const root = await mkdtemp(join(tmpdir(), 'exploration-samples-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.tsp'),
    'import "@spec-validation/contracts"; using Spec; namespace App;\n' + body);
  if (feature) await writeFile(join(root, 'check.feature'), feature);
  const result = await runValidation({ root, strong: true });
  assert.ok(result.reachability.protocols, JSON.stringify(result.diagnostics));
  return result;
}

const protocol = '@protocol(P.Idle,int32,{terminal:[P.Done]}) enum P {Idle,Done}\n';
const transition = '@transition(P.Idle,P.Done,void)\n';
const steps = (result: ValidationReport) => result.reachability.protocols['App.P'].paths['App.P.Done'].steps;

test('поиск по TypeSpec получает строку для шаблона с ограничениями длины и без них', async t => {
  for (const bounds of ['@minLength(4) @maxLength(4)', '', '@minLength(2)']) {
    const result = await check(t, bounds + ' @pattern("^[A-Z0-9]{4}$") scalar Code extends string;\n'
      + protocol + transition + 'op run(id:Code):void;');
    assert.equal(result.reachability.status, 'evaluated');
    assert.equal(result.reachability.attempts, 1);
    assert.match(steps(result)[0].arguments.id, /^[A-Z0-9]{4}$/);
    assert.equal(result.coverage.status, 'not-evaluated');
    assert.equal(result.boundaries.covered, 0);
  }
});

test('для неподдержанного шаблона подходит только значение из принятой трассы', async t => {
  const body = 'model Entry { @pattern("^(?=AB)AB$") code:string; }\n'
    + protocol + transition + 'op run(entry:Entry):void;';
  const scenario = (code: string) => `Feature: Check
    Scenario: Value
      When I call App.run(entry={"code":"${code}"}) as action
      Then action is void
      And state App.P.Done`;
  for (const feature of [undefined, scenario('bad')]) {
    const { reachability, ok } = await check(t, body, feature);
    assert.equal(ok, false);
    assert.equal(reachability.unknown, 1);
    assert.equal(reachability.attempts, 0);
    assert.deepEqual(reachability.limits, ['no-values']);
    const [detail] = reachability.sampleLimits;
    assert.equal(detail.path, 'arg.entry.code');
    assert.equal(detail.reason, 'unsupported-pattern');
    assert.equal(detail.source.file, 'main.tsp');
  }
  const result = await check(t, body, scenario('AB'));
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  assert.equal(result.reachability.attempts, 1);
  assert.deepEqual(result.reachability.sampleLimits, []);
  assert.equal(steps(result)[0].arguments.entry.code, 'AB');
});

test('ограничения параметра сохраняются при выборе строковой ветви объединения', async t => {
  const result = await check(t, protocol + transition + `
    @requires(#{ne:#[#{path:"arg.id"},null]})
    op run(@minLength(4) @maxLength(4) @pattern("^[A-Z]{4}$") id:string | null):void;`);
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  assert.equal(result.reachability.attempts, 2);
  assert.equal(result.reachability.rejected.PRECONDITION_FAILED, 1);
  assert.match(steps(result)[0].arguments.id, /^[A-Z]{4}$/);
});

test('необязательный аргумент проверяется и при отсутствии, и при передаче значения', async t => {
  const fields = [
    '@pattern("^[A-Z]{2}$") id?:string', '@minLength(129) id?:string', '@minItems(9) id?:int32[]',
    'id?:plainDate', 'id?:plainTime', 'id?:utcDateTime', 'id?:offsetDateTime',
    'id?:Record<string>', 'id?:[int32,string]', 'id?:Color.Green',
  ];
  const actions = fields.map((field, i) => transition +
    '@invariant(#{absent:#{path:"arg.id"}}) op run' + i + '(' + field + '):void;');
  const result = await check(t, 'enum Color {Green, Red}\n' + protocol + actions.join('\n'));
  assert.equal(result.ok, false);
  assert.equal(result.reachability.confirmed, 2);
  assert.deepEqual(result.reachability.limits, []);
  assert.equal(result.counterexamples.total, fields.length);
  const values = result.counterexamples.results.map(({ code, steps: [step] }) => {
    assert.equal(code, 'exploration.invariant');
    assert.equal(step.failed, 'INVARIANT_FAILED');
    return step.arguments.id;
  });
  assert.match(values[0], /^[A-Z]{2}$/);
  assert.equal(values[1].length, 129);
  assert.equal(values[2].length, 9);
  assert.equal(values[8].length, 2);
  assert.equal(values[9], 'Green');
});

test('инвариант на девятом элементе массива обнаружен без Gherkin', async t => {
  const result = await check(t, protocol + transition +
    '@invariant(#{ne:#[#{count:#{path:"arg.items"}},9]}) op run(items:int32[]):void;');
  assert.equal(result.ok, false);
  assert.deepEqual(result.boundaries.points.map(p => p.value), [8, 9, 10]);
  assert.deepEqual(result.reachability.limits, []);
  const [proof] = result.counterexamples.results;
  assert.equal(proof.code, 'exploration.invariant');
  assert.equal(proof.steps[0].arguments.items.length, 9);
});

test('отсечение необязательных полей обозначено даже при достижимости всех состояний', async t => {
  const result = await check(t, protocol + transition + `op run(
    @minItems(1000000000) large?:int32[], @minLength(1000000000) long?:string,
    @pattern("^(?=AB)AB$") code?:string
  ):void;`);
  assert.equal(result.ok, false);
  assert.equal(result.reachability.confirmed, 2);
  assert.equal(result.reachability.attempts, 1);
  for (const report of [result.reachability, result.counterexamples]) {
    assert.equal(report.status, 'partial');
    assert.equal(report.truncated, true);
    assert.deepEqual(report.limits, ['value-size', 'no-values']);
    assert.deepEqual(report.sampleLimits.map(x => [x.operation, x.path, x.limit]), [
      ['App.run', 'arg.large', 'value-size'], ['App.run', 'arg.long', 'value-size'],
      ['App.run', 'arg.code', 'no-values'],
    ]);
  }
  assert.ok(result.diagnostics.some(d => d.code === 'STRONG_INCOMPLETE'));
});

test('поиск не перебирает перестановки тридцати независимых автоматов', async t => {
  const body = Array.from({ length: 30 }, (_, i) => `
    @protocol(P${i}.Idle,string,{terminal:[P${i}.Done]}) enum P${i} {Idle,Done}
    @requires(#{inState:"App.P${i}.Idle"})
    @transition(P${i}.Idle,P${i}.Done,void) op run${i}():void;`).join('\n');
  const result = await check(t, body);
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  assert.equal(result.reachability.independent, true);
  assert.equal(result.reachability.confirmed, 60);
  assert.equal(result.reachability.attempts, 30);
});

test('встроенный unknown допускает обычные категории значений JSON', async t => {
  const result = await check(t, protocol + transition + 'op run(value:unknown):void;');
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  assert.equal(result.reachability.attempts, 6);
  assert.deepEqual(result.reachability.rejected, {});
});

test('подсказки ключа учитывают пересечение шаблонов обоих переходов', async t => {
  const digits = '^[0-9]{4}$', letters = '^[A-Z]{4}$';
  const arg = (pattern: string) => pattern ? '@pattern("' + pattern + '") id:string' : 'id:string';
  const pair = (a: string, b: string) => check(t, `
    @protocol(P.Idle,string,{terminal:[P.Done]}) enum P {Idle,Middle,Done}
    @transition(P.Idle,P.Middle,void) op open(${arg(a)}):void;
    @transition(P.Middle,P.Done,void) op close(${arg(b)}):void;`);
  for (const [a, b] of [[digits, ''], ['', digits], ['^A[A-Z]{3}$', '^[A-Z]{3}Z$']]) {
    const result = await pair(a, b);
    assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
    const [open, close] = steps(result);
    assert.equal(open.arguments.id, close.arguments.id);
    assert.match(open.arguments.id, new RegExp(a));
    assert.match(close.arguments.id, new RegExp(b));
  }
  const bad = await pair(digits, letters);
  assert.equal(bad.ok, false);
  assert.equal(bad.reachability.unknown, 1);
  assert.ok(bad.reachability.rejected.SCOPE_MISMATCH);
  assert.equal(bad.counterexamples.total, 0);
});

test('неизвестное условие на всех пробах действия не маскируется другим переходом', async t => {
  const body = protocol + transition +
    '@requires(#{eq:#[#{path:"time"},#{path:"arg.clock"}]}) op run(clock:int32):void;\n'
    + transition + 'op alternative():void;';
  const missing = await check(t, body);
  assert.equal(missing.ok, false);
  assert.equal(missing.reachability.confirmed, 2);
  assert.equal(missing.reachability.unknown, 0);
  assert.equal(missing.counterexamples.total, 0);
  assert.deepEqual(missing.reachability.limits, ['condition-unknown']);
  const [detail] = missing.reachability.sampleLimits;
  assert.equal(detail.operation, 'App.run');
  assert.equal(detail.source.line, 4);
  assert.deepEqual(detail.paths, ['time', 'arg.clock']);
  const known = await check(t, body, `Feature: Clock
    Scenario: Known time
      Given time 1
      When I call App.run(clock=1) as action
      Then action is void
      And state App.P.Done
    Scenario: Other action
      When I call App.alternative() as action
      Then action is void
      And state App.P.Done
    Scenario: Refused
      Given time 2
      When I call App.run(clock=1) as action
      Then violation PRECONDITION_FAILED`);
  assert.equal(known.ok, true, JSON.stringify(known.diagnostics));
  assert.deepEqual(known.reachability.limits, []);
  const mixed = await check(t, protocol + transition +
    '@requires(#{or:#[#{eq:#[#{path:"arg.open"},true]},#{exists:#{path:"time"}}]}) op run(open:boolean):void;');
  assert.equal(mixed.ok, true, JSON.stringify(mixed.diagnostics));
  assert.equal(mixed.reachability.rejected.CONDITION_UNKNOWN, 1);
  assert.equal(mixed.reachability.status, 'evaluated');
  const failed = await check(t, protocol + transition +
    '@requires(#{and:#[#{eq:#[#{path:"arg.open"},true]},#{exists:#{path:"time"}}]}) op run(open:boolean):void;\n'
    + transition + 'op alternative():void;');
  assert.equal(failed.ok, false);
  assert.equal(failed.reachability.rejected.CONDITION_UNKNOWN, 1);
  assert.equal(failed.reachability.rejected.PRECONDITION_FAILED, 1);
  assert.deepEqual(failed.reachability.limits, ['condition-unknown']);
});

test('локальные состояния разных экземпляров протокола не склеиваются', async t => {
  const result = await check(t, `
    @protocol(P.Idle,string,{terminal:[P.Done]}) enum P {Idle,Middle,Done}
    @protocol(Q.Start,string,{terminal:[Q.Ready]}) enum Q {Start,Ready}
    @transition(P.Idle,P.Middle,void) op open(id:string):void;
    @requires(#{contains:#[#["A"],#{path:"arg.id"}]})
    @transition(P.Middle,P.Done,void) op close(id:string):void;
    @transition(Q.Start,Q.Ready,void) op other():void;`);
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  assert.equal(result.reachability.independent, true);
  assert.deepEqual(steps(result).map(x => x.arguments.id), ['A', 'A']);
});

test('чужое состояние и порядок вызовов сохраняют поиск в общем графе', async t => {
  for (const condition of ['#{inState:"App.Q.Ready"}', '#{after:#["App.run","App.prepare"]}']) {
    const body = protocol + `
      @protocol(Q.Start,string,{terminal:[Q.Ready]}) enum Q {Start,Ready}
      @protocol(R.Start,string,{terminal:[R.Ready]}) enum R {Start,Ready}
      @requires(${condition})
      @transition(P.Idle,P.Done,void) op run():void;
      @transition(Q.Start,Q.Ready,void) op prepare():void;
      @transition(R.Start,R.Ready,void) op other():void;`;
    const result = await check(t, body);
    assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
    assert.equal(result.reachability.independent, false);
    assert.deepEqual(steps(result).map(x => x.operation), ['App.prepare', 'App.run']);
    const observed = await check(t, body, `Feature: Check
      Scenario: Two protocols
        When I call App.prepare() as prep
        Then prep is void
        And state App.Q.Ready
        When I call App.run() as action
        Then action is void
        And state App.P.Done`);
    const p = observed.reachability.protocols['App.P'];
    assert.equal(observed.scenarios[0].status, 'passed');
    assert.equal(observed.reachability.independent, false);
    assert.equal(p.paths['App.P.Done'].scenario, observed.scenarios[0].id);
    assert.equal(p.observations['App.P.Done'][0].alias, 'action');
  }
});
