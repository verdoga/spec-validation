import type { Spec } from '../src/index.mjs';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  analyzeImpact, analyzeSpec, compileSpec, evaluateCondition, parseFeature,
  runValidation, simulate, validateCondition,
} from '@spec-validation/contracts';

const prelude = 'import "@spec-validation/contracts"; using Spec; namespace App;\n';
const feature = 'Feature: Time\n Scenario: Tick\n';
async function fixture(t: TestContext, source: string, steps?: string) {
  const root = await mkdtemp(join(tmpdir(), 'spec-timing-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.tsp'), prelude + source);
  if (steps) await writeFile(join(root, 'time.feature'), feature + steps);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  return { root, ir };
}

function check(ir: Spec, steps?: string, code?: string) {
  const parsed = parseFeature(steps.startsWith('#') ? steps : feature + steps);
  assert.deepEqual(parsed.diagnostics, []);
  const { diagnostics, scenario, graph } = simulate(ir, parsed.scenarios[0]);
  assert.deepEqual(diagnostics.map(d => d.code), code ? [code] : [], steps);
  assert.equal(scenario.status, code === 'CONDITION_UNKNOWN' ? 'unknown' :
    code ? 'invalid' : steps.includes('Then violation') ? 'negative' : 'passed');
  if (code) assert.ok(Object.values(scenario.hits).every(entries => !entries.length));
  return { scenario, graph };
}

const source = `
  @scheduled(#{path: "arg.period"})
  @timeout(#{add: #[#{path: "arg.period"}, 2]})
  @retry(#{count: #{path: "arg.slots"}})
  op tick(period: int32, slots: string[]): void;`;
const tick = `Given time 25
When I call App.tick(period=5, slots=["a","b"]) as x
Then timing x = {"scheduledFrom":20,"duration":7,"retries":1}`;

test('Период, предел и повторы вычисляются для каждого вызова и связаны с наблюдениями', async t => {
  const next = `Given time 31
When I call App.tick(period=6, slots=["x"]) as b
Then timing b = {"duration":8,"retries":0,"scheduledFrom":25}`;
  const { root, ir } = await fixture(t, source, tick + '\n' + next);
  const result = await runValidation({ root, stage: 'coverage', graphs: true, requireFormalization: true });
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.formalization.operations.covered, 1);
  assert.equal(result.coverage.conditions.covered, 3);
  assert.equal(result.coverage.conditions.total, 3);
  assert.equal(result.coverage.branches.total, 0);
  const edges = result.graphs.scenarios.edges.filter(e => e.attributes.kind === 'timeout');
  assert.deepEqual(edges.map(e => [e.attributes.value, e.attributes.limit]), [[7, 7], [8, 8]]);
  const timeout = ir.rules.find(r => r.kind === 'timeout');
  assert.ok(edges.every(e => e.attributes.rule === timeout.id));
  const path = 'App.tick::parameters.period';
  assert.ok(result.graphs.data.edges.some(e => e.source === path && e.target === timeout.id));
  const impact = analyzeImpact(ir, { scenarios: result.scenarios, targets: [path] });
  assert.ok(impact.results[0].conditions.includes(timeout.id));
  assert.deepEqual(impact.rules.find(r => r.id === timeout.id).evidence, ['time.feature:2']);
  check(ir, tick.replace('"retries":1', '"retries":2'));
  check(ir, tick.replace('duration":7', 'duration":0'));
  check(ir, tick.replace('Given time 25\n', ''), 'CONDITION_UNKNOWN');
  check(ir, tick.replace(',"duration":7', ''), 'CONDITION_UNKNOWN');
  check(ir, tick.split('Then')[0] + 'Then x is void', 'CONDITION_UNKNOWN');
  for (const [from, to, code] of [
    ['"scheduledFrom":20', '"scheduledFrom":19', 'SCHEDULE_MISMATCH'],
    ['"duration":7', '"duration":8', 'TIMEOUT_EXCEEDED'],
    ['"retries":1', '"retries":3', 'RETRY_EXCEEDED'],
  ]) {
    const bad = tick.replace(from, to);
    check(ir, bad, code);
    const rejected = check(ir, bad + '\nThen violation ' + code);
    assert.deepEqual(rejected.scenario.hits.conditions, [rejected.scenario.rejection.rule]);
    assert.deepEqual(rejected.scenario.hits.operations, []);
    check(ir, bad + '\nThen violation PRECONDITION_FAILED', code);
    check(ir, tick + '\nThen violation ' + code, 'VIOLATION_MISSING');
  }
  check(ir, tick.replace('duration":7', 'duration":8').replace(',"retries":1', '') +
    '\nThen violation TIMEOUT_EXCEEDED', 'CONDITION_UNKNOWN');
  check(ir, tick.replace('["a","b"]', '[]'), 'INVALID_TIMING_LIMIT');
  check(ir, tick.replace('period=5', 'period=2147483647'), 'INVALID_TIMING_LIMIT');
  check(ir, tick.replace('period=5', 'period=0'), 'INVALID_TIMING_LIMIT');
});

test('Тип выражения, статический диапазон и пути проверяются без файлов Gherkin', async t => {
  const { root } = await fixture(t, `
    @timeout(#{path:"arg.label"}) op badType(label:string):void;
    @retry(#{add:#[#{path:"arg.bad"},2]}) op badPath():void;
    @scheduled(#{div:#[3,2]}) op fraction():void;
    @scheduled(#{sub:#[1,1]}) op zero():void;
    @retry(#{div:#[1,0]}) op division():void;
    @timeout(#{mul:#[2147483647,2]}) op overflow():void;
    @timeout(#{path:"event"}) op eventType():void;
    @ensures(#{withinEach:#["App.badPath","App.missing",2]}) op badEvent():void;
    @ensures(#{before:#["App.badPath","App.zero",0]}) op badIndex():void;
    @ensures(#{after:#["App.badPath","App.zero",#{path:"arg.s"}]}) op badNumber(s:string):void;
    @timeout(#{path:"arg.n"}) op valid(n:int32):void;`);
  const result = await runValidation({ root, stage: 'formalization' });
  assert.equal(result.ok, false);
  assert.deepEqual(result.diagnostics.map(d => [d.rule?.split('@')[0], d.code]), [
    ['App.badType', 'condition.type'], ['App.badPath', 'condition.path'],
    ['App.fraction', 'rule.argument'], ['App.zero', 'rule.argument'],
    ['App.division', 'rule.argument'], ['App.overflow', 'rule.argument'],
    ['App.eventType', 'condition.type'], ['App.badEvent', 'condition.event'],
    ['App.badIndex', 'condition.type'], ['App.badNumber', 'condition.type'],
  ]);
  assert.deepEqual(result.formalization.operations.evidence.map(e => e.id), ['App.valid']);
});

test('Неизвестные операнды и результат вычисления вне области', async t => {
  const { ir } = await fixture(t, `
    @timeout(#{div:#[#{path:"arg.n"},2]}) op split(n?:int32):void;
    @retry(#{path:"result.count"}) op run(): {count:int32};
    op other():void;`);
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);
  const steps = 'When I call App.split(n=6) as x\nThen timing x = {"duration":3}';
  check(ir, steps);
  check(ir, steps.replace('n=6', 'n=5'), 'INVALID_TIMING_LIMIT');
  check(ir, steps.replace('n=6', ''), 'CONDITION_UNKNOWN');
  check(ir, steps.replace('split(n=6)', 'other()'), 'UNRELATED_TIMING');
  check(ir, 'When I call App.run() as x\nThen timing x = {"retries":2}', 'CONDITION_UNKNOWN');
  check(ir, steps.replace('duration', 'retries'), 'UNRELATED_TIMING');
  check(ir, steps.replace('n=6', 'n=-2') + '\nThen violation INVALID_TIMING_LIMIT', 'INVALID_TIMING_LIMIT');
});

test('Константы совместимы со старыми трассами в strong, явное русское наблюдение проверяется', async t => {
  const { root, ir } = await fixture(t, '@timeout(7) @retry(1) @scheduled(3) op tick():void;',
    'When I call App.tick() as x\nThen x is void');
  const result = await runValidation({ root, skip: ['require-formalization'] });
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.coverage.conditions.total, 0);
  const ru = `# language: ru
Функция: Таймер
 Сценарий: Повтор
 Дано время 5
 Когда вызываю App.tick() как x
 Тогда время вызова x = {"duration":7,"scheduledFrom":2,"retries":1}`;
  check(ir, ru);
  check(ir, ru.replace('duration":7', 'duration":8'), 'TIMEOUT_EXCEEDED');
  check(ir, ru.replace(',"retries":1', ''), 'CONDITION_UNKNOWN');
});

test('Словарь не допускает повторы, неизвестные вызовы и испорченные измерения', () => {
  const step = 'Then timing x = {"duration":10}';
  for (const [suffix, code] of [
    [step + '\n' + step, 'DUPLICATE_TIMING'], [step.replace(' x ', ' y '), 'UNKNOWN_CALL'],
    [step.replace('duration', 'period'), 'GHERKIN_STEP'], [step.replace('10', '-1'), 'GHERKIN_STEP'],
    [step.replace('10', '1.5'), 'GHERKIN_STEP'], [step.replace('10', '9007199254740992'), 'GHERKIN_STEP'],
    [step.replace('10', '10,"duration":11'), 'GHERKIN_STEP'], ['Then timing x = {}', 'GHERKIN_STEP'],
    [step + '\nWhen I call App.tick() as y\n' + step + '\nThen violation TIMEOUT_EXCEEDED', 'DUPLICATE_TIMING'],
  ]) {
    const result = parseFeature(feature + 'When I call App.tick() as x\nThen x is void\n' + suffix);
    assert.equal(result.diagnostics[0]?.code, code, suffix);
  }
});

test('Порядок в TypeSpec со вторым вхождением, двумя номерами и всеми парами', async t => {
  const { ir } = await fixture(t, `
    op start():void;
    op stop():void;
    @ensures(#{before:#["App.start","App.stop",#{path:"arg.which"}]})
    @ensures(#{after:#["App.start","App.stop",2,1]})
    @ensures(#{within:#["App.start","App.stop",4,1,2]})
    @ensures(#{beforeEach:#["App.start","App.stop"]})
    @ensures(#{afterEach:#["App.stop","App.start"]})
    @ensures(#{withinEach:#["App.start","App.stop",#{path:"arg.limit"}]})
    op check(which:int32,limit:int32):void;`);
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);
  const steps = `Given time 20
When I call App.start() as a
Then a is void
Given time 21
When I call App.stop() as b
Then b is void
Given time 22
When I call App.start() as c
Then c is void
Given time 24
When I call App.stop() as d
Then d is void
When I call App.check(which=2,limit=2) as z
Then z is void`;
  const { scenario } = check(ir, steps);
  assert.equal(scenario.hits.conditions.length, 6);
  check(ir, steps.replace('which=2', 'which=0'), 'CONDITION_UNKNOWN');
  check(ir, steps.replace('which=2', 'which=3'), 'POSTCONDITION_FAILED');
  check(ir, steps.replace('limit=2', 'limit=1'), 'POSTCONDITION_FAILED');
  check(ir, steps.replace('time 22', 'time 21').replace('Then z is void', 'Then violation POSTCONDITION_FAILED'));
  check(ir, steps.replace('Given time 22\n', ''), 'CONDITION_UNKNOWN');
  check(ir, steps.replace('App.start() as c', 'App.stop() as c')
    .replace('App.stop() as d', 'App.start() as d'), 'POSTCONDITION_FAILED');
  const impact = analyzeImpact(ir, { scenarios: [scenario], targets: ['App.stop'] });
  assert.ok(impact.results[0].indirect.includes('App.check'));
});

test('Парная семантика на префиксе и полной трассе, пропуски меток и явные ошибки', () => {
  const trace = [{event:'A', time:1}, {event:'B', time:3}, {event:'A', time:5}, {event:'B', time:9}];
  const check = (expr: unknown, t = trace, complete = true) => evaluateCondition(expr, { trace: t, complete });
  const all = {withinEach:['A','B',4]};
  assert.equal(check({before:['A','A',1,2]}), true);
  assert.equal(check({after:['A','A',1,2]}), false);
  assert.equal(check({within:['A','B',2]}), true);
  assert.equal(check({within:['A','B',2,2]}), false);
  assert.equal(check(all), true);
  assert.equal(check(all, trace, false), null);
  assert.equal(check(all, [], true), false);
  assert.equal(check(all, trace.slice(0, 3)), false);
  assert.equal(check(all, trace.slice(0, 3), false), null);
  assert.equal(check(all, trace.slice(1), false), false);
  assert.equal(check({beforeEach:['B','A']}, trace, false), false);
  assert.equal(check({afterEach:['A','B']}), false);
  assert.equal(check({withinEach:['A','B',3]}, trace, false), false);
  assert.equal(check({before:['A','B',3]}, trace, false), null);
  trace[0].time = undefined;
  assert.equal(check(all), null);
  assert.equal(check({withinEach:['A','B',3]}), false);
  assert.equal(check({beforeEach:['A','B']}), true);
  for (const [expr, code] of [
    [{before:['A','B',0]}, 'type'], [{after:['A','B',1,1.5]}, 'type'],
    [{within:['A','B',3,'2']}, 'type'], [{withinEach:['A','B',-1]}, 'type'],
    [{beforeEach:['A','B',1]}, 'arity'], [{after:['A','B',1,2,3]}, 'arity'],
  ]) assert.equal(validateCondition(expr)[0]?.code, 'condition.' + code);
  assert.equal(validateCondition(all, { valueOnly: true })[0].code, 'condition.path');
});

test('Длинная трасса индексируется один раз, глубина и затраты ограничены', () => {
  const size = 8000;
  let events = 0, times = 0;
  const trace = Array.from({length:size}, (_, i) => ({
    get event() { events++; return i % 2 ? 'b' : 'a'; },
    get time() { times++; return i; },
  }));
  const body = {withinEach:['a','b',1]};
  assert.equal(evaluateCondition({always:body}, {trace}), true);
  // Контекст always читает по одному полю в каждой позиции, ещё один
  // проход нужен для индекса событий и расчёта всех интервалов.
  assert.ok(events <= 2 * size && times <= 2 * size, JSON.stringify({events, times}));
  assert.equal(evaluateCondition(body, {trace:new Array(100001)}), null);
  let index = 2;
  for (let i=0; i<10000; i++) index = { add: [index, 1] };
  assert.equal(validateCondition({before:['a','b',index]})[0].code, 'condition.limit');
});

test('Повторная проверка каждой пары на каждом вызове в одной длинной трассе', t => {
  const ir = { types: [], operations: ['a','b'].map(id => ({ id, parameters: [], returns:['void'] })),
    rules: [{ id:'rule', kind:'ensures', owner:'a', args:[{ withinEach:['a','b',1] }] }] };
  const steps = [];
  for (let i = 0; i < 6000; i++) {
    steps.push({ action:'time', time:i }, { action:'call', alias:'c'+i, op:i % 2 ? 'b' : 'a',
      parameters: [], expected:{type:'void'} });
  }
  const start = performance.now();
  const result = simulate(ir, { id:'repeats', steps });
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.scenario.hits.conditions.length, 3000);
  t.diagnostic('6000 вызовов, 3000 проверок всех пар, ' + Math.round(performance.now()-start) + ' мс');
});

test('отрицательный сценарий не скрывает пропущенное измерение и ошибку предела', async t => {
  const { ir } = await fixture(t, `
    @retry(#{path:"arg.t"})
    @requires(#{ge:#[#{path:"arg.n"},0]})
    @ensures(#{gt:#[#{path:"arg.n"},0]})
    op end(n:int32,t:int32):void;`);
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);
  const call = (n: number, limit: number, retries?: number, code?: string) => 'When I call App.end(n=' + n + ',t=' + limit + ') as x\n' +
    (retries === undefined ? '' : 'Then timing x = {"retries":' + retries + '}\n') +
    (code ? 'Then violation ' + code : 'Then x is void');
  check(ir, call(1, 5, 5));
  const post = 'POSTCONDITION_FAILED', pre = 'PRECONDITION_FAILED';
  check(ir, call(0, 5, 5, post));
  check(ir, call(0, 0, undefined, post), 'INVALID_TIMING_LIMIT');
  check(ir, call(0, 5, undefined, post), 'CONDITION_UNKNOWN');
  check(ir, call(0, 0, 77, post), 'INVALID_TIMING_LIMIT');
  check(ir, call(0, 5, 77, post), 'RETRY_EXCEEDED');
  check(ir, call(0, 5, 77, 'RETRY_EXCEEDED'), post);
  check(ir, call(-1, 5, undefined, pre));
  check(ir, call(-1, 5, 2, pre));
  check(ir, call(-1, 0, 77, pre), 'INVALID_TIMING_LIMIT');
  check(ir, call(-1, 5, 77, pre), 'RETRY_EXCEEDED');
});

test('интервал within и withinEach проверяется одинаково для чисел и literal', async t => {
  const { ir } = await fixture(t, `
    op run():void;
    @ensures(#{within:#["App.run","App.end",#{literal:-1}]})
    @ensures(#{withinEach:#["App.run","App.end",#{literal:-1}]})
    op end():void;`);
  assert.deepEqual(analyzeSpec(ir).diagnostics.map(d => d.code), ['condition.type', 'condition.type']);
  for (const op of ['within', 'withinEach']) {
    for (const n of [-1, { literal: -1 }]) {
      assert.equal(validateCondition({ [op]: ['start','end',n] })[0]?.code, 'condition.type');
    }
    for (const n of [0, { literal: 0 }, { literal: 1 }]) {
      const expr = { [op]: ['start','end',n] };
      assert.deepEqual(validateCondition(expr), []);
      assert.equal(evaluateCondition(expr, { trace: [{event:'start',time:4},{event:'end',time:4}] }), true);
    }
  }
});
