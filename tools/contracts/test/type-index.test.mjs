import test from 'node:test';
import assert from 'node:assert/strict';
import { typeIndex } from '../src/trace-types.mjs';
import { evaluateCondition } from '../src/conditions.mjs';

test('ленивая таблица предков для длинной цепочки и цикла совместима с isAssignable', () => {
  const size = 12_000;
  const types = Array.from({ length: size }, (_, i) =>
    ({ id: 'T' + i, kind: 'Model', properties: [], ...(i && { base: 'T' + (i - 1) }) }));
  types.push({ id: 'A', base: 'B' }, { id: 'B', base: 'A' });
  const { assignable, accepts } = typeIndex({ types });
  const last = 'T' + (size - 1);
  assert.equal(accepts('T0', last), true);
  assert.equal(accepts(last, 'T0'), false);
  assert.equal(assignable[last].length, size - 1);
  assert.deepEqual(assignable.T3, ['T2', 'T1', 'T0']);
  assert.deepEqual(assignable.A, ['B']);
  assert.equal(evaluateCondition({ isAssignable: [{ path: 'result' }, 'T0'] },
    { assignable, metadata: { result: { type: last } } }), true);
});

test('широкая модель проверяет обязательное, неизвестное и последнее поля', () => {
  const properties = Array.from({ length: 20_000 }, (_, i) => ({ name: 'p' + i, type: 'int32' }));
  const { mismatch, project } = typeIndex({ types: [{ id: 'Wide', kind: 'Model', properties }] });
  const value = Object.fromEntries(properties.map(({ name }, i) => [name, i]));
  assert.equal(mismatch(value, 'Wide'), undefined);
  assert.equal(project({ type: 'Wide', value, origin: 'x' }, ['p19999']).value, 19999);
  value.extra = 0;
  assert.match(mismatch(value, 'Wide'), /Неизвестное поле \$\.extra/);
  delete value.p19999;
  assert.match(mismatch(value, 'Wide'), /Отсутствует \$\.p19999/);
});

test('ромбы и циклы объединений не размножают обходы общего подтипа', () => {
  const types = [{ id: 'U0', kind: 'Union', variants: ['U0', 'int32'] }];
  for (let i = 1; i <= 48; i++) {
    const child = 'U' + (i - 1);
    types.push({ id: 'U' + i, kind: 'Union', variants: [child, child] });
  }
  const { mismatch, accepts } = typeIndex({ types });
  assert.equal(accepts('U48', 'U4'), true);
  assert.equal(accepts('U48', 'string'), false);
  assert.equal(mismatch(1, 'U48'), undefined);
  assert.match(mismatch('x', 'U48'), /ожидает U48/);
});

test('общие вложенные модели объединения и предел вложенности значений', () => {
  const types = [{ id: 'Node', kind: 'Model', properties: [{ name: 'x', type: 'Node', optional: true }] }];
  let type = 'int32', value = 0, wrong = 'x';
  for (let i = 0; i < 24; i++) {
    const variants = ['L' + i, 'R' + i];
    for (const id of variants) types.push({ id, kind: 'Model', properties: [{ name: 'x', type }] });
    type = 'U' + i;
    types.push({ id: type, kind: 'Union', variants });
    value = { x: value };
    wrong = { x: wrong };
  }
  const { mismatch } = typeIndex({ types });
  assert.equal(mismatch(value, type), undefined);
  assert.match(mismatch(wrong, type), /ожидает U23/);
  let deep = {};
  for (let i = 0; i < 64; i++) deep = { x: deep };
  assert.equal(mismatch(deep, 'Node'), undefined);
  assert.match(mismatch({ x: deep }, 'Node'), /слишком глубокий тип/);
});
