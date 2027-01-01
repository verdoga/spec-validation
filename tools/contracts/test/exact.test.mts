import test from 'node:test';
import assert from 'node:assert/strict';
import { restoreConditionDag } from '../src/condition-dag.mjs';
import { evaluateCondition as ev, validateCondition } from '../src/conditions.mjs';
import type { ConditionEvaluation } from '../src/expression-run.mjs';
import { observeOccurrences } from '../src/expression-run-dag.mjs';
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

test('Сдвиг десятичной точки и усечение проверяют все цифры исходной строки', () => {
  const decimal = { decimal: x };
  const product = { mul: [decimal, 1000] };
  const truncated = { trunc: [product, 0] };
  for (const digits of [4096, 4097, 12000]) {
    const text = '1.2349' + '9'.repeat(digits - 5);
    const trace: ConditionEvaluation = {};
    assert.equal(ev({ eq: [truncated, 1234] }, { arg: { x: text } }, undefined, trace), true);
    assert.equal(trace.limits, undefined);
    assert.equal(equal(truncated, 1235, { x: text }), false);
    assert.equal(equal(truncated, -1234, { x: '-' + text }), true);
  }
  const tail = '9'.repeat(5000);
  assert.equal(equal({ trunc: [{ mul: [{ literal: 100 }, decimal] }, { literal: 0 }] }, -12, { x: '-0.129' + tail }), true);
  assert.equal(equal({ trunc: [{ mul: [decimal, 1] }, 0] }, -1, { x: '-1.' + tail }), true);
  assert.equal(equal(truncated, 0, { x: '-0.000' + tail }), true);

  for (const value of ['1.' + tail + 'x', '1.' + tail + '\n', '1.' + tail + '９', '01.' + tail, '+1.' + tail, '1' + tail + '.']) {
    const trace: ConditionEvaluation = {};
    assert.equal(ev({ eq: [truncated, 1999] }, { arg: { x: value } }, undefined, trace), null);
    assert.equal(trace.limits, undefined);
  }
  for (const expr of [decimal, product, { trunc: [product, 1] }, { trunc: [{ mul: [decimal, 2] }, 0] }, { round: [product, 0] }]) {
    const trace: ConditionEvaluation = {};
    assert.equal(ev({ eq: [expr, 1999] }, { arg: { x: '1.' + tail } }, undefined, trace), null);
    assert.deepEqual(trace.limits, ['exact-digits']);
  }
  const whole = '9'.repeat(4093);
  assert.equal(equal(truncated, { integer: whole + '876' }, { x: whole + '.876' + tail }), true);
  const trace: ConditionEvaluation = {};
  assert.equal(ev({ eq: [truncated, 0] }, { arg: { x: whole + '9.876' + tail } }, undefined, trace), null);
  assert.deepEqual(trace.limits, ['exact-digits']);
});

test('Предел длины строки при усечении одинаков для литерала и пути', () => {
  const within = '1.234' + '9'.repeat(65_531);
  const cases = [
    { text: within, answer: true, limits: undefined },
    { text: within.slice(0, -1) + 'x', answer: null, limits: undefined },
    { text: within + '9', answer: null, limits: ['value-string-length'] },
    { text: within + 'x', answer: null, limits: ['value-string-length'] },
  ];
  for (const { text, answer, limits } of cases) {
    for (const argument of [text, x]) {
      const expr = { eq: [{ trunc: [{ mul: [{ decimal: argument }, 1000] }, 0] }, 1234] };
      const trace: ConditionEvaluation = {};
      assert.equal(ev(expr, { arg: { x: text } }, undefined, trace), answer);
      assert.deepEqual(trace.limits, limits);
    }
  }

  const product = { mul: [{ decimal: x }, 1000] };
  const ordinary = { eq: [{ add: [product, 0] }, 1234] };
  const truncated = { eq: [{ trunc: [product, 0] }, 1234] };
  const both = { and: [ordinary, truncated] };
  restoreConditionDag(both);
  const trace: ConditionEvaluation = {};
  assert.equal(ev(both, { arg: { x: within + 'x' } }, undefined, trace), null);
  assert.deepEqual(trace.limits, ['value-string-length']);
});

test('Усечение сохраняет вхождения сравнений и пределы общих узлов DAG', () => {
  const decimal = { decimal: { if: [{ gt: [{ path: 'arg.count' }, 0] }, x, '0'] } };
  const product = { mul: [decimal, 1000] };
  const truncated = { eq: [{ trunc: [product, 0] }, 1234] };
  const ordinary = { eq: [{ add: [product, 0] }, 1234] };
  const both = { and: [truncated, truncated, ordinary] };
  restoreConditionDag(both);
  const observations: string[] = [];
  const observer = observeOccurrences({ add() {} }, path => observations.push(path));
  const trace: ConditionEvaluation = {};
  const context = { arg: { count: 1, x: '1.234' + '9'.repeat(5000) } };
  assert.equal(ev(both, context, observer, trace), null);
  assert.deepEqual(trace.limits, ['exact-digits']);
  assert.deepEqual(observations, [
    '$.and[0].eq[0].trunc[0].mul[0].decimal.if[0]', '$.and[0]',
    '$.and[1].eq[0].trunc[0].mul[0].decimal.if[0]', '$.and[1]',
    '$.and[2].eq[0].add[0].mul[0].decimal.if[0]',
  ]);
});

test('Проверка дробного хвоста расходует общий бюджет вычисления', () => {
  const rounded = { trunc: [{ mul: [{ decimal: { path: 'item' } }, 1000] }, 0] };
  const condition = { forAll: [{ path: 'arg.values' }, { eq: [rounded, 1234] }] };
  const text = '1.234' + '9'.repeat(64_000);
  const trace: ConditionEvaluation = {};
  assert.equal(ev(condition, { arg: { values: [text] } }, undefined, trace), true);
  assert.equal(ev(condition, { arg: { values: Array(26).fill(text) } }, undefined, trace), null);
  assert.deepEqual(trace.limits, ['work']);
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
