import assert from 'node:assert/strict';
import test from 'node:test';
import {
  evaluateCondition, evaluateExpression, validateCondition, validateExpression,
} from '../src/conditions.mjs';

const define = (params: unknown[], call: unknown[], body: unknown = false) =>
  ({ define: [{ name: 'f', params, body }, { call }] });

function reject(expr: unknown, code: string, path = '$') {
  const diagnostics = validateExpression(expr);
  assert.deepEqual(diagnostics.map(d => [d.code, d.path]), [[code, path]]);
  assert.deepEqual(validateCondition(expr), diagnostics);
  const message = [code, path, diagnostics[0].message].join(' ');
  for (const evaluate of [evaluateExpression, evaluateCondition]) {
    assert.throws(() => evaluate(expr), { name: 'TypeError', message });
  }
}

test('Проверка и вычисление сообщают путь пропущенного аргумента даже при постоянном теле', () => {
  reject(define(['x'], ['f', ,]), 'condition.shape', '$.define[1].call[1]');
  reject(define([], Array(1)), 'condition.operator', '$.define[1]');
  for (let index = 1; index <= 3; index++) {
    const params = ['x', 'y', 'z'], call: unknown[] = ['f', 0, false, null];
    delete call[index];
    const expr = define(params, call);
    reject(expr, 'condition.shape', '$.define[1].call[' + index + ']');
    assert.deepEqual(validateExpression(expr), validateExpression(define(params, [...call])));
  }
  const unused = { name: 'f', params: ['x'], body: { call: ['f', ,] } };
  reject({ define: [unused, true] }, 'condition.shape', '$.define[0].body.call[1]');
});

test('Пропуск имени параметра, элемента или аккумулятора недопустим', () => {
  reject(define(Array(1), ['f', true]), 'condition.path');
  for (const params of [[, 'y', 'z'], ['x', , 'z'], ['x', 'y', ,]]) {
    reject(define(params, ['f', 1, 2, 3]), 'condition.path');
  }
  for (const expr of [
    { forAll: [[true], , true] },
    { map: [[true], , false] },
    { reduce: [[true], true, , 'y', true] },
    { reduce: [[true], true, 'x', , true] },
    { reduce: [[true], true, 'x', 'x', true] },
  ]) reject(expr, 'condition.path');
});

test('Явные значения, порядок параметров и предел в 64 параметра сохраняются', () => {
  const reorder = define(['x', 'y', 'z'], ['f', 0, false, null], [{ path: 'z' }, { path: 'x' }, { path: 'y' }]);
  assert.deepEqual(validateExpression(reorder), []);
  assert.deepEqual(evaluateExpression(reorder), [null, 0, false]);
  const params = Array.from({ length: 64 }, (_, i) => 'p' + i);
  const last = define(params, ['f', ...Array(63).fill(false), true], { path: 'p63' });
  for (const expr of [
    last, define([], ['f'], true),
    { forAll: [[true], 'x', { path: 'x' }] },
    { reduce: [[true], true, 'x', 'y', { and: [{ path: 'x' }, { path: 'y' }] }] },
  ]) {
    assert.deepEqual(validateExpression(expr), []);
    assert.equal(evaluateExpression(expr), true);
    assert.equal(evaluateCondition(expr), true);
  }
  reject(define([...params, 'p64'], ['f']), 'condition.limit');
  reject(define(['x'], ['f', Array(2048).fill(true)]), 'condition.limit', '$.define[1].call[1][2043]');
});

test('Разреженный массив предельной длины отклоняется до обхода и копирования', () => {
  const huge = new Array<unknown>(2 ** 32 - 1);
  huge[0] = 'f';
  Object.defineProperty(huge, 1, { get: () => assert.fail('Прочитан аргумент после отказа по длине') });
  reject(define(huge, ['f']), 'condition.limit');
  reject(define(['x'], huge), 'condition.arity', '$.define[1]');
  for (const op of ['define', 'forAll', 'reduce']) reject({ [op]: huge }, 'condition.arity');
});
