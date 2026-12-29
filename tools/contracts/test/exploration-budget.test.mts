import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyzeBoundaries } from '../src/boundaries.mjs';
import { exploreBehavior } from '../src/exploration.mjs';
import type { Spec } from '../src/model.mjs';

test('Повторяющиеся границы пробуются один раз, свидетельство пропуска сохраняется при росте бюджета', () => {
  const source = { file: 'probe.tsp', line: 1, column: 1 };
  const terminal = ['P.Low', 'P.High'];
  const ir: Spec = {
    types: [{ kind: 'Enum', id: 'P', members: ['P.Ready', ...terminal], values: ['Ready', 'Low', 'High'] }],
    operations: [{ id: 'decide', returns: ['void'], source,
      parameters: [{ name: 'n', type: 'int32', optional: false, minValue: 0, maxValue: 2 }] }],
    rules: [
      { id: 'p', kind: 'protocol', owner: 'P', args: ['P.Ready', undefined, { terminal }], source },
      ...['lt', 'gt'].map((op, i) => ({ id: op, kind: 'transition', owner: 'decide', source,
        args: ['P.Ready', terminal[i], 'void', { when: { [op]: [{ path: 'arg.n' }, 1] } }] })),
    ],
    operationAliases: {}, formalizationExceptions: [], diagnostics: [],
  };
  const boundaries = analyzeBoundaries(ir);
  const values = boundaries.points.filter(p => p.available).map(p => p.value);
  assert.deepEqual([...new Set(values)], [0, 1, 2]);
  assert.ok(values.length > 3);
  function search(budget: number) {
    const { reachability, counterexamples } = exploreBehavior(ir, { boundaries, budget });
    assert.ok('protocols' in reachability && 'results' in counterexamples);
    assert.equal(reachability.attempts, budget);
    return { reachability, results: counterexamples.results };
  }
  const partial = search(2);
  assert.deepEqual(partial.reachability.limits, ['budget']);
  assert.deepEqual(partial.reachability.protocols.P.unknown, ['P.High']);
  assert.equal(partial.results.length, 1);
  const [gap] = partial.results;
  assert.equal(gap.code, 'exploration.gap');
  assert.deepEqual(gap.steps.map(step => step.arguments), [{ n: 1 }]);
  assert.deepEqual(gap.alternatives?.map(a => a.target), terminal);
  const full = search(3);
  assert.equal(full.reachability.truncated, false);
  assert.deepEqual(full.reachability.protocols.P.confirmed, ['P.Ready', ...terminal]);
  assert.deepEqual(full.results, partial.results);
});
