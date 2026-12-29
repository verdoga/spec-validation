import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateCondition as ev, validateCondition } from '../src/conditions.mjs';

const path = (name: string) => ({ path: name });
const rows = path('arg.rows'), item = path('item');
const same = (expr: unknown, value: unknown) => ({ eq: [expr, { literal: value }] });

test('проекция, отбор и разворачивание одного уровня сохраняют порядок', () => {
  const arg = { rows: [{ id: 'b', xs: [2, 1] }, { id: 'a', xs: [] }, { id: 'c', xs: [3] }] };
  const chosen = { filter: [rows, 'r', { gt: [{ count: path('r.xs') }, 0] }] };
  assert.equal(ev(same({ map: [chosen, path('item.id')] }, ['b', 'c']), { arg }), true);
  assert.equal(ev(same({ flatMap: [rows, path('item.xs')] }, [2, 1, 3]), { arg }), true);
  assert.equal(ev(same({ flatMap: [[[1], [2]], [item]] }, [[1], [2]])), true);
  assert.equal(ev(same({ map: [[], path('item.none')] }, [])), true);
  for (const [op, body] of [['map', path('item.none')], ['filter', path('item.id')],
    ['flatMap', path('item.id')], ['sortBy', path('item.xs')], ['groupBy', path('item.none')],
    ['uniqueBy', path('item.none')]]) {
    assert.equal(ev({ exists: { [op]: [rows, body] } }, { arg }), null, op);
  }
});

test('вложенные кванторы сохраняют явно названный внешний элемент и внешний item', () => {
  const arg = { rows: [{ id: 1, links: [1, 2] }, { id: 2, links: [2] }] };
  const valid = { forAll: [rows, 'r', { anyOf: [path('r.links'), { eq: [item, path('r.id')] }] }] };
  assert.equal(ev(valid, { arg }), true);
  assert.equal(ev({ forAll: [rows, { anyOf: [path('item.links'), 'v', { eq: [path('v'), path('item.id')] }] }] }, { arg }), true);
  assert.equal(ev(same({ map: [rows, 'r', { map: [path('r.links'), 'v', [path('r.id'), path('v')]] }] },
    [[[1, 1], [1, 2]], [[2, 2]]]), { arg }), true);
  arg.rows[1].links = [1];
  assert.equal(ev(valid, { arg }), false);
  assert.equal(validateCondition({ and: [valid, path('r.id')] })[0]?.code, 'condition.path');
});

test('reduce идёт слева направо, начальное значение сохраняется на пустом входе', () => {
  const step = { add: [{ mul: [path('acc'), 10] }, item] };
  assert.equal(ev(same({ reduce: [[1, 2, 3], 0, step] }, 123)), true);
  assert.equal(ev(same({ reduce: [[], 7, step] }, 7)), true);
  const total = { reduce: [rows, 3, 'r', 'total', { add: [path('total'), path('r.n')] }] };
  assert.equal(ev(same(total, 5), { arg: { rows: [{ n: 2 }] } }), true);
  assert.equal(ev(same(total, 5), { arg: { rows: [{}] } }), null);
});

test('группировка по структурному ключу и уникальность по свойству', () => {
  const a = { k: { x: 1, y: 2 } }, b = { k: 'x' }, c = { k: { y: 2, x: 1 } };
  const arg = { rows: [a, b, c] }, k = path('item.k');
  const groups = { groupBy: [rows, k] };
  assert.equal(ev(same(groups, [{ key: a.k, items: [a, c] }, { key: 'x', items: [b] }]), { arg }), true);
  assert.equal(ev({ uniqueBy: [rows, k] }, { arg }), false);
  assert.equal(ev({ uniqueBy: [groups, path('item.key')] }, { arg }), true);
  assert.equal(ev({ uniqueBy: [[null, 0, '0', false], item] }), true);
  assert.equal(ev({ uniqueBy: [[], item] }), true);
  assert.equal(ev({ uniqueBy: [[{ div: [1, 3] }, { div: [2, 6] }], item] }), false);
});

test('сортировка устойчива, не изменяет аргумент и различает большие точные числа', () => {
  const arg = { rows: Object.freeze([{ k: 'b', n: 2 }, { k: 'a', n: 3 }, { k: 'b', n: 1 }]) };
  const sorted = { sortBy: [rows, path('item.k')] };
  assert.equal(ev(same({ map: [sorted, path('item.n')] }, [3, 2, 1]), { arg }), true);
  const a = { integer: '9007199254740992' }, b = { integer: '9007199254740993' };
  assert.equal(ev({ eq: [{ sortBy: [[b, a, 1], item] }, [1, a, b]] }), true);
  assert.equal(ev({ exists: { sortBy: [rows, item] } }, { arg: { rows: [2, '1'] } }), null);
});

test('словарь различает буквальный ключ с точкой, отсутствующее поле и неизвестное значение', () => {
  const data = Object.assign(Object.create({ inherited: 7 }), { 'a.b': 3, a: { b: 4 }, empty: null });
  const arg = { data, name: 'a.b' }, dict = path('arg.data'), lookup = { get: [dict, path('arg.name')] };
  assert.equal(ev(same(lookup, 3), { arg }), true);
  assert.equal(ev(same({ keys: dict }, ['a.b', 'a', 'empty']), { arg }), true);
  const entries = { entries: dict };
  assert.equal(ev({ forAll: [entries, { eq: [{ get: [dict, path('item.key')] }, path('item.value')] }] }, { arg }), true);
  assert.equal(ev({ absent: { get: [dict, 'inherited'] } }, { arg }), true);
  assert.equal(ev({ absent: lookup }), null);
  arg.name = 'empty';
  assert.equal(ev({ exists: lookup }, { arg }), true);
  assert.equal(ev({ isNull: lookup }, { arg }), true);
  arg.name = 'constructor';
  assert.equal(ev({ absent: lookup }, { arg }), null);
  assert.equal(ev({ exists: { keys: dict } }, { arg: { data: { constructor: 1 } } }), null);
  assert.equal(ev({ exists: { entries: dict } }, { arg: { data: { a: undefined } } }), null);
});

test('индекс и полуинтервал не приводят строки, не округляют и не обрезают границы', () => {
  assert.equal(ev({ isNull: { at: [[null], 0] } }), true);
  assert.equal(ev({ absent: { at: [[2], 1] } }), true);
  assert.equal(ev({ exists: { at: [rows, 0] } }, { arg: { rows: new Array(1) } }), null);
  for (const i of [-1, 0.1, '1', 2 ** 53]) {
    assert.equal(ev({ absent: { at: [[1], path('arg.i')] } }, { arg: { i } }), null);
  }
  assert.equal(ev(same({ slice: [[0, 1, 2], 1, 3] }, [1, 2])), true);
  assert.equal(ev(same({ slice: [[0], 1, 1] }, [])), true);
  assert.equal(ev({ exists: { slice: [[0], 0, 2] } }), null);
  assert.equal(ev(same({ range: [-1, 2] }, [-1, 0, 1])), true);
  assert.equal(ev(same({ range: [5, -1, -2] }, [5, 3, 1])), true);
  assert.equal(ev(same({ range: [5, 1] }, [])), true);
  const max = Number.MAX_SAFE_INTEGER;
  assert.equal(ev(same({ range: [-max, max - 1, max - 1] }, [-max, -1, max - 2])), true);
  assert.equal(ev({ exists: { range: [0, 1, path('arg.i')] } }, { arg: { i: 0 } }), null);
});

test('декартово произведение меняет последнюю координату быстрее, в том числе при одной оси', () => {
  assert.equal(ev(same({ cartesian: [[1, 2], ['a', 'b']] }, [[1, 'a'], [1, 'b'], [2, 'a'], [2, 'b']])), true);
  assert.equal(ev(same({ cartesian: [[1, 2]] }, [[1], [2]])), true);
  assert.equal(ev(same({ cartesian: [[], [1]] }, [])), true);
  assert.equal(ev(same({ cartesian: [] }, [[]])), true);
  assert.equal(ev({ exists: { cartesian: rows } }, { arg: { rows: [[], null] } }), null);
});

test('статические ошибки арности, типа и границ обнаруживаются до вычисления', () => {
  for (const [expr, reason] of [
    [{ map: [rows] }, 'arity'], [{ range: [1] }, 'arity'], [{ reduce: [rows, 0] }, 'arity'],
    [{ map: [0, item] }, 'type'], [{ filter: [rows, 1] }, 'type'], [{ flatMap: [rows, true] }, 'type'],
    [{ sortBy: [rows, null] }, 'type'], [{ get: [rows, 1] }, 'type'], [{ keys: [] }, 'type'],
    [{ at: [rows, 1.1] }, 'type'], [{ slice: [rows, 3, 2] }, 'type'], [{ range: [0, 2, 0] }, 'type'],
    [{ cartesian: [[1], 2] }, 'type'],
  ]) assert.equal(validateCondition({ exists: expr })[0]?.code, 'condition.' + reason, JSON.stringify(expr));
});

test('линейная уникальность и ограничение затрат до построения больших коллекций', () => {
  const arg = { rows: Array.from({ length: 2000 }, (_, id) => ({ id })) };
  assert.equal(ev({ uniqueBy: [rows, path('item.id')] }, { arg }), true);
  arg.rows.push({ id: 0 });
  assert.equal(ev({ uniqueBy: [rows, path('item.id')] }, { arg }), false);
  const max = Number.MAX_SAFE_INTEGER;
  for (const expr of [
    { range: [-max, max] }, { range: [0, 100000] },
    { cartesian: [rows, rows] }, { flatMap: [rows, rows] },
    { reduce: [rows, [], [path('acc')]] },
  ]) assert.equal(ev({ exists: expr }, { arg }), null, JSON.stringify(expr));
  const product = { cartesian: rows };
  const huge = new Array(2 ** 30);
  assert.equal(ev({ exists: product }, { arg: { rows: [huge, huge, huge] } }), null);
  assert.equal(ev(same(product, []), { arg: { rows: [huge, huge, []] } }), true);
  assert.equal(ev(same({ count: { at: [product, 0] } }, 10000), { arg: { rows: Array(10000).fill([1]) } }), true);
});
