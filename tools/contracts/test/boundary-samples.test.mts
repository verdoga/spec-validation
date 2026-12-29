import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyzeBoundaries, runValidation } from '../src/index.mjs';

async function check(t: TestContext, code: string, rows?: [number[], string?][]) {
  const root = await mkdtemp(join(tmpdir(), 'boundary-samples-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.tsp'), 'import "@spec-validation/contracts"; using Spec; namespace App;\n' + code);
  if (rows) await writeFile(join(root, 'counts.feature'), 'Feature: Counts\n' + rows.map(([a, failure], i) =>
    'Scenario: Row ' + i + '\nWhen I call App.check(n=' + JSON.stringify(a) + ') as r' + i + '\nThen ' +
    (failure ? 'violation ' + failure : 'r' + i + ' is void') + '\n').join(''));
  const result = await runValidation({ root, stage: 'strong' });
  assert.deepEqual(result.boundaries.unsupported, []);
  return result;
}

const path = '#{path:"arg.n"}', count = '#{count:' + path + '}', variable = '#{path:"v"}';
const op = 'op check(n:int32[]):void;';
const protocol = '@protocol(P.Idle,string,{terminal:[P.Ready]}) enum P {Idle,Ready}\n';
const transition = '@transition(P.Idle,P.Ready,void)\n';

test('Отказ предпосылки и короткое замыкание исключают только недостижимые проверки count', async t => {
  const test = '#{gt:#[' + count + ',2]}';
  for (const first of ['#{ge:#[' + count + ',3]}', '#{let:#["v",' + path + ',#{ge:#[#{count:' + variable + '},3]}]}',
      '#{let:#["v",' + count + ',#{ge:#[' + variable + ',3]}]}']) {
    const result = await check(t, '@requires(' + first + ') @ensures(' + test + ') ' + op,
      [[[1, 2], 'PRECONDITION_FAILED'], [[1, 2, 3]], [[1, 2, 3, 4]]]);
    assert.deepEqual(result.diagnostics, []);
    const { total, covered, points } = result.boundaries;
    assert.deepEqual([covered, total], [4, 4]);
    assert.deepEqual(points.slice(-3).map(p => p.reason), ['precondition', 'precondition', undefined]);
    assert.equal(points[0].evidence[0].alias, 'r0');
  }
  const short = await check(t, '@requires(#{or:#[#{lt:#[' + count + ',3]},' + test + ']}) ' + op,
    [[[1, 2]], [[1, 2, 3]], [[1, 2, 3, 4]]]);
  assert.deepEqual(short.diagnostics.map(d => d.code), ['COVERAGE_LOW']);
  assert.deepEqual([short.boundaries.covered, short.boundaries.total], [4, 4]);
  assert.deepEqual(short.boundaries.points.slice(-3).map(p => p.reason), ['short-circuit', 'short-circuit', undefined]);
});

test('Содержимое массива может открыть ветвь при той же длине', async t => {
  const first = '#{or:#[#{contains:#[' + path + ',7]},#{ge:#[' + count + ',3]}]}';
  const result = await check(t, '@requires(' + first + ') @ensures(#{gt:#[' + count + ',2]}) ' + op,
    [[[7], 'POSTCONDITION_FAILED'], [[1, 2], 'PRECONDITION_FAILED'], [[1, 2, 3]]]);
  const points = result.boundaries.points.slice(-3);
  assert.ok(points.every(p => p.available));
  assert.deepEqual(points.map(p => p.evidence.map(e => e.alias)), [['r0'], [], ['r2']]);
  assert.ok(result.diagnostics.some(d => d.code === 'BOUNDARIES_LOW'));
});

test('Максимальная длина массива проверяется без создания элементов', () => {
  const operations = [{ id: 'check', parameters: [{ name: 'n', type: 'int32[]' }], returns: ['void'] }];
  const size = { count: { path: 'arg.n' } };
  const rules = [
    { id: 'first', owner: 'check', kind: 'requires', args: [{ ge: [size, 0xffffffff] }] },
    { id: 'last', owner: 'check', kind: 'ensures', args: [{ gt: [size, 0xfffffffe] }] },
  ];
  const before = structuredClone(rules);
  const result = analyzeBoundaries({ operations, types: [], rules });
  assert.deepEqual(result.points.slice(-3).map(p => p.reason), ['precondition', 'precondition', undefined]);
  assert.deepEqual(rules, before);
});

test('Поиск передаёт точные пороги, счётчики и локальные имена исходному аргументу', async t => {
  const conditions = [
    '#{ne:#[' + count + ',#{decimal:"9.0"}]}',
    '#{ne:#[#{rational:"18/2"},' + count + ']}',
    '#{let:#["v",' + path + ',#{ne:#[#{count:' + variable + '},9]}]}',
    '#{let:#["v",' + count + ',#{ne:#[' + variable + ',9]}]}',
    '#{let:#["v",' + path + ',#{ne:#[' + variable + ',-9]}]}',
    '#{ne:#[#{path:"arg.n.0"},9]}',
  ];
  const code = conditions.map((c, i) => transition + '@invariant(' + c + ') op check' + i + '(' +
    (i === 4 ? 'n:int32' : i === 5 ? '@minItems(1) n:int32[]' : 'n:int32[]') + '):void;\n').join('');
  const result = await check(t, protocol + code);
  assert.equal(result.ok, false);
  assert.deepEqual(result.reachability.limits, []);
  assert.equal(result.counterexamples.total, conditions.length);
  for (const [i] of conditions.entries()) {
    const name = 'App.check' + i;
    const proof = result.counterexamples.results.find(p => p.steps[0].operation === name);
    assert.equal(proof.code, 'exploration.invariant');
    assert.equal(proof.steps[0].failed, 'INVARIANT_FAILED');
    const n = proof.steps[0].arguments.n;
    if (i < 4) assert.equal(n.length, 9);
    else assert.equal(i === 4 ? n : n[0], i === 4 ? -9 : 9);
    const diagnostic = result.diagnostics.find(d => d.code === proof.code && d.rule?.startsWith(name + '@'));
    assert.deepEqual(diagnostic.source, { file: 'main.tsp', line: 4 + i * 2, column: 1 });
  }
  assert.ok(result.boundaries.points.filter(p => p.operation === 'App.check3').every(p => p.path === 'v'));
});

test('Поиск находит пропуск между переходами для обоих индексов и элемента цикла', async t => {
  for (const index of [0, 1, '*']) {
    const condition = (op: string) => index === '*' ?
      '{' + (op === 'lt' ? 'anyOf' : 'forAll') + ':[{path:"arg.n"},"x",{' + op + ':[{path:"x"},100]}]}' :
      '{' + op + ':[{path:"arg.n.' + index + '"},100]}';
    const result = await check(t, '@minValue(0) @maxValue(200) scalar V extends int32;\n' +
      '@protocol(P.Start,string,{terminal:[P.Low,P.High]}) enum P {Start,Low,High}\n' +
      '@transition(P.Start,P.Low,void,{when:' + condition('lt') + '})\n' +
      '@transition(P.Start,P.High,void,{when:' + condition('gt') + '})\n' +
      'op check(@minItems(2) n:V[]):void;');
    assert.deepEqual(result.reachability.limits, []);
    assert.equal(result.reachability.confirmed, 3);
    const proof = result.counterexamples.results.find(p => p.code === 'exploration.gap');
    const n = proof.steps[0].arguments.n;
    if (index === '*') assert.deepEqual(n, [100, 100]);
    else assert.equal(n[index], 100);
  }
});

test('Ограничения размера и числа сочетаний позиций не превращаются в успех strong', async t => {
  const result = await check(t, protocol + transition +
    '@requires(#{or:#[#{absent:#{path:"arg.n.4294967294"}},#{gt:#[#{path:"arg.n.4294967294"},9]}]}) ' + op);
  assert.equal(result.ok, false);
  assert.ok(result.diagnostics.some(d => d.code === 'STRONG_INCOMPLETE'));
  assert.deepEqual(result.reachability.sampleLimits.map(p => [p.limit, p.path, p.size]),
    [['value-size', 'arg.n', 0xffffffff]]);
  const product = await check(t, protocol + transition +
    '@requires(#{and:#[#{ge:#[#{path:"arg.n.0"},9]},#{ge:#[#{path:"arg.n.1"},19]}]}) ' +
    'op check(@minItems(2) n:int32[]):void;');
  assert.ok(product.diagnostics.some(d => d.code === 'STRONG_INCOMPLETE'));
  assert.deepEqual(product.reachability.limits, ['values']);
  assert.equal(product.reachability.confirmed, 2);
});
