import test from 'node:test';
import assert from 'node:assert/strict';
import { validateCondition, evaluateCondition as ev, conditionPaths, analyzeCondition } from '../src/conditions.mjs';

const path = (name: string) => ({ path: name });
const x = path('arg.x'), y = path('arg.y');
const arg = { x: 2, y: 3, z: null, names: ['a', 'b'] };

test('логика, сравнения и неизвестное значение', () => {
  for (const [op, given, result] of [
    ['and', [true, false], false], ['and', [true, x], null], ['and', [false, x], false],
    ['or', [false, x], null], ['or', [true, x], true], ['not', x, null],
    ['implies', [false, x], true], ['xor', [false, true], true], ['xor', [true, x], null],
    ['eq', [x, 2], true], ['ne', [x, '2'], true], ['gt', [x, y], false], ['ge', [x, 2], true],
    ['le', [y, 3], true], ['lt', [x, y], true], ['ge', [x, '2'], null],
    ['eq', [{ literal: { a: 1 } }, { literal: { a: 2 } }], false],
  ]) assert.equal(ev({ [op]: given }, { arg }), result, op);
});

test('пропуск поля, null и отсутствие наблюдений различаются', () => {
  const absent = path('arg.missing'), z = path('arg.z');
  assert.equal(ev({ absent }, { arg }), true);
  assert.equal(ev({ exists: absent }, { arg }), false);
  assert.equal(ev({ exists: absent }), null);
  assert.equal(ev({ exists: z }, { arg }), true);
  assert.equal(ev({ isNull: z }, { arg }), true);
  assert.equal(ev({ isNull: absent }, { arg }), null);
  assert.equal(ev({ eq: [absent, null] }, { arg }), null);
  assert.equal(ev({ eq: [z, null] }, { arg }), true);
  assert.equal(ev({ exists: x }, { arg: Object.create({ x: true }) }), false);
});

test('ограничения коллекций, пустой список и связанная переменная', () => {
  const names = path('arg.names'), item = path('item');
  const ctx = { arg };
  assert.equal(ev({ contains: [names, 'a'] }, ctx), true);
  assert.equal(ev({ subset: [names, ['a']] }, ctx), false);
  assert.equal(ev({ unique: names }, ctx), true);
  assert.equal(ev({ unique: ['a', 'a'] }), false);
  assert.equal(ev({ eq: [{ count: names }, 2] }, ctx), true);
  assert.equal(ev({ forAll: [names, { ne: [item, 'b'] }] }, ctx), false);
  assert.equal(ev({ anyOf: [names, { eq: [item, 'b'] }] }, ctx), true);
  assert.equal(ev({ noneOf: [names, { eq: [item, 'b'] }] }, ctx), false);
  assert.equal(ev({ forAll: [[], x] }), true);
  assert.equal(ev({ anyOf: [[1], y] }), null);
});

test('тип, идентичность, версия и происхождение', () => {
  const ctx = { arg, metadata: { 'arg.x': { id: 1, version: 3, origin: 'a', type: 'Child' },
    'arg.y': { id: 1, version: 4, origin: 'b' }, result: { type: 'Child' } }, assignable: { Child: ['Parent'] } };
  assert.equal(ev({ is: [x, 'number'] }, ctx), true);
  assert.equal(ev({ is: [x, 'Parent'] }, ctx), false);
  assert.equal(ev({ is: [path('result'), 'Child'] }, ctx), true);
  assert.equal(ev({ isAssignable: [x, 'Parent'] }, ctx), true);
  assert.equal(ev({ isAssignable: [x, 'Other'] }, ctx), false);
  assert.equal(ev({ isAssignable: [x, 'Parent'] }, { arg }), null);
  assert.equal(ev({ sameInstance: [x, y] }, ctx), true);
  assert.equal(ev({ sameInstance: [x, x] }, { arg }), null);
  assert.equal(ev({ sameVersion: [x, y] }, ctx), false);
  assert.equal(ev({ sameOrigin: [x, y] }, ctx), false);
});

test('переход и изменение состояния', () => {
  const old = { P: { Phase: 'New' }, n: 1 }, end = { P: { Phase: 'Done' }, n: 1 };
  const ctx = { old, new: end, state: end };
  assert.equal(ev({ inState: 'P.Phase.Done' }, ctx), true);
  assert.equal(ev({ entered: 'P.Phase.Done' }, ctx), true);
  assert.equal(ev({ exited: 'P.Phase.New' }, ctx), true);
  assert.equal(ev({ exited: 'P.Phase.New' }, { old }), null);
  assert.equal(ev({ changed: 'P.Phase' }, ctx), true);
  assert.equal(ev({ unchanged: 'n' }, ctx), true);
  assert.equal(ev({ changed: 'n' }), null);
  assert.equal(ev({ eq: [{ old: 'n' }, { new: 'n' }] }, ctx), true);
  assert.deepEqual(conditionPaths({ and: [{ unchanged: 'n' }, { eq: [x, x] }] }), ['old.n', 'new.n', 'arg.x']);
});

test('конечная трасса, строгий until и частичное наблюдение', () => {
  const trace = [{ event: 'open', time: 2 }, { event: 'close', time: 5 }];
  const a = { eq: [path('event'), 'open'] }, b = { eq: [path('event'), 'close'] };
  for (const [expr, value] of [
    [{ before: ['open', 'close'] }, true], [{ after: ['open', 'close'] }, false],
    [{ within: ['open', 'close', 3] }, true], [{ within: ['open', 'close', 2] }, false],
    [{ always: a }, false], [{ eventually: b }, true], [{ next: b }, true],
    [{ until: [a, b] }, true], [{ until: [false, b] }, false], [{ until: [a, false] }, false],
  ]) assert.equal(ev(expr, { trace }), value, JSON.stringify(expr));
  assert.equal(ev({ next: b }, { trace, index: 1 }), false);
  assert.equal(ev({ next: b }, { trace, index: 1, complete: false }), null);
  assert.equal(ev({ always: true }, { trace, complete: false }), null);
  assert.equal(ev({ eventually: false }, { trace, complete: false }), null);
  assert.equal(ev({ before: ['open', 'other'] }, { trace, complete: false }), null);
  assert.equal(ev({ within: ['open', 'close', 3] }, { trace: [{ event: 'open' }, { event: 'close' }] }), null);
  assert.equal(ev({ always: true }), null);
});

test('ошибочные выражения отклоняются до вычисления', () => {
  for (const [expr, code] of [
    [{ eval: '1' }, 'operator'], [{ eq: [1] }, 'arity'], [{ and: [] }, 'arity'],
    [{ not: 1 }, 'type'], [{ contains: [0, 0] }, 'type'], [{ count: [] }, 'type'],
    [{ within: ['a', 'b', -1] }, 'type'], [{ is: [x, 3] }, 'type'], [{ lt: [2, '3'] }, 'type'],
    [path('arg.__proto__'), 'path'], [path('no.x'), 'path'], [path('item'), 'path'],
    [{}, 'shape'], [{ and: Array(2100).fill(true) }, 'limit'],
  ]) {
    assert.equal(validateCondition(expr)[0]?.code, 'condition.' + code);
    assert.throws(() => ev(expr), TypeError);
  }
});

test('доказуемые противоречия и совместимые строгие границы', () => {
  const cases = [
    [{ eq: [1, 2] }], [{ eq: [x, 2] }, { ne: [x, 2] }], [x, { not: x }],
    [{ gt: [x, 2] }, { ge: [2, x] }], [{ ge: [x, 2] }, { le: [x, 2] }, { ne: [x, 2] }],
    [{ eq: [x, 2] }, { lt: [x, 2] }], [{ eq: [x, 'red'] }, { eq: [x, 'green'] }],
  ];
  for (const and of cases) assert.equal(analyzeCondition({ and })[0]?.code, 'condition.contradiction');
  assert.deepEqual(analyzeCondition({ and: [{ ge: [x, 2] }, { le: [x, 2] }] }), []);
  assert.deepEqual(analyzeCondition({ or: [{ gt: [x, 2] }, { le: [x, 2] }] }), []);
});

test('объекты из трассы без прототипа и порядок известен без времени', () => {
  const arg = Object.assign(Object.create(null), { x: 1 });
  assert.equal(ev({ eq: [path('arg'), {literal:{x:1}}] }, { arg }), true);
  assert.equal(ev({ within: ['B','A',3] }, {trace:[{event:'A',time:0},{event:'B',time:3}]}), false);
});
