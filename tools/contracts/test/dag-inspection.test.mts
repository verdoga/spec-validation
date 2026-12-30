import assert from 'node:assert/strict';
import test from 'node:test';

import { restoreConditionDag } from '../src/condition-dag.mjs';
import { measureComputation, normalizeLimits, withComputeLimits } from '../src/compute-limits.mjs';
import { useInspectionSchema } from '../src/expression-check-dag.mjs';
import { inspect } from '../src/expression-check.mjs';
import { analyzeFormalization } from '../src/formalization.mjs';
import type { ExpressionOptions, Visitor } from '../src/expression-model.mjs';

function dag<T extends object>(expr: T) {
  restoreConditionDag(expr);
  return expr;
}

function repeat(expr: unknown, count = 16) {
  for (let i = 0; i < count; i++) expr = { and: [expr, expr] };
  return expr;
}

const path = (name: string) => ({ path: name });
const materialize = (expr: object) => JSON.parse(JSON.stringify(expr));

test('Общий фрагмент проверяется в доверенном графе и сохраняет адрес поздней ошибки', () => {
  const fragment = repeat({ exists: path('arg.required') });
  const group = dag({ and: [fragment, path('wrong.root')] });
  const { value, usage } = measureComputation(() => inspect(group, {}, true));
  assert.deepEqual(value.paths, ['arg.required']);
  assert.deepEqual(value.diagnostics.map(d => [d.code, d.path]), [['condition.path', '$.and[1]']]);
  assert.ok(usage['condition-work'].max < 100);
  assert.match(inspect(repeat({ exists: path('arg.required') }), {}, true).diagnostics[0].code, /condition.limit/);
  assert.deepEqual(inspect({ not: fragment }, {}, true).diagnostics, []);
});

test('Общая ссылка проверяется по каждому контексту let и не сохраняет ложный факт', () => {
  const comparison = { lt: [path('x'), 2] };
  const expr = dag({ and: [{ let: ['x', 1, repeat(comparison)] }, { let: ['x', 'a', comparison] }] });
  assert.deepEqual(inspect(expr, {}, true).diagnostics.map(d => [d.code, d.path]), [
    ['condition.type', '$.and[1].let[2]'],
  ]);

  const equality = { eq: [path('x'), true] };
  const fixed = new WeakMap<object, boolean | null>();
  const branches = dag({ and: [{ let: ['x', true, repeat(equality)] }, { let: ['x', false, equality] }] });
  assert.deepEqual(inspect(branches, {}, true, undefined, fixed).diagnostics, []);
  assert.equal(fixed.get(equality), null);
});

test('Локальная функция остаётся локальной при повторе и смене объявления', () => {
  const call = { call: ['f'] };
  const local = { define: [{ name: 'f', params: [], body: true }, call] };
  const changed = { define: [{ name: 'f', params: [], body: 3 }, call] };
  const graph = dag({ and: [repeat(local), changed] });
  assert.deepEqual(inspect(graph, {}, true).diagnostics.map(d => [d.code, d.path]), [['condition.type', '$']]);
});

test('Успешная проверка на мелком пути сохраняет предел глубины на глубоком пути', () => {
  const shared = { not: { not: true } };
  const expr = dag([{ and: [shared, shared] }, { not: { not: shared } }, { unknownOperator: true }]);
  const limits = normalizeLimits({ 'condition-depth': 4 });
  const { value, usage } = withComputeLimits(limits, () => measureComputation(() => inspect(expr)));
  assert.deepEqual(value.diagnostics.map(d => [d.code, d.path]), [
    ['condition.limit', '$[1].not.not.not.not'], ['condition.operator', '$[2]'],
  ]);
  assert.equal(usage['condition-depth'].max, 5);
});

test('Предел шагов учитывает реальные посещения, включая повторные рёбра графа', () => {
  const shared = { not: false };
  const expr = dag({ and: [shared, shared, shared, shared] });
  const limits = normalizeLimits({ 'condition-work': 5 });
  const [issue] = withComputeLimits(limits, () => inspect(expr).diagnostics);
  assert.deepEqual(issue.conditionLimit, { kind: 'work', threshold: 5, observed: 5, path: '$.and[2]' });
});

test('Уточнения is и адрес вызова остаются видимы произвольному разрешителю', () => {
  const branch = { if: [{ is: [path('arg.value'), 'object'] }, { lt: [path('arg.value.x'), 2] }, true] };
  const expr = dag({ and: [branch, branch] });
  const resolved: (string | undefined)[] = [];
  const options: ExpressionOptions = {
    resolvePath(name, _mode, _selector, _outcome, guards, _event, expressionPath) {
      if (name === 'arg.value') return ['object', 'boolean'];
      assert.deepEqual(guards, [{ tail: 1, kinds: ['object'] }]);
      resolved.push(expressionPath);
      return expressionPath === '$.and[0].if[1].lt[0]' ? 'number' : 'string';
    },
  };
  assert.deepEqual(inspect(expr, options, true).diagnostics.map(d => [d.code, d.path]), [
    ['condition.type', '$.and[1].if[1]'],
  ]);
  assert.deepEqual(resolved, ['$.and[0].if[1].lt[0]', '$.and[1].if[1].lt[0]']);
});

test('Путь отложенной диагностики схемы фиксируется для каждого вхождения с уточнением', () => {
  const branch = { if: [{ is: [path('arg.value'), 'object'] }, { exists: path('arg.value.x') }, true] };
  const expr = dag({ and: [branch, branch] });
  const observed: (string | undefined)[] = [];
  const options = useInspectionSchema({
    resolvePath(name, _mode, _selector, _outcome, _guards, _event, expressionPath) {
      if (name === 'arg.value') return ['object', 'boolean'];
      observed.push(expressionPath);
      return 'dynamic';
    },
  }, () => observed.length);
  assert.deepEqual(inspect(expr, options, true).diagnostics, []);
  assert.deepEqual(observed, ['$.and[0].if[1].exists', '$.and[1].if[1].exists']);
});

test('Посетитель получает те же адреса, обходы и результаты, что и для дерева', () => {
  const branch = { gt: [path('arg.number'), 3] };
  const expr = { and: [branch, branch] };
  function visits(input: object) {
    const log: string[] = [];
    const visitor: Visitor = {
      atPath: name => log.push(name),
      bind: info => info,
      repeated: info => info,
      accumulator: info => info,
      advance: () => false,
      operation({ op, path, info }) {
        log.push(op + ' ' + path);
        return info;
      },
    };
    return { result: inspect(input, { resolvePath: () => 'number' }, true, visitor), log };
  }
  const tree = visits(materialize(expr));
  assert.deepEqual(visits(dag(expr)), tree);
});

test('Описания независимых значений различаются, а локальные ссылки сохраняют общую привязку', () => {
  const first = { literal: 'a' }, second = path('x');
  const expr = [[first, first], { let: ['x', 'a', [second, second]] }];
  const tree = inspect(materialize(expr));
  assert.deepEqual(inspect(dag(expr)), tree);
});

function composition(condition: object) {
  const source = { file: 'contract.tsp', line: 1, column: 1 };
  const operations = [{ id: 'read', parameters: [], returns: ['Result'] }];
  const rules = [{ id: 'post', kind: 'ensures', owner: 'read', args: [condition], source }];
  return analyzeFormalization({ operations, rules, types: [] }).matrix[0].success.composition;
}

const compareResult = (field: string) => ({ eq: [path('result.' + field), 1] });

test('Матрица различает известные значения общей проверки в двух привязках', () => {
  const test = path('f');
  const left = { let: ['f', true, { if: [test, compareResult('a'), compareResult('b')] }] };
  const right = { let: ['f', false, { if: [test, compareResult('c'), compareResult('d')] }] };
  const tree = composition(materialize({ and: [left, right] }));
  assert.deepEqual(tree.evidence.map(e => [e.target, e.conditional, e.expressionPath]), [
    ['result.a', false, '$.and[0].let[2].if[1]'], ['result.d', false, '$.and[1].let[2].if[2]'],
  ]);
  assert.deepEqual(composition(dag({ and: [left, right, repeat(true, 11)] })), tree);
});

test('Матрица доходит до свидетельства после развёрнутого префикса и длинного списка', () => {
  const tail = compareResult('a');
  const select = (expr: object) => composition(expr).evidence.map(e => [e.target, e.expressionPath]);
  assert.deepEqual(select(dag({ and: [repeat(true, 11), tail] })), [['result.a', '$.and[1]']]);
  const wide = { and: [...Array(3000).fill(true), compareResult('a')] };
  const limits = normalizeLimits({ 'condition-nodes': 4096 });
  withComputeLimits(limits, () => {
    assert.deepEqual(select(materialize(wide)), [['result.a', '$.and[3000]']]);
    assert.deepEqual(select(dag(wide)), [['result.a', '$.and[3000]']]);
  });
});

test('Матрица сохраняет каждый адрес и порядок повторённых свидетельств', () => {
  const group = { and: [repeat(compareResult('a'), 11), compareResult('b')] };
  const { evidence } = composition(dag(group));
  assert.equal(evidence.length, 2049);
  for (let i = 0; i < 2048; i++) {
    const index = i.toString(2).padStart(11, '0');
    assert.equal(evidence[i].target, 'result.a');
    assert.equal(evidence[i].expressionPath, '$.and[0]' + [...index].map(digit => '.and[' + digit + ']').join(''));
  }
  assert.equal(evidence[2048].expressionPath, '$.and[1]');
});
