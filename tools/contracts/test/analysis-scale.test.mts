import type { SpecType } from '../src/index.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeSpec } from '../src/analysis.mjs';

function check(types: SpecType[], type: string, expr: unknown) {
  return analyzeSpec({ types,
    operations: [{ id: 'op', parameters: [{ name: 'x', type }], returns: [type] }],
    rules: [{ id: 'rule', owner: 'op', kind: 'ensures', args: [expr] }],
  }).diagnostics;
}

test('индексы массива и кортежа проверяются на каждом уровне и в результате', () => {
  const types = [
    { id: 'Cell', kind: 'Model', properties: [{ name: 'n', type: 'int32' }] },
    { id: 'Pair', kind: 'Tuple', elements: ['string', 'Cell'] },
    { id: 'Grid', kind: 'Array', element: 'Pair' },
  ];
  const checkGrid = (expr: unknown) => check(types, 'Grid', expr);
  assert.deepEqual(checkGrid({ gt: [{ path: 'arg.x.12.1.n' }, 0] }), []);
  assert.deepEqual(checkGrid({ gt: [{ path: 'result.2.1.n' }, 0] }), []);
  assert.equal(checkGrid({ gt: [{ path: 'arg.x.0.0' }, 1] })[0].code, 'condition.type');
  for (const path of ['arg.x.1.2', 'arg.x.1.1.q', 'result.0.0.n', 'arg.x.0.01', 'arg.x.01.0',
    'arg.x.-1.0', 'arg.x.4294967295.0', 'arg.x.1.x']) {
    assert.equal(checkGrid({ absent: { path } })[0]?.code, 'condition.path', path);
  }
});

test('вложенные объединения с общими ветвями и обратными ссылками не дублируют поддеревья', () => {
  const n = 1000;
  const types = Array.from({ length: n }, (_, i) =>
    ({ id: 'U' + i, kind: 'Union', variants: ['U' + (i + 1), 'U' + (i + 1)] }));
  types.push({ id: 'U' + n, kind: 'Model', properties: [{ name: 'active', type: 'boolean' }] });
  types[5].variants.push('U1');
  assert.deepEqual(check(types, 'U0', { path: 'arg.x.active' }), []);
  assert.equal(check(types, 'U0', { absent: { path: 'arg.x.typo' } })[0].code, 'condition.path');
  assert.equal(check(types, 'U0', { gt: [{ path: 'arg.x.active' }, 1] })[0].code, 'condition.type');
});

test('обратный порядок объявления длинной цепочки шагов и замыкающее ребро', () => {
  const n = 5000;
  const operations = ['run', 'step'].map(id => ({ id, parameters: [], returns: ['void'] }));
  const rules = Array.from({ length: n }, (_, i) => ({
    id: 'c' + i, owner: 'run', kind: 'call', args: ['S.' + i, 'step', i + 1 === n ? {} : { after: 'S.' + (i + 1) }],
  }));
  assert.deepEqual(analyzeSpec({ types: [], operations, rules }).diagnostics, []);
  rules.at(-1).args[2].after = 'S.0';
  const { diagnostics } = analyzeSpec({ types: [], operations, rules });
  assert.deepEqual(diagnostics.map(d => d.code), ['call.cycle']);
  assert.equal(diagnostics[0].rule, 'c' + (n - 1));
});
