import assert from 'node:assert/strict';
import { test } from 'node:test';
import { conditionDag, restoreConditionDag } from '../src/condition-dag.mjs';
import { valueChecker } from '../src/feasibility-search.mjs';
import type { Spec } from '../src/model.mjs';
import { typeIndex } from '../src/trace-types.mjs';
import { invariantIndex } from '../src/value-invariants.mjs';

function repeated(levels: number, items: number) {
  let body: unknown = { gt: [{ path: 'item' }, 0] };
  for (let i = 0; i < levels; i++) body = { and: [body, body] };
  const condition = { forAll: [Array(items).fill(1), body] };
  restoreConditionDag(condition);
  return condition;
}

test('Инварианты совпадающих вариантов объединения сохраняют оба порога наблюдений', () => {
  const first = repeated(10, 100), second = repeated(14, 8);
  const ir: Spec = {
    operations: [], operationAliases: {}, diagnostics: [], formalizationExceptions: [],
    types: [
      { id: 'First', kind: 'Model', properties: [] },
      { id: 'Second', kind: 'Model', properties: [] },
      { id: 'Either', kind: 'Union', variants: ['First', 'Second'] },
    ],
    rules: ['First', 'Second'].map((type, i) => ({ id: type + '@invariant', kind: 'invariant', owner: type,
      subject: { kind: 'Model', type }, args: [i === 0 ? first : second],
      source: { file: 'union.tsp', line: i + 1, column: 1 } })),
  };
  const index = typeIndex(ir), check = valueChecker(ir, index, invariantIndex(ir, index));
  const result = check({}, 'Either', 'arg.value');
  assert.ok(result.error);
  assert.equal(result.reason, 'condition-unknown');
  assert.deepEqual(result.violations?.map(v => v.alternative), ['First', 'Second']);
  assert.deepEqual(result.limits, ['condition-evaluation-observations']);
  assert.deepEqual(result.observationThresholds, new Set([100_000, conditionDag(second)!.expandedNodes]));
});
