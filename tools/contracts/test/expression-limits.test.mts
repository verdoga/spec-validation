import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateCondition as check, evaluateExpression as value, unknown, validateExpression,
} from '../src/conditions.mjs';

const path = (name: string) => ({ path: name });
const x = path('arg.x'), y = path('arg.y');
const unknownUnderNegation = (expr: unknown, context?: Parameters<typeof check>[1]) => {
  assert.equal(check(expr, context), null);
  assert.equal(check({ not: expr }, context), null);
};

test('Статическая проверка указывает достигнутый предел и первый непроверенный фрагмент', () => {
  const limit = (expr: unknown) => validateExpression(expr).find(d => d.code === 'condition.limit')?.conditionLimit;
  const nested = (depth: number): unknown => depth ? { not: nested(depth - 1) } : true;
  assert.deepEqual(validateExpression(nested(64)), []);
  assert.deepEqual(limit(nested(65)), { kind: 'depth', threshold: 64, observed: 65, path: '$' + '.not'.repeat(65) });
  assert.deepEqual(validateExpression(Array(2046).fill(true)), []);
  assert.deepEqual(limit(Array(2047).fill(true)), { kind: 'nodes', threshold: 2048, observed: 2048, path: '$[2046]' });

  const params = Array.from({ length: 65 }, (_, i) => 'p' + i);
  const definition = (params: string[]) => ({ define: [{ name: 'f', params, body: true }, true] });
  assert.deepEqual(validateExpression(definition(params.slice(1))), []);
  const [parameters] = validateExpression(definition(params));
  assert.equal(parameters.path, '$');
  assert.deepEqual(parameters.conditionLimit, { kind: 'parameters', threshold: 64, observed: 65, path: '$.define[0].params' });

  const body = { and: Array(1000).fill(true) };
  const repeat = (n: number) => ({ define: [{ name: 'f', params: ['p'], body },
    { and: Array.from({ length: n }, () => ({ call: ['f', true] })) }] });
  assert.deepEqual(validateExpression(repeat(98)), []);
  assert.deepEqual(limit(repeat(99)), { kind: 'work', threshold: 100000, observed: 100000, path: '$.define[0].body.and[699]' });
});

test('unique, contains и subset сопоставляют глубокие значения по общему ключу', () => {
  const item = { a: 2, b: ['x', null] }, same = { b: ['x', null], a: 2 }, other = { a: 2, b: [null, 'x'] };
  const ctx = { arg: { x: [item, same], y: [same, other] } };
  assert.equal(check({ unique: x }, ctx), false);
  assert.equal(check({ unique: y }, ctx), true);
  assert.equal(check({ subset: [x, y] }, ctx), true);
  assert.equal(check({ subset: [y, x] }, ctx), false);
  assert.equal(check({ contains: [x, { literal: same }] }, ctx), true);
  assert.equal(check({ unique: [[], {}, 'n1/1', 1, [1, 2], ['1,2'], null, 'null', false, 'false']
    .map(literal => ({ literal })) }), true);
  assert.equal(check({ unique: [[0.5], [{ div: [1, 2] }]] }), false);
  const unsafe = [Number.MAX_SAFE_INTEGER + 1], exact = { integer: '9007199254740992' };
  unknownUnderNegation({ unique: [unsafe, [exact]] });
  unknownUnderNegation({ ne: [unsafe, [exact]] });
});

test('проверка тысяч разных записей укладывается в единый бюджет', () => {
  const items = Array.from({ length: 10_000 }, (_, i) => ({ a: i, b: [i] }));
  const other = items.map(({ a, b }) => ({ b, a })).reverse();
  const context = { arg: { x: items, y: other } };
  assert.equal(check({ unique: x }, context), true);
  assert.equal(check({ subset: [x, y] }, context), true);
  other[0] = other[1];
  assert.equal(check({ unique: y }, context), false);
  assert.equal(check({ subset: [x, y] }, context), false);
});

test('ограничение на глубину и фактический размер распространяется на общие поддеревья', () => {
  const acc = path('acc');
  const grow = (steps: number, init: unknown, body: unknown) => ({ reduce: [{ range: [0, steps] }, init, body] });
  assert.deepEqual(value(grow(2, 0, [acc, acc])), [[0, 0], [0, 0]]);
  for (const expr of [
    grow(35, 0, [acc, acc]), grow(65, true, [acc]),
    grow(18, 'x', { concat: [acc, acc] }), grow(12, { integer: '1'.repeat(4096) }, [acc, acc]),
  ]) {
    assert.equal(value(expr), unknown);
    unknownUnderNegation({ exists: expr });
  }
});

test('лимит расходуется на весь обход, неизвестное не превращается в успех', () => {
  const context = { arg: { x: Array(500).fill(1) } };
  const pair = { forAll: [x, 'a', { forAll: [x, 'b', { eq: [path('a'), path('b')] }] }] };
  unknownUnderNegation(pair, context);
  assert.equal(check({ or: [pair, true] }, context), null);
  assert.equal(check({ or: [true, pair] }, context), true);
  const tooLarge = { arg: { x: Array.from({ length: 101_000 }, (_, i) => i) } };
  unknownUnderNegation({ unique: x }, tooLarge);
  unknownUnderNegation({ subset: [[], x] }, tooLarge);
  const prefix = 'a'.repeat(65000), strings = { arg: { x: prefix + 'b', y: prefix + 'c' } };
  assert.equal(check({ lt: [x, y] }, strings), true);
  unknownUnderNegation({ forAll: [{ range: [0, 1000] }, { lt: [x, y] }] }, strings);
});

test('циклические данные и пропуски в JSON не вызывают переполнение стека', () => {
  const cycle = [];
  cycle.push(cycle);
  assert.equal(validateExpression(cycle)[0].code, 'condition.limit');
  for (const actual of [cycle, [Infinity], [undefined], new Array(1)]) {
    const ctx = { arg: { x: actual } };
    assert.equal(value(x, ctx), unknown);
    unknownUnderNegation({ eq: [x, x] }, ctx);
    unknownUnderNegation({ unique: x }, ctx);
  }
  unknownUnderNegation({ eq: [x, null] }, { arg: { x: NaN } });
});
