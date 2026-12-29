import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateCondition as check, evaluateExpression as value, unknown,
  expressionType, validateCondition, validateExpression,
} from '../src/conditions.mjs';

const path = (name: string) => ({ path: name });
const x = path('x'), item = path('item');
const invalid = (expr: unknown, code: string) => {
  assert.equal(validateExpression(expr)[0]?.code, 'condition.' + code, JSON.stringify(expr));
  assert.throws(() => value(expr), TypeError);
};

test('значение, пропуск, неизвестность и неверная форма различаются', () => {
  assert.equal(value(null), null);
  assert.equal(value(path('arg.x'), { arg: { x: null } }), null);
  assert.equal(value(path('arg.x'), { arg: {} }), unknown);
  assert.equal(value({ absent: path('arg.x') }, { arg: {} }), true);
  assert.equal(value({ absent: path('arg.x') }), unknown);
  assert.deepEqual(validateExpression([1, 2]), []);
  assert.equal(validateCondition([1, 2])[0].code, 'condition.type');
  assert.equal(expressionType({ count: [] }), 'number');
  invalid({ eval: 'return true' }, 'operator');
});

test('if проверяет обе ветви, вычисляет только нужную, неизвестность не означает ложь', () => {
  const branch = { gt: [2, 1] }, other = { lt: [2, 5] }, seen = new Set();
  assert.equal(check({ if: [true, branch, other] }, {}, seen), true);
  assert.deepEqual([...seen], [branch]);
  assert.equal(value({ if: [false, { div: [1, 0] }, 8] }), 8);
  assert.equal(check({ not: { if: [path('arg.allow'), true, false] } }), null);
  assert.equal(value({ if: [path('arg.allow'), 2, 1] }, { arg: { allow: 0 } }), unknown);
  invalid({ if: [false, { not: 1 }, true] }, 'type');
  invalid({ if: [false, 0] }, 'arity');
  invalid({ if: [1, true, true] }, 'type');
});

test('let ограничен телом, допускает затенение и сохраняет метаданные пути', () => {
  const context = { arg: { x: 7 }, metadata: { 'arg.x': { type: 'Row' } } };
  const expression = { let: ['x', path('arg.x'), [x, { let: ['x', { add: [x, 1] }, x] }, x]] };
  assert.deepEqual(value(expression, context), [7, 8, 7]);
  assert.equal(check({ let: ['x', path('arg.x'), { is: [x, 'Row'] }] }, context), true);
  assert.equal(check({ not: { let: ['x', path('result'), false] } }), null);
  assert.equal(check({ let: ['x', path('arg.missing'), { absent: x }] }, context), true);
  for (const name of ['arg', 'item', 'acc', 'result', 'x.y', 'constructor', '__proto__', '', 3]) {
    invalid({ let: [name, 1, true] }, 'path');
  }
  invalid({ let: ['x', x, true] }, 'path');
  invalid({ and: [{ let: ['x', true, x] }, x] }, 'path');
  invalid({ let: ['x', true] }, 'arity');
  invalid({ let: ['x', 'abc', { not: x }] }, 'type');
});

test('именованный квантор сохраняет внешний item, прежняя форма связывает ближайший', () => {
  const rows = path('arg.rows');
  const limits = { forAll: [rows, { anyOf: [path('item.values'), 'n', { gt: [path('n'), path('item.limit')] }] }] };
  const row = { limit: 3, values: [2, 4] }, bad = { limit: 4, values: [2, 4] };
  assert.equal(check(limits, { arg: { rows: [row] } }), true);
  assert.equal(check(limits, { arg: { rows: [row, bad] } }), false);
  assert.equal(check({ forAll: [[[1], [2]], { forAll: [item, { gt: [item, 0] }] }] }), true);
  assert.equal(check({ noneOf: [[1], 'n', { eq: [path('arg.n'), path('n')] }] }), null);
  assert.equal(check({ forAll: [[1], 'n', { next: { eq: [path('n'), path('index')] } }] },
    { trace: [{}, {}] }), true);
  invalid({ forAll: [[1], 'n', item] }, 'path');
  invalid({ anyOf: [[1], 'constructor', true] }, 'path');
  invalid({ noneOf: [[1], 'n', path('n')] }, 'type');
});

test('функция замыкает переменные объявления, принимает значения и возвращает вычислимое значение', () => {
  const fn = { name: 'plus', params: ['n'], body: { add: [path('n'), x] } };
  const call = (n: unknown) => ({ call: ['plus', n] });
  const expr = { let: ['x', 2, { define: [fn, { let: ['x', 30, [call(1), call(x)]] }] }] };
  assert.deepEqual(value(expr), [3, 32]);
  assert.equal(expressionType({ let: ['x', 2, { define: [fn, call(3)] }] }), 'number');
  invalid(call(1), 'operator');
  invalid({ define: [fn, true] }, 'path');
  invalid({ let: ['x', 2, { define: [fn, call('3')] }] }, 'type');
  invalid({ let: ['x', 2, { define: [fn, { call: ['plus'] }] }] }, 'arity');
  invalid({ define: [{ ...fn, params: ['x', 'x'] }, true] }, 'path');
  invalid({ define: [{ ...fn, extra: true }, true] }, 'shape');
  invalid({ define: [{ name: 'f', params: [], body: { not: 1 } }, true] }, 'type');
});

test('ограниченная рекурсия и неизвестный результат под отрицанием', () => {
  const n = path('n'), call = (arg: unknown) => ({ call: ['factorial', arg] });
  const fn = { name: 'factorial', params: ['n'],
    body: { if: [{ le: [n, 1] }, 1, { mul: [n, call({ sub: [n, 1] })] }] } };
  assert.equal(value({ define: [fn, call(6)] }), 720);
  assert.equal(value({ define: [fn, call(1000)] }), unknown);
  const loop = { name: 'loop', params: [], body: { call: ['loop'] } };
  assert.equal(check({ define: [loop, { not: loop.body }] }), null);
  assert.equal(check({ define: [loop, { if: [true, true, loop.body] }] }), true);
});

test('источники наблюдений задаются явно и доступны по собственным полям', () => {
  const ctx = { self: { id: 1 }, parent: { id: 2 }, history: [{ id: 3 }], iteration: { index: 4 },
    old: { data: { x: 5 } }, new: { data: { x: 6 } } };
  const expr = ['self.id', 'parent.id', 'history.0.id', 'iteration.index'].map(path);
  assert.deepEqual(value([...expr, { old: 'data.x' }, { new: 'data.x' }], ctx), [1, 2, 3, 4, 5, 6]);
  assert.equal(value(expr, {}), unknown);
  assert.equal(check({ absent: path('self.id') }, { self: Object.create(ctx.self) }), true);
  invalid(path('parent.__proto__.id'), 'path');
});
