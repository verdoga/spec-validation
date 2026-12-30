import test from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeCondition, evaluateCondition as check, evaluateExpression as value, unknown, validateExpression,
} from '../src/conditions.mjs';
import {
  currentLimits, defaultLimits, maxLimits, measureComputation, normalizeLimits, withComputeLimits, withRule,
} from '../src/compute-limits.mjs';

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

test('Настройки содержат только известные лимиты с целыми значениями в допустимых пределах', () => {
  assert.deepEqual(normalizeLimits(), defaultLimits);
  assert.deepEqual(normalizeLimits({ 'condition-nodes': 1 }), { ...defaultLimits, 'condition-nodes': 1 });
  assert.deepEqual(normalizeLimits(maxLimits), maxLimits);
  for (const limits of [null, [], 1, '1', new Date(), { typo: 1 }, { [Symbol()]: 1 }]) {
    assert.throws(() => normalizeLimits(limits), TypeError);
  }
  for (const name of Object.keys(maxLimits) as (keyof typeof maxLimits)[]) {
    for (const value of [0, -1, 0.5, NaN, Infinity, '1', null, undefined, maxLimits[name] + 1]) {
      assert.throws(() => normalizeLimits({ [name]: value }), new RegExp(name));
    }
  }
  const accessor = { get 'condition-nodes'() { assert.fail('Геттер не должен выполняться'); } };
  assert.throws(() => normalizeLimits(accessor), /condition-nodes/);
});

test('Отдельные лимиты и замеры правил сохраняются в асинхронных вызовах', async () => {
  const expr = [true, true, true];
  const run = (rule: string, overrides: unknown) => withComputeLimits(normalizeLimits(overrides),
    () => measureComputation(() => withRule(rule, async () => {
      await Promise.resolve();
      return validateExpression(expr)[0]?.conditionLimit;
    })));
  const a = run('узлы', { 'condition-nodes': 4 }), b = run('шаги', { 'condition-work': 3 });
  const [nodes, work] = await Promise.all([a.value, b.value]);
  assert.deepEqual(nodes, { kind: 'nodes', threshold: 4, observed: 4, path: '$[2]' });
  assert.deepEqual(work, { kind: 'work', threshold: 3, observed: 3, path: '$[1]' });
  assert.deepEqual(a.usage['condition-nodes'], { total: 4, max: 4, hits: 1,
    expensive: [{ rule: 'узлы', used: 4, limited: true }] });
  assert.deepEqual(a.usage['condition-work'], { total: 3, max: 3, hits: 0,
    expensive: [{ rule: 'узлы', used: 3, limited: false }] });
  assert.deepEqual(b.usage['condition-work'], { total: 3, max: 3, hits: 1,
    expensive: [{ rule: 'шаги', used: 3, limited: true }] });
  assert.equal(currentLimits(), defaultLimits);
  assert.deepEqual(validateExpression(expr), []);
});

test('При исчерпании числа узлов или шагов фиксируется только первый непроверенный фрагмент', () => {
  const left = { let: ['x', true, true] };
  const definition = { define: [{ name: 'f', params: [], body: true }, true] };
  const options = { variantPath: true, resolvePath: () => undefined };
  for (const [name, kind] of [['condition-nodes', 'nodes'], ['condition-work', 'work']] as const) {
    const limits = normalizeLimits({ [name]: 2 });
    for (const [expr, path] of [[left, '$.let[1]'], [definition, '$.define[1]']] as const) {
      const { value: issues, usage } = withComputeLimits(limits,
        () => measureComputation(() => validateExpression(expr, options)));
      assert.deepEqual(issues.map(d => d.conditionLimit), [{ kind, threshold: 2, observed: 2, path }]);
      assert.deepEqual(usage[name], { total: 2, max: 2, hits: 1, expensive: [] });
    }
  }
});

test('Исчерпание глубины одной ветви не прерывает проверку соседней', () => {
  const issues = withComputeLimits(normalizeLimits({ 'condition-depth': 1 }),
    () => validateExpression([{ not: true }, undefined]));
  assert.deepEqual(issues.map(d => [d.code, d.path]), [
    ['condition.limit', '$[0].not'], ['condition.shape', '$[1]'],
  ]);
});

test('Основная проверка условия учитывает увеличенный предел без повторной статической проверки', () => {
  const expr = { and: Array(2047).fill(true) };
  assert.equal(analyzeCondition(expr)[0].code, 'condition.limit');
  assert.throws(() => check(expr), /condition.limit/);
  const limits = normalizeLimits({ 'condition-nodes': 2049 });
  const { value: issues, usage } = withComputeLimits(limits,
    () => measureComputation(() => withRule('rule', () => analyzeCondition(expr))));
  assert.deepEqual(issues, []);
  assert.deepEqual(usage['condition-nodes'], { total: 2048, max: 2048, hits: 0,
    expensive: [{ rule: 'rule', used: 2048, limited: false }] });
  assert.equal(withComputeLimits(limits, () => check(expr)), true);
  assert.equal(withComputeLimits(normalizeLimits({ 'condition-depth': 1 }),
    () => analyzeCondition({ not: { not: true } })[0].conditionLimit?.kind), 'depth');
});

test('Список дорогих правил ограничен, повторные обходы попадают в общий расход', () => {
  const { usage } = measureComputation(() => {
    for (let i = 1; i <= 12; i++) withRule('rule' + i, () => validateExpression(Array(i).fill(true)));
    withRule('rule1', () => validateExpression(Array(20).fill(true)));
    withRule('rule1', () => validateExpression(true));
    validateExpression(true);
  });
  assert.deepEqual(usage['condition-nodes'], { total: 113, max: 21, hits: 0,
    expensive: [1, 12, 11, 10, 9, 8, 7, 6].map(i => ({ rule: 'rule' + i, used: i === 1 ? 21 : i + 1, limited: false })) });
});

test('Цепочка вызовов под синтаксическим пределом не переполняет стек', () => {
  let expr: unknown = { call: ['f29', true] };
  for (let i = 29; i >= 0; i--) {
    let body: unknown = i ? { call: ['f' + (i - 1), true] } : true;
    for (let j = 0; j < 20; j++) body = { not: body };
    expr = { define: [{ name: 'f' + i, params: ['p'], body }, expr] };
  }
  const limit = validateExpression(expr)[0]?.conditionLimit;
  assert.equal(limit?.kind, 'depth');
  assert.equal(limit?.observed, (limit?.threshold ?? 0) + 1);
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
