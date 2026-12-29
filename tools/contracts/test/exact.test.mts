import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateCondition as ev, validateCondition } from '../src/conditions.mjs';
import {
  compareNumbers, exactOps, isNumeric, numberKey, parseInteger, parseIntegerObject, safeInteger,
} from '../src/exact.mjs';

const x = { path: 'arg.x' };
const equal = (a: unknown, b: unknown, arg?: Record<string, unknown>) => ev({ eq: [a, b] }, { arg });
const third = { div: [14, 3] };

test('Остаток доли, среднее и границы сравниваются без округления', () => {
  const m = { path: 'arg.m' }, k = { path: 'arg.k' }, n = { path: 'arg.n' };
  const score = { div: [{ mul: [m, { max: [{ sub: [k, n] }, 0] }] }, k] };
  assert.equal(equal(score, third, { m: 7, k: 3, n: 1 }), true);
  assert.equal(equal(score, 0, { m: 7, k: 3, n: 4 }), true);
  assert.equal(equal(score, 0, { m: 7, k: 3, n: 1 }), false);
  assert.equal(equal(score, 0, { m: 7, k: 0, n: 0 }), null);
  assert.equal(equal({ average: [3, 4, 7] }, third), true);
  assert.equal(equal({ mul: [third, 3] }, 14), true);
  assert.equal(ev({ gt: [third, { decimal: '4.6666666666666667' }] }), false);
  assert.equal(ev({ lt: [4, third] }), true);
  assert.equal(equal({ min: [third, 4, 5] }, 4), true);
  assert.equal(equal({ sum: [0.1, 0.2] }, 0.3), true);
  assert.equal(equal({ sum: [] }, 0), true);
  assert.equal(equal({ mod: [-5.5, 2] }, -1.5), true);
});

test('Усечение секунд до миллисекунд и явное округление половины от нуля', () => {
  const ms = { trunc: [{ mul: [{ decimal: x }, 1000] }, 0] };
  assert.equal(equal(ms, 1234, { x: '1.2349' }), true);
  assert.equal(equal(ms, 1235, { x: '1.2349' }), false);
  assert.equal(equal(ms, -1234, { x: '-1.2349' }), true);
  for (const [value, expected] of [[third, '4.67'], [1.005, '1.01'], [-1.005, '-1.01'], [1, '1.00']]) {
    assert.equal(equal({ fixed: [{ round: [value, 2] }, 2] }, expected), true);
  }
  assert.equal(equal({ fixed: [third, 2] }, '4.67'), null);
  assert.equal(equal({ numberText: third }, '14/3'), true);
  assert.equal(equal({ numberText: { rational: '-6/8' } }, '-0.75'), true);
  assert.equal(equal({ rational: { numberText: third } }, third), true);
  assert.equal(equal({ decimal: '0.0000001' }, 1e-7), true);
});

test('Большие целые, обычные числа и JSON-объекты остаются различимыми', () => {
  const top = '18446744073709551615', previous = '18446744073709551614';
  const big = parseIntegerObject({ $integer: top });
  assert.equal(isNumeric(big), true);
  assert.equal(isNumeric({ $integer: top }), false);
  assert.equal(JSON.stringify(big), '{"$integer":"18446744073709551615"}');
  assert.equal(compareNumbers(big, parseInteger(previous)), 1);
  assert.equal(safeInteger(big), undefined);
  assert.equal(safeInteger(parseInteger('-42')), -42);
  assert.equal(numberKey(big), top + '/1');
  assert.equal(equal(x, { add: [{ integer: previous }, 1] }, { x: big }), true);
  assert.equal(equal(x, { integer: previous }, { x: big }), false);
  assert.equal(equal(x, { integer: top }, { x: { $integer: top } }), false);
  assert.equal(ev({ is: [{ integer: top }, 'number'] }), true);
  assert.equal(ev({ unique: [third, { rational: '28/6' }] }), false);
  assert.equal(ev({ contains: [[{ rational: '3/10' }], 0.3] }), true);
  for (const input of [{ $integer: top, other: 0 }, { $integer: 3 }, { $integer: '10.5' }, {}]) {
    assert.equal(parseIntegerObject(input), undefined);
  }
});

test('Обычные числа за пределами безопасных целых не доказывают равенство или порядок', () => {
  const [a, b] = JSON.parse('[9007199254740992,9007199254740993]');
  assert.equal(compareNumbers(a, b), undefined);
  for (const op of ['eq', 'ne', 'lt', 'le', 'gt', 'ge']) {
    assert.equal(ev({ [op]: [a, b] }), null);
    assert.equal(ev({ [op]: [1, x] }, { arg: { x: -a } }), null);
  }
  assert.equal(equal(Number.MAX_SAFE_INTEGER, { integer: '9007199254740991' }), true);
  assert.equal(ev({ lt: [{ integer: '9007199254740992' }, { integer: '9007199254740993' }] }), true);
});

test('Типы, синтаксис чисел и ошибки вычисления не смешиваются', () => {
  assert.equal(validateCondition({ eq: [{ add: ['1', 2] }, 3] })[0].code, 'condition.type');
  assert.equal(validateCondition({ eq: [{ round: [1] }, 1] })[0].code, 'condition.arity');
  for (const expr of [
    { integer: ' 1' }, { integer: '01' }, { integer: '+1' }, { integer: '1.2' },
    { decimal: '1.' }, { decimal: '1e100' }, { decimal: 'NaN' }, { rational: '3/0' },
    { rational: '1/-1' }, { div: [0, 0] }, { mod: [1, 0] }, { round: [1, -1] },
    { trunc: [1, 0.5] }, { average: [] }, { min: [] }, { max: [] },
  ]) assert.equal(equal(expr, 0), null, JSON.stringify(expr));
  assert.equal(equal({ sum: x }, 1, { x: [1, '0'] }), null);
  assert.equal(equal({ sub: [x, 1] }, 1, { x: 2 ** 53 }), null);
});

test('Ограничены размер входа, рост обеих частей дроби и работа с массивами', () => {
  const large = '9'.repeat(4096);
  assert.equal(equal({ numberText: { integer: large } }, large), true);
  assert.equal(equal({ integer: large + '9' }, 1), null);
  assert.equal(equal({ mul: [{ integer: large }, 10] }, 1), null);
  assert.equal(equal({ div: [{ rational: '1/' + large }, 10] }, 1), null);
  assert.equal(equal({ fixed: [1, 4096] }, ''), null);
  const unknown = Symbol();
  let left = 4;
  const context = { unknown, spend: (cost = 1) => (left -= cost) >= 0 };
  assert.equal(exactOps.sum.run([[1, 2, 3]], context), unknown);
  left = 4;
  assert.equal(exactOps.rational.run(['89/55'], context), unknown);
});
