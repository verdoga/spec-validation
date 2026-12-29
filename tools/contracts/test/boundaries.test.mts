import type { Scenario, Spec } from '../src/index.mjs';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { mkdtemp, writeFile, readFile, copyFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeBoundaries } from '../src/boundaries.mjs';
import { analyzeSpec } from '../src/analysis.mjs';
import { compileSpec } from '../src/compiler.mjs';
import { parseFeature, runScenarios } from '../src/gherkin.mjs';
import { simulate } from '../src/trace.mjs';
import { runValidation } from '../src/index.mjs';

async function fixture(t: TestContext, source: string) {
  const root = await mkdtemp(join(tmpdir(), 'spec-boundaries-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.tsp'), 'import "@spec-validation/contracts"; using Spec; namespace App;\n' + source);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  assert.deepEqual(analyzeSpec(ir).diagnostics.filter(d => d.severity === 'error'), []);
  return ir;
}

function run(ir: Spec, steps: string, file = 'demo.feature') {
  const parsed = parseFeature('Feature: X\nScenario: X\n' + steps, file);
  assert.deepEqual(parsed.diagnostics, []);
  const { scenario, diagnostics } = simulate(ir, parsed.scenarios[0]);
  assert.deepEqual(diagnostics, []);
  return scenario;
}

test('Parcel привязывает вес 10 ровно к той строке, которая исполнила вложенное сравнение', async () => {
  const root = fileURLToPath(new URL('../examples/dispatch/', import.meta.url));
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  const { scenarios } = await runScenarios(ir, { root, features: ['dispatch.feature', 'rejection.feature'] });
  const measure = (subset: readonly Scenario[]) => analyzeBoundaries(ir, subset, { strong: true });
  const report = measure(scenarios);
  assert.equal(report.total, 14);
  assert.equal(report.covered, 8);
  const points = report.points.filter(p => p.threshold === 10);
  assert.deepEqual(points.map(p => p.value), [9, 10, 11]);
  assert.equal(points[1].source.line, 19);
  assert.deepEqual(points[1].evidence, [{ scenario: 'dispatch.feature:19', alias: 'ticket',
    source: { file: 'dispatch.feature', line: 9, column: 5 } }]);
  const weak = measure(scenarios.filter(s => s.id !== 'dispatch.feature:19'));
  assert.ok(weak.missing.includes(points[1].id));
  assert.equal(weak.covered, report.covered - 1);
  assert.equal(measure([]).percent, null);
});

test('В одном сценарии условия связаны с конкретным вызовом, даже при коротком замыкании', async t => {
  const ir = await fixture(t, `
    model Request { n: int32; }
    @requires(#{or: #[#{path:"arg.skip"}, #{ge: #[5, #{path:"arg.request.n"}]}]})
    op accept(skip:boolean, request:Request): void;
  `);
  const both = run(ir, `Given a App.Request {"n":5} as req
When I call App.accept(skip=true,request=$req) as ignored
Then ignored is void
When I call App.accept(skip=false,request={"n":4}) as ordinary
Then ordinary is void`);
  const negative = run(ir, `When I call App.accept(skip=false,request={"n":6}) as rejected
Then violation PRECONDITION_FAILED`, 'no.feature');
  const result = analyzeBoundaries(ir, [both, negative]);
  assert.equal(result.covered, 2);
  assert.deepEqual(result.points.map(p => p.evidence.map(e => e.alias)), [['ordinary'], [], ['rejected']]);
  assert.ok(result.points.every(p => p.operator === 'le' && p.type === 'int32' && p.path === 'arg.request.n'));
  assert.equal(analyzeBoundaries(ir, [run(ir,
    'When I call App.accept(skip=false,request={"n":1}) as far\nThen far is void')]).percent, 0);
});

test('Скалярные ограничения и строгие границы исключают значения вне типа и недостижимые проверки', async t => {
  const ir = await fixture(t, `
    @minValueExclusive(0) scalar Positive extends uint8;
    @requires(#{gt: #[#{path:"arg.n"}, 1]})
    @ensures(#{lt: #[#{path:"arg.n"}, 2.5]})
    op check(@maxValue(3) n:Positive):void;
  `);
  const result = analyzeBoundaries(ir, [
    run(ir, 'When I call App.check(n=1) as bad\nThen violation PRECONDITION_FAILED'),
    run(ir, 'When I call App.check(n=2) as ok\nThen ok is void', 'ok.feature'),
  ]);
  const by = (op: string) => result.points.filter(p => p.operator === op);
  assert.deepEqual(by('minValueExclusive').map(p => p.available), [false, false, true]);
  assert.deepEqual(by('maxValue').map(p => p.available), [true, true, false]);
  assert.deepEqual(by('lt').map(p => p.value), [2, 2.5, 3]);
  assert.deepEqual(by('lt').map(p => p.available), [true, false, true]);
  const gated = await fixture(t, `
    @requires(#{ge: #[#{path:"arg.n"}, 3]})
    @ensures(#{gt: #[#{path:"arg.n"}, 2]}) op doIt(n:int32):void;`);
  assert.deepEqual(analyzeBoundaries(gated).points.filter(p => p.operator === 'gt')
    .map(p => p.reason), ['precondition', 'precondition', undefined]);
});

test('Более поздняя предпосылка не заслоняет фактическую причину отказа первой', async t => {
  const ir = await fixture(t, `
    @requires(#{and: #[#{path:"arg.flag"}, #{gt: #[#{path:"arg.n"}, 1]}]})
    @requires(#{gt: #[#{path:"arg.n"}, 3]})
    op accept(flag:boolean,n:int32):void;`);
  const negative = run(ir, 'When I call App.accept(flag=true,n=1) as bad\nThen violation PRECONDITION_FAILED');
  const points = analyzeBoundaries(ir, [negative]).points;
  const evidence = points.filter(p => p.evidence.length);
  assert.equal(evidence.length, 1);
  assert.equal(evidence[0].rule, negative.rejection.rule);
  assert.equal(evidence[0].value, 1);
});

test('Границы длины считают Unicode, размер массива и явно выполненный count', async t => {
  const ir = await fixture(t, `
    @requires(#{ge: #[#{count: #{path:"arg.rows"}}, 2]})
    op add(@minLength(1) name:string, @maxItems(2) rows:int32[]):void;`);
  const a = run(ir, 'When I call App.add(name="📚",rows=[1,2]) as ok\nThen ok is void');
  const { points } = analyzeBoundaries(ir, [a]);
  assert.deepEqual(points.filter(p => p.evidence.length).map(p => [p.measure, p.value]),
    [['length', 1], ['items', 2], ['items', 2]]);
  assert.ok(points.filter(p => p.value === 3 || p.value === 0).every(p => !p.available));
});

test('Дробные числа имеют ближайших соседей, контексты будущего не получают фиктивного покрытия', async t => {
  const ir = await fixture(t, `
    @requires(#{gt: #[#{path:"arg.amount"}, 0.5]}) op take(amount:float64): void;
    @ensures(#{eventually: #{gt: #[#{path:"arg.amount"}, 1]}}) op watch(amount:int32):void;`);
  const row = run(ir, 'When I call App.take(amount=0.5) as z\nThen violation PRECONDITION_FAILED');
  const result = analyzeBoundaries(ir, [row]);
  assert.equal(result.total, 3);
  assert.equal(result.covered, 1);
  assert.equal(result.status, 'partial');
  assert.ok(result.points[0].value < 0.5 && result.points[2].value > 0.5);
  assert.equal(result.unsupported[0].reason, 'temporal-context');
});

test('Константа integer слева от пути задаёт точные соседние значения и сравнение', async t => {
  const ir = await fixture(t, '@requires(#{le: #[#{integer:"-9007199254740992"}, #{path:"arg.n"}]}) ' +
    'op check(n:integer):void;');
  const negative = run(ir, 'When I call App.check(n={"$integer":"-9007199254740993"}) as bad\n' +
    'Then violation PRECONDITION_FAILED');
  const positive = run(ir, 'When I call App.check(n={"$integer":"-9007199254740992"}) as a\nThen a is void\n' +
    'When I call App.check(n=-9007199254740991) as b\nThen b is void', 'ok.feature');
  const report = analyzeBoundaries(ir, [negative, positive]);
  assert.equal(report.percent, 100);
  assert.deepEqual(report.points.map(p => p.operator), ['ge', 'ge', 'ge']);
  assert.deepEqual(JSON.parse(JSON.stringify(report.points.map(p => p.value))),
    [{ $integer: '-9007199254740993' }, { $integer: '-9007199254740992' }, -9007199254740991]);
  assert.deepEqual(report.points.map(p => p.evidence.map(e => e.alias)), [['bad'], ['a'], ['b']]);
});

test('Для соседа с 4097 цифрами анализ сообщает об ограничении без подстановки приближения', () => {
  const exactBounds = { minValue: '9'.repeat(4096) };
  const operations = [{ id: 'check', parameters: [{ name: 'n', type: 'integer', exactBounds }] }];
  const report = analyzeBoundaries({ operations, types: [], rules: [] });
  assert.equal(report.total, 1);
  assert.equal(report.points[1].value.$integer, exactBounds.minValue);
  assert.equal(report.points[2].value, null);
  assert.deepEqual(report.unsupported.map(p => [p.position, p.reason]), [['above', 'numeric-limit']]);
});

test('Снимки до и после дают отдельные наблюдения с учётом инварианта свойства', async t => {
  const ir = await fixture(t, 'model Reading { @invariant(#{ge: #[#{path:"self"}, 0]}) total:int32; }\n' +
    '@snapshot(Reading) @requires(#{eq: #[#{path:"old.data.total"}, 0]})\n' +
    '@ensures(#{le: #[#{path:"new.data.total"}, 1]}) op change():void;');
  const scenario = run(ir, 'Given snapshot before a = {"total":0}\nWhen I call App.change() as a\n' +
    'Then snapshot after a = {"total":1}\nAnd a is void');
  const report = analyzeBoundaries(ir, [scenario]);
  assert.deepEqual(report.unsupported, []);
  const old = report.points.filter(p => p.path === 'old.data.total');
  const next = report.points.filter(p => p.path === 'new.data.total');
  assert.deepEqual(old.map(p => p.reason), ['invariant', undefined, undefined]);
  assert.deepEqual(old.map(p => p.evidence.length), [0, 1, 0]);
  assert.deepEqual(next.map(p => p.evidence.length), [0, 1, 0]);
});

test('Строгая проверка сценариев Approval различает три контрольных ошибки', async t => {
  const sample = fileURLToPath(new URL('../examples/approval/', import.meta.url));
  const root = await mkdtemp(join(tmpdir(), 'spec-approval-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await copyFile(join(sample, 'main.tsp'), join(root, 'main.tsp'));
  const file = 'approval.feature';
  const original = await readFile(join(sample, file), 'utf8');
  const evaluate = async (text: string) => {
    await writeFile(join(root, file), text);
    return runValidation({ root, skip: ['require-formalization'] });
  };
  const full = await evaluate(original);
  assert.equal(full.ok, true, JSON.stringify(full.diagnostics));
  assert.equal(full.boundaries.covered, 3);
  assert.equal(full.mutations.detected, 12);
  assert.equal(full.minimize.kept.length, 3);
  const weak = await evaluate(original.replace(/^ +\| -1 +\|\r?\n/m, ''));
  assert.deepEqual(weak.diagnostics.map(d => d.code), ['BOUNDARIES_LOW']);
  assert.equal(weak.boundaries.covered, 2);
  for (const [text, code] of [
    [original.replace('amount=$request', 'amount=$estimate'), 'FLOW_ORIGIN'],
    [original.replace(/^ +Когда вызываю Approval.notify.*\n/m, ''), 'CALL_COUNT'],
  ]) {
    const report = await evaluate(text);
    assert.equal(report.ok, false);
    assert.ok(report.diagnostics.some(d => d.code === code));
  }
});
