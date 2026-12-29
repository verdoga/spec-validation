import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyzeBoundaries, runValidation } from '../src/index.mjs';

async function check(t: TestContext, code: string, values: unknown[] = []) {
  const root = await mkdtemp(join(tmpdir(), 'boundary-domains-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.tsp'), 'import "@spec-validation/contracts"; using Spec; namespace App;\n' + code);
  if (values.length) await writeFile(join(root, 'calls.feature'), 'Feature: Domains\n' + values.map((value, i) =>
    'Scenario: Row ' + i + '\nWhen I call App.check(n=' + JSON.stringify(value) + ') as r\nThen r is void\n').join(''));
  return runValidation({ root, stage: 'strong', requireFormalization: false });
}

test('Декоратор поля может исключить отдельный литерал из объединения', async t => {
  for (const [parameter, values, total] of [
    ['@minLength(2) n:"A" | string', ['BB', 'BBB'], 2],
    ['@minValue(3) n:1 | int32', [3, 4], 2],
    ['@pattern("^B+$") n:"A" | string', ['BB', 'BBB'], 0],
  ] as const) {
    const result = await check(t, 'op check(' + parameter + '):void;', [...values]);
    assert.deepEqual(result.diagnostics, []);
    assert.deepEqual(result.boundaries.unsupported, []);
    assert.deepEqual([result.boundaries.covered, result.boundaries.total], [total, total]);
    assert.ok(result.boundaries.points.filter(p => /<("A"|1)>/.test(p.path)).every(p => p.reason === 'outside-type'));
  }
});

test('Для вложенного объединения учитываются и ветвь без порогов, и полное исключение всех листьев', () => {
  const source = { file: 'limits.tsp', line: 4, column: 7 };
  const types = [
    { id: 'Short', kind: 'Union', variants: ['"A"', '"B"'] },
    { id: 'Either', kind: 'Union', variants: ['Short', 'string'] },
    { id: 'None', kind: 'Union', variants: ['Short', '"C"'] },
  ];
  const operations = ['Either', 'None'].map(type => ({
    id: 'check' + type, parameters: [{ name: 'n', type, pattern: '^Z$', source }], returns: ['void'],
  }));
  const result = analyzeBoundaries({ types, operations, rules: [] });
  assert.deepEqual(result.unsupported, []);
  assert.equal(result.diagnostics.length, 3);
  for (const d of result.diagnostics) {
    assert.equal(d.code, 'BOUNDARY_EMPTY_DOMAIN');
    assert.deepEqual(d.source, source);
    assert.match(d.message, /checkNone arg\.n/);
  }
});

test('Независимое противоречие скаляра остаётся ошибкой внутри допустимого объединения', async t => {
  const result = await check(t, '@minValueExclusive(255) scalar Broken extends uint8;\n' +
    'op check(@minValue(3) n:Broken | int32):void;', [3, 4]);
  assert.deepEqual(result.diagnostics.map(d => d.code), ['BOUNDARY_EMPTY_DOMAIN']);
  assert.equal(result.diagnostics[0].source.line, 2);
  assert.match(result.diagnostics[0].message, /arg\.n<App\.Broken>/);
});

test('Значения за пределом анализа длины дают явное ограничение, исключённый типом сосед не требуется', async t => {
  for (const [type, measure, bound] of [['string', 'length', 'Length'], ['int32[]', 'items', 'Items']]) {
    const result = await check(t, 'op check(@min' + bound + '(4294967296) n:' + type + '):void;');
    assert.equal(result.ok, false);
    assert.deepEqual(result.diagnostics.map(d => d.code), ['STRONG_INCOMPLETE']);
    assert.equal(result.boundaries.reason, 'unsupported');
    assert.deepEqual(result.boundaries.unsupported.map(p => [p.measure, p.position, p.reason, p.source.line]),
      [[measure, 'at', 'size-limit', 2], [measure, 'above', 'size-limit', 2]]);
    const capped = await check(t, 'op check(@max' + bound + '(4294967295) n:' + type + '):void;');
    assert.deepEqual(capped.diagnostics, []);
    assert.deepEqual(capped.boundaries.unsupported, []);
    assert.equal(capped.boundaries.points[2].reason, 'outside-type');
  }
});
