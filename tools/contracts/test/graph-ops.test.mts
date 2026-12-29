import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateCondition as ev, validateCondition } from '../src/conditions.mjs';

const rows = { path: 'arg.rows' };
const context = (rows: unknown) => ({ arg: { rows } });

test('достижимость и обход в ширину учитывают направление, петли и повторные рёбра', () => {
  const graph = [['a', 'b'], ['a', 'c'], ['b', 'd'], ['a', 'b'], ['b', 'a'], ['c', 'd'], ['x', 'x']];
  assert.equal(ev({ reachable: [graph, 'a', 'd'] }), true);
  assert.equal(ev({ reachable: [graph, 'd', 'a'] }), false);
  assert.equal(ev({ reachable: [graph, 'a', 'x'] }), false);
  assert.equal(ev({ reachable: [[], 'x', 'x'] }), true);
  assert.equal(ev({ eq: [{ descendants: [graph, 'a'] }, ['b', 'c', 'd']] }), true);
  assert.equal(ev({ eq: [{ descendants: [graph, 'x'] }, []] }), true);
  assert.equal(ev({ acyclic: graph }), false);
  assert.equal(ev({ acyclic: [['x', 'x']] }), false);
  assert.equal(ev({ acyclic: [[0, 1], [1, 2], [3, 4], [4, 3]] }), false);
  assert.equal(ev({ acyclic: [[0, 1], [0, 1], [1, 2], [0, 2]] }), true);
  assert.equal(ev({ acyclic: [] }), true);
});

test('вершины и варианты назначения используют равенство структур и точных дробей', () => {
  const a = { literal: { a: 1, b: null } }, b = { literal: { b: null, a: 1 } };
  const third = { div: [1, 3] }, same = { rational: '2/6' };
  assert.equal(ev({ reachable: [[[a, third], [same, false]], b, false] }), true);
  assert.equal(ev({ acyclic: [[a, b]] }), false);
  assert.equal(ev({ perfectMatching: [[a], [b]] }), false);
  assert.equal(ev({ perfectMatching: [[third], [same]] }), false);
  assert.equal(ev({ perfectMatching: [[null], [false], [0], ['0']] }), true);
});

test('каждой строке нужна отдельная позиция, свободные позиции допустимы', () => {
  assert.equal(ev({ perfectMatching: [[1], [1], [2, 3]] }), false);
  assert.equal(ev({ perfectMatching: [[1, 2], [1], [2, 3]] }), true);
  assert.equal(ev({ perfectMatching: [[1, 1, 2], [1, 2], [1, 2], [3, 4]] }), false);
  assert.equal(ev({ perfectMatching: [[1, 2]] }), true);
  assert.equal(ev({ perfectMatching: [[], [1]] }), false);
  assert.equal(ev({ perfectMatching: [] }), true);
});

test('паросочетание совпадает с полным перебором всех матриц до трёх строк и трёх столбцов', () => {
  function brute(matrix: number[][], i = 0, used = 0) {
    return i === matrix.length || matrix[i].some(v => !(used & (1 << v)) && brute(matrix, i + 1, used | (1 << v)));
  }
  for (let height = 0; height <= 3; height++) {
    for (let width = 0; width <= 3; width++) {
      for (let bits = 0; bits < 1 << (height * width); bits++) {
        const matrix = Array.from({ length: height }, (_, i) =>
          Array.from({ length: width }, (_, j) => j).filter(j => bits & (1 << (i * width + j))));
        assert.equal(ev({ perfectMatching: rows }, context(matrix)), brute(matrix), JSON.stringify(matrix));
      }
    }
  }
});

test('неверная форма и нехватка данных не дают ни назначения, ни доказанного отказа', () => {
  for (const expr of [
    { acyclic: [[1]] }, { reachable: [[[1, 2, 3]], 1, 2] },
    { perfectMatching: [1, 2] }, { perfectMatching: { literal: [{ path: 'arg.x' }] } },
  ]) assert.equal(validateCondition(expr)[0]?.code, 'condition.type');
  for (const expr of [{ reachable: [rows, 0, 0] }, { acyclic: rows }, { perfectMatching: rows }]) {
    assert.equal(ev(expr), null);
    assert.equal(ev(expr, context([[], null])), null);
    assert.equal(ev(expr, context([[0, undefined]])), null);
    assert.equal(ev(expr, context(new Array(2 ** 30))), null);
  }
  assert.equal(ev({ perfectMatching: rows }, context([new Array(2 ** 30)])), null);
});

test('длинная цепочка и длинный увеличивающий путь обходятся без рекурсии', () => {
  const n = 4000, edges = Array.from({ length: n }, (_, i) => [i, i + 1]);
  assert.equal(ev({ reachable: [rows, 0, n] }, context(edges)), true);
  assert.equal(ev({ acyclic: rows }, context(edges)), true);
  assert.equal(ev({ eq: [{ count: { descendants: [rows, 0] } }, n] }, context(edges)), true);
  edges.push([n, 0]);
  assert.equal(ev({ acyclic: rows }, context(edges)), false);
  edges.splice(-1, 1, [0]);
  assert.equal(ev({ perfectMatching: rows }, context(edges)), true);
  const dense = Array(500).fill(Array.from({ length: 500 }, (_, i) => i));
  assert.equal(ev({ perfectMatching: rows }, context(dense)), null);
});
