import type { Stage } from '../src/index.mjs';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyzeBoundaries, runValidation } from '../src/index.mjs';

const exact = '@minLength(4) @maxLength(4) @pattern("^[A-Z0-9]{4}$") scalar DocumentId extends string;';
const read = 'op readDoc(id: DocumentId): void;';
const call = (arg: unknown, then = 'Then doc is void') =>
  'Scenario: Check\n  When I call App.readDoc(id=' + JSON.stringify(arg) + ') as doc\n  ' + then + '\n';

async function run(t: TestContext, contract: string, calls?: string, stage: Stage = 'strong') {
  const root = await mkdtemp(join(tmpdir(), 'spec-boundary-domain-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.tsp'), 'import "@spec-validation/contracts"; using Spec; namespace App;\n' + contract);
  if (calls) await writeFile(join(root, 'probe.feature'), 'Feature: IDs\n' + calls);
  return runValidation({ root, stage, requireFormalization: false });
}

test('Строгий режим проверяет ID с форматом, отдельно учитывая Gherkin и генерацию входов', async t => {
  const spec = exact + ' @protocol(P.Start, DocumentId, {terminal:[P.Done]}) enum P { Start, Done }\n' +
    '@transition(P.Start, P.Done, void) ' + read;
  for (const steps of [undefined, call('AB12', 'Then doc is void\n  And state App.P.Done')]) {
    const report = await run(t, spec, steps);
    assert.equal(report.ok, true, JSON.stringify(report.diagnostics));
    assert.equal(report.reachability.confirmed, 2);
    const { points, unsupported, total, covered, percent } = report.boundaries;
    assert.deepEqual(unsupported, []);
    assert.deepEqual(points.map(p => p.value), [3, 4, 5, 3, 4, 5]);
    assert.deepEqual(points.filter(p => p.available).map(p => p.value), [4, 4]);
    assert.ok(points.every(p => p.source.line === 2 && !Object.hasOwn(p, 'witness')));
    assert.equal(total, 2);
    assert.equal(covered, steps ? 2 : 0);
    assert.equal(percent, steps ? 100 : null);
  }
  for (const id of ['AB1', 'abco']) {
    const invalid = await run(t, exact + read, call(id));
    assert.ok(invalid.diagnostics.some(d => d.code === 'TYPE_MISMATCH'));
    assert.equal(invalid.boundaries.covered, 0);
  }
  const rejected = await run(t, exact + '@requires(#{ne: #[#{path:"arg.id"}, "AB12"]}) ' + read,
    call('AB12', 'Then violation PRECONDITION_FAILED'), 'boundaries');
  assert.equal(rejected.scenarios[0].status, 'negative');
  assert.equal(rejected.boundaries.covered, 2);
});

test('Базовый скаляр и параметр с альтернативными форматами дают разрыв длин', async t => {
  const source = '@pattern("^(AB|AB12)$") scalar Base extends string; @minLength(2) scalar DocumentId extends Base;\n' +
    'op readDoc(@maxLength(4) id:DocumentId | null):void;';
  const weak = await run(t, source, call('AB12'));
  assert.deepEqual(weak.diagnostics.map(d => d.code), ['BOUNDARIES_LOW']);
  assert.deepEqual(weak.boundaries.points.filter(p => p.available).map(p => p.value).sort(), [2, 4]);
  assert.ok(weak.boundaries.points.filter(p => p.value === 3).every(p => p.reason === 'outside-pattern'));
  assert.equal(weak.boundaries.covered, 1);
  assert.equal((await run(t, source, call('AB12') + call('AB'))).ok, true);
  const optional = await run(t, source, call(null));
  assert.equal(optional.boundaries.percent, 0);
  assert.deepEqual(optional.boundaries.unsupported, []);
});

test('Несовместимые предки, неизвестная конструкция и синтаксическая ошибка имеют разные коды', async t => {
  for (const spec of [
    '@pattern("^A{5}$") @maxLength(4) scalar DocumentId extends string;',
    '@pattern("^A$") scalar Key extends string; @pattern("^B$") scalar DocumentId extends Key;',
    '@minLength(5) scalar Key extends string; @maxLength(4) scalar DocumentId extends Key;',
  ]) {
    const report = await run(t, spec + read);
    assert.deepEqual(report.diagnostics.map(d => d.code), ['BOUNDARY_EMPTY_DOMAIN']);
    assert.equal(report.diagnostics[0].source.line, 2);
  }
  const unknown = exact.replace('[A-Z0-9]', '(?=A)[A-Z0-9]');
  const uncertain = await run(t, unknown + read);
  assert.deepEqual(uncertain.diagnostics.map(d => d.code), ['STRONG_INCOMPLETE']);
  assert.ok(uncertain.boundaries.unsupported.every(p => p.value === 4 && p.reason === 'unsupported-pattern'));
  assert.equal((await run(t, unknown + read, call('AB12'))).ok, true);
  for (const input of [undefined, call('AB12')]) {
    for (const [source, what] of [
      ['@pattern("[") scalar DocumentId extends string;' + read, 'App.DocumentId'],
      ['op readDoc(@pattern("\\\\q") id:string):void;', 'App.readDoc::parameters.id'],
    ]) {
      const bad = await run(t, source, input);
      const error = bad.diagnostics.find(d => d.code === 'invalid-pattern');
      assert.ok(error.message.includes(what));
      assert.equal(error.source.line, 2);
      assert.equal(bad.boundaries.reason, 'compile-error');
    }
  }
});

test('Массив, кортеж, словарь и совместимая ветвь объекта сохраняют отдельные свидетельства', async t => {
  const source = exact + ' model Item { kind: "a"; id: DocumentId; } model Other { kind: "b"; id: DocumentId; }\n' +
    'model Data { rows:(Item | Other)[]; ids:Record<DocumentId>; entry:[DocumentId,string]; }\n' +
    'op readDoc(id:Data):void;';
  const steps = call({ rows: [{kind:'a',id:'AB12'}, {kind:'a',id:'AB12'}], ids:{key:'AB12'}, entry:['AB12','x'] });
  const result = await run(t, source, steps, 'boundaries');
  assert.deepEqual(result.diagnostics, []);
  const { points, total, covered } = result.boundaries;
  assert.equal(total, 8);
  assert.equal(covered, 6);
  assert.deepEqual(points.filter(p => p.available && !p.evidence.length).map(p => p.path),
    ['arg.id.rows[]<App.Other>.id', 'arg.id.rows[]<App.Other>.id']);
  assert.ok(points.every(p => p.evidence.length <= 1));
  const literal = await run(t, 'op readDoc(@minLength(4) id:"WXYZ" | string):void;', call('AB12'), 'boundaries');
  assert.equal(literal.boundaries.total, 3);
  assert.equal(literal.boundaries.covered, 1);
});

test('Бюджет не расходуется на повторный обход общей модели без ограничений', () => {
  const properties = Array.from({length:16609}, (_, i) => ({name:'tag' + i, type:'string'}));
  const types = [{ id:'Message', kind:'Model', properties }];
  const operations = Array.from({length:792}, (_, i) => ({
    id:'run' + i,
    parameters:Array.from({length:i < 630 ? 5 : 4}, (_, j) => ({name:'arg' + j, type:'Message'})),
  }));
  for (const strong of [true, false]) {
    const report = analyzeBoundaries({types, operations, rules:[]}, [], {strong});
    assert.equal(report.reason, 'no-boundaries');
    assert.deepEqual(report.diagnostics, []);
  }
  properties.at(-1).minLength = 1;
  const last = analyzeBoundaries({types, operations, rules:[]});
  assert.equal(last.reason, 'no-scenarios');
  assert.equal(last.points.length, 3 * 3798);
  assert.equal(last.total, 2 * 3798);
});

test('На 21 формате и 593 операциях сохраняются все 981 граница и реальные наблюдения', async t => {
  const types = Array.from({length:21}, (_, i) =>
    '@pattern("^[A-Z0-9]{4}$") @minLength(4) ' + (i < 14 ? '@maxLength(4) ' : '') +
    'scalar Id' + i + ' extends string;');
  const operations = Array.from({length:593}, (_, i) =>
    'op read' + i + '(id:Id' + (i < 388 ? i % 14 : 14 + i % 7) + '):void;');
  const contract = [...types, ...operations].join('\n');
  const examples = operations.map((_, i) => call('AB12').replace('readDoc', 'read' + i)).join('');
  for (const steps of [undefined, examples]) {
    const report = await run(t, contract, steps, 'boundaries');
    assert.deepEqual(report.diagnostics, []);
    assert.equal(report.boundaries.total, 981);
    assert.equal(report.boundaries.covered, steps ? 981 : 0);
    assert.equal(report.boundaries.percent, steps ? 100 : null);
    assert.equal(report.scenarios.length, steps ? 593 : 0);
  }
});

test('Превышение глубины одного пути не обрывает анализ других параметров и операций', () => {
  const types = Array.from({length:34}, (_, i) => ({
    id:'M' + i, kind:'Model', properties:[i === 33
      ? {name:'s', type:'string', minLength:2} : {name:'next', type:'M' + (i + 1)}],
  }));
  const operations = [
    {id:'deep', parameters:[{name:'m', type:'M0'}]},
    {id:'easy', parameters:[{name:'n', type:'int32', minValue:4}]},
  ];
  const result = analyzeBoundaries({types, operations, rules:[]}, [], { strong:true });
  assert.equal(result.reason, 'limit');
  assert.deepEqual(result.diagnostics.map(d => d.code), ['BOUNDARIES_LIMIT']);
  assert.deepEqual(result.points.map(p => p.value), [3, 4, 5]);
});

test('Максимальный размер 0 исключает элемент, включая наследника массива и nullable', async t => {
  const inherited = '@maxItems(0) model Empty is Array<DocumentId>; model Child extends Empty {} ' +
    'op readDoc(id:Child):void;';
  for (const spec of [
    'op readDoc(@maxItems(0) id:DocumentId[]):void;',
    'op readDoc(@maxItems(0) id:DocumentId[] | null):void;',
    inherited,
  ]) {
    const report = await run(t, exact + spec, call([]));
    assert.deepEqual(report.diagnostics, []);
    assert.equal(report.boundaries.total, 1);
    assert.equal(report.boundaries.covered, 1);
    assert.ok(report.boundaries.points.every(p => p.measure === 'items'));
  }
  const bad = await run(t, exact + inherited, call(['AB12']));
  assert.ok(bad.diagnostics.some(d => d.code === 'TYPE_MISMATCH' && d.message.includes('maxItems=0')));
  const unconstrained = exact + 'op readDoc(id:DocumentId[]):void;';
  const empty = await run(t, unconstrained, call([]));
  assert.deepEqual(empty.diagnostics.map(d => d.code), ['BOUNDARIES_LOW']);
  assert.equal(empty.boundaries.total, 2);
  assert.equal((await run(t, unconstrained, call(['AB12']))).boundaries.covered, 2);
});

test('Строгий режим различает два последних uint64 и требует оба свидетельства', async t => {
  const contract = '@minValue(18446744073709551614) @maxValue(18446744073709551615) ' +
    'scalar DocumentId extends uint64;' + read;
  const first = { $integer: '18446744073709551614' }, last = { $integer: '18446744073709551615' };
  const both = await run(t, contract, call(first) + call(last).replace('Scenario: Check', 'Scenario: Last'));
  assert.equal(both.ok, true, JSON.stringify(both.diagnostics));
  const report = JSON.parse(JSON.stringify(both.boundaries));
  assert.equal(report.percent, 100);
  assert.equal(report.total, 4);
  assert.deepEqual(report.unsupported, []);
  assert.deepEqual(report.points.map(p => p.threshold), [first, first, first, last, last, last]);
  assert.deepEqual(report.points.map(p => p.value),
    [{ $integer: '18446744073709551613' }, first, last, first, last, { $integer: '18446744073709551616' }]);
  assert.deepEqual(report.points.map(p => p.available), [false, true, true, true, true, false]);
  assert.notEqual(report.points[1].evidence[0].scenario, report.points[2].evidence[0].scenario);
  const missing = await run(t, contract, call(first));
  assert.deepEqual(missing.diagnostics.map(d => d.code), ['BOUNDARIES_LOW']);
  assert.equal(missing.boundaries.covered, 2);
  assert.deepEqual(missing.boundaries.missing, [report.points[2].id, report.points[4].id]);
  assert.ok(report.points.every(p => p.id.includes(p.threshold.$integer)));
});

test('Пустой целочисленный диапазон и точный сосед за пределом безопасных чисел JS', async t => {
  for (const declaration of [
    '@minValueExclusive(255) scalar DocumentId extends uint8;',
    '@maxValueExclusive(-128) scalar DocumentId extends int8;',
    '@maxValueExclusive(0) scalar DocumentId extends uint64;',
    '@minValueExclusive(18446744073709551615) scalar DocumentId extends uint64;',
    '@maxValueExclusive(-9223372036854775808) scalar DocumentId extends int64;',
  ]) {
    const result = await run(t, declaration + read);
    assert.deepEqual(result.diagnostics.map(d => d.code), ['BOUNDARY_EMPTY_DOMAIN']);
  }
  const next = { $integer: '9007199254740992' };
  const large = await run(t, '@minValueExclusive(9007199254740991) scalar DocumentId extends int64;' + read, call(next));
  assert.deepEqual(large.diagnostics, []);
  assert.deepEqual(large.boundaries.unsupported, []);
  assert.equal(large.boundaries.covered, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(large.boundaries.points.map(p => p.value))),
    [9007199254740990, 9007199254740991, next]);
  const last = await run(t, '@minValue(255) scalar DocumentId extends uint8;' + read, call(255));
  assert.equal(last.ok, true);
  assert.equal(last.boundaries.covered, 1);
});
