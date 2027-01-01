import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateCondition as ev, validateCondition } from '../src/conditions.mjs';
import { defaultLimits, withComputeLimits } from '../src/compute-limits.mjs';
import type { ConditionEvaluation } from '../src/expression-run.mjs';
import { stringOps } from '../src/string-ops.mjs';

const x = { path: 'arg.x' };
const equal = (a: unknown, b: unknown, value?: unknown) => ev({ eq: [a, b] }, { arg: { x: value } });

test('Длина, срез и коды считают Unicode без разрыва суррогатных пар', () => {
  const text = 'A😀e\u0301', codes = [65, 128512, 101, 769];
  assert.equal(equal({ length: text }, 4), true);
  assert.equal(equal({ length: text }, 5), false);
  assert.equal(equal({ codePoints: text }, codes), true);
  assert.equal(equal({ fromCodePoints: codes }, text), true);
  assert.equal(equal({ substring: [text, 1, 3] }, '😀e'), true);
  assert.equal(equal({ substring: [text, 4, 4] }, ''), true);
  assert.equal(equal({ concat: ['A', { fromCodePoints: [128512] }, 'e\u0301'] }, text), true);
  assert.equal(equal({ concat: [] }, ''), true);
});

test('Нормализация, регистр и классы одной кодовой точки', () => {
  for (const [value, form, result] of [
    ['e\u0301', 'NFC', 'é'], ['é', 'NFD', 'e\u0301'], ['①', 'NFKC', '1'], ['ﬀ', 'NFKD', 'ff'],
  ]) assert.equal(equal({ normalize: [value, form] }, result), true);
  assert.equal(equal({ upper: 'Straße' }, 'STRASSE'), true);
  assert.equal(equal({ lower: 'ЯБЛОКО' }, 'яблоко'), true);
  for (const [point, category] of [
    ['𐐀', 'L'], ['٩', 'Nd'], [0x2014, 'P'], ['\u0301', 'M'], ['\u00a0', 'White_Space'],
  ]) {
    assert.equal(ev({ unicodeClass: [point, category] }), true);
    assert.equal(ev({ unicodeClass: ['😀', category] }), false);
  }
  assert.equal(ev({ unicodeClass: ['abc', 'L'] }), null);
  assert.equal(ev({ unicodeClass: ['a', '.*'] }), null);
});

test('Бюджет нормализации учитывает непрерывные цепочки знаков после разложения', () => {
  const marks = '\u0315'.repeat(32768) + '\u0300'.repeat(32768);
  assert.equal(equal({ normalize: [x, 'NFC'] }, '', marks), null);
  // U+FF9E относится к Lm, в NFKD разлагается в комбинируемый U+3099.
  assert.equal(equal({ normalize: [x, 'NFKD'] }, '', '\uff9e'.repeat(4096)), null);
  const text = 'x'.repeat(127) + '😀' + 'a\u0301'.repeat(8192);
  assert.equal(equal({ normalize: [x, 'NFC'] }, text.normalize('NFC'), text), true);
});

test('Поиск допускает перекрытия, замена идёт слева направо по буквальному образцу', () => {
  assert.equal(equal({ indexOf: ['😀aba', 'ba'] }, 2), true);
  assert.equal(equal({ indexOf: ['😀aba', 'x'] }, -1), true);
  assert.equal(equal({ positions: ['a😀a😀a', 'a😀a'] }, [0, 2]), true);
  assert.equal(equal({ replace: ['a😀a😀a', 'a😀a', 'X'] }, 'X😀a'), true);
  assert.equal(equal({ replace: ['a.b.c', '.', '$&'] }, 'a$&b$&c'), true);
  assert.equal(equal({ replace: ['abcabc', 'abc', ''] }, ''), true);
});

test('Координаты до и после CRLF, замены ссылки и удаления', () => {
  const expected = { text: '😀\nZ', spans: [
    { sourceStart: 0, sourceEnd: 1, start: 0, end: 1, replaced: false },
    { sourceStart: 1, sourceEnd: 3, start: 1, end: 2, replaced: true },
    { sourceStart: 3, sourceEnd: 4, start: 2, end: 3, replaced: false },
  ] };
  const mapped = { replaceMapped: ['😀\r\nZ', '\r\n', '\n'] };
  assert.equal(equal(mapped, { literal: expected }), true);
  expected.spans[1].sourceEnd = 2;
  assert.equal(equal(mapped, { literal: expected }), false);
  for (const [pattern, replacement, end] of [['&#x1F600;', '😀', 1], ['abc', '', 0]]) {
    const spans = [{ sourceStart: 0, sourceEnd: pattern.length, start: 0, end, replaced: true }];
    assert.equal(equal({ replaceMapped: [pattern, pattern, replacement] },
      { literal: { text: replacement, spans } }), true);
  }
});

test('Форма AST проверяется отдельно от области значений', () => {
  assert.equal(validateCondition({ eq: [{ length: 1 }, 1] })[0].code, 'condition.type');
  assert.equal(validateCondition({ eq: [{ substring: ['abc', 0] }, ''] })[0].code, 'condition.arity');
  for (const expr of [
    { substring: ['abc', -1, 1] }, { substring: ['😀', 0, 2] }, { substring: ['a', 1, 0] },
    { normalize: ['a', 'x'] }, { length: '\ud800' }, { fromCodePoints: [0xdfff] },
    { fromCodePoints: [0x110000] }, { fromCodePoints: [1.5] }, { positions: ['abc', ''] },
    { replace: ['abc', '', 'x'] }, { indexOf: ['abc', ''] },
  ]) assert.equal(equal(expr, null), null, JSON.stringify(expr));
  assert.equal(equal({ concat: x }, 'a1', ['a', 1]), null);
});

test('Ограничены вход, рост строк, массивы и расход бюджета при замене', () => {
  assert.equal(equal({ length: x }, 65_536, 'x'.repeat(65_536)), true);
  assert.equal(equal({ length: x }, 65_537, 'x'.repeat(65_537)), null);
  assert.equal(equal({ replace: [x, 'a', 'y'.repeat(4096)] }, '', 'a'.repeat(5000)), null);
  assert.equal(equal({ upper: x }, '', 'ß'.repeat(40_000)), null);
  assert.equal(equal({ positions: [x, 'a'] }, [], 'a'.repeat(16_385)), null);
  assert.equal(equal({ codePoints: x }, [], 'a'.repeat(16_385)), null);
  const unknown = Symbol();
  let left = 5;
  const context = { unknown, spend: (cost = 1) => (left -= cost) >= 0 };
  assert.equal(stringOps.replaceMapped.run(['aaaaa', 'a', 'b'], context), unknown);
});

test('fromCodePoints проверяет все точки и ограничивает результат в единицах UTF-16', () => {
  const term = { fromCodePoints: x }, trace: ConditionEvaluation = {};
  const verify = (codes: number[], expected: string) => ev({ eq: [term, expected] }, { arg: { x: codes } }, undefined, trace);
  const ascii = Array<number>(65_536).fill(65);
  assert.equal(verify(ascii, 'A'.repeat(ascii.length)), true);
  assert.equal(trace.limits, undefined);
  const astral = Array<number>(32_768).fill(0x1f600);
  assert.equal(verify(astral, '😀'.repeat(astral.length)), true);
  assert.equal(verify([...astral, 65], ''), null);
  assert.deepEqual(trace.limits, ['string-units']);
  assert.equal(verify([...ascii, 65], ''), null);
  assert.deepEqual(trace.limits, ['string-units']);
  ascii[ascii.length - 1] = 0xdfff;
  assert.equal(verify(ascii, ''), null);
  assert.equal(trace.limits, undefined);
});

test('Длинный текст проверяется целиком, даже если условие сравнивает только первую строку', () => {
  const path = (name: string) => ({ path: name });
  const text = path('text');
  const firstLine = { substring: [text, 0, { indexOf: [text, '\n'] }] };
  const points = { map: [{ range: [0, { count: x }] }, 'i', { at: [x, path('i')] }] };
  const condition = { let: ['text', { fromCodePoints: points }, { and: [
    { forAll: [x, { or: [{ eq: [path('item'), 10] }, { and: [
      { ge: [path('item'), 32] }, { le: [path('item'), 126] },
    ] }] }] },
    { eq: [firstLine, path('result')] },
  ] }] };
  const line = 'a'.repeat(16_385), codes = [...Array<number>(line.length).fill(97), 10, 98];
  const trace: ConditionEvaluation = {};
  const verify = (result: string) => ev(condition, { arg: { x: codes }, result }, undefined, trace);
  assert.equal(verify(line), true);
  assert.equal(verify(line + 'a'), false);
  codes[codes.length - 1] = 255;
  assert.equal(verify(line), false);
  assert.equal(trace.limits, undefined);
});

test('Обычный и увеличенный бюджеты вычисления ограничены отдельно от condition-work', () => {
  const trace: ConditionEvaluation = {};
  const range = { eq: [{ count: { range: [0, 75_000] } }, 75_000] };
  const limits = { ...defaultLimits, 'condition-work': 200_000 };
  assert.equal(withComputeLimits(limits, () => ev(range, {}, undefined, trace)), null);
  assert.deepEqual(trace.limits, ['work']);

  const nested = { forAll: [x, 'outer', { forAll: [x, 'inner', { eq: [{ path: 'inner' }, { path: 'outer' }] }] }] };
  const condition = { and: [{ eq: [{ fromCodePoints: x }, 'A'.repeat(1024)] }, nested] };
  assert.equal(ev(condition, { arg: { x: Array<number>(1024).fill(65) } }, undefined, trace), null);
  assert.deepEqual(trace.limits, ['text-work']);
});

test('Увеличенный бюджет учитывает экранированный размер ключей коллекции', () => {
  const key = [{ path: 'text' }, { path: 'item' }];
  const condition = { let: ['text', { fromCodePoints: x }, { uniqueBy: [{ range: [0, 1800] }, key] }] };
  const trace: ConditionEvaluation = {};
  assert.equal(ev(condition, { arg: { x: Array<number>(512).fill(65) } }, undefined, trace), true);
  assert.equal(ev(condition, { arg: { x: Array<number>(65_536).fill(0) } }, undefined, trace), null);
  assert.deepEqual(trace.limits, ['value-key-units']);
});

test('Позиции переводов строк укладываются в предел длинного текста', () => {
  const condition = { eq: [{ count: { positions: [{ fromCodePoints: x }, '\n'] } }, { count: x }] };
  assert.equal(ev(condition, { arg: { x: Array<number>(16_385).fill(10) } }), true);
});

test('Срезы повторных длинных чтений проверяют весь общий префикс', () => {
  const left = { path: 'initial' }, right = x, width = { path: 'width' };
  const samePrefix = { let: ['width', { min: [{ count: left }, { count: right }] },
    { eq: [{ slice: [left, 0, width] }, { slice: [right, 0, width] }] }] };
  const condition = { let: ['initial', x, { always: samePrefix }] };
  const x0 = Array<number>(17_000).fill(65), x1 = [...x0];
  const args = [{ arg: { x: x0 } }, { arg: { x: x1 } }];
  const context = { ...args[0], trace: args };
  assert.equal(ev(condition, context), true);
  x1[x1.length - 1] = 66;
  assert.equal(ev(condition, context), false);
});

test('Линейный поиск совпадает с перебором коротких строк и шаблонов', () => {
  const words = [''];
  for (let i = 0; i < 15; i++) words.push(words[i] + 'a', words[i] + '😀');
  const context = { unknown: Symbol(), spend: () => true };
  for (const text of words) for (const word of words.slice(1)) {
    const points = [...text], size = [...word].length;
    const expected = points.flatMap((_, i) => points.slice(i, i + size).join('') === word ? [i] : []);
    assert.deepEqual(stringOps.positions.run([text, word], context), expected);
    assert.equal(stringOps.replace.run([text, word, 'b'], context), text.replaceAll(word, 'b'));
  }
});
