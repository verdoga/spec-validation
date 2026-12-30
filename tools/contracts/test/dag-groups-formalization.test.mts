import assert from 'node:assert/strict';
import test from 'node:test';
import { conditionDag, restoreConditionDag } from '../src/condition-dag.mjs';
import { evaluateCondition } from '../src/conditions.mjs';
import { analyzeFormalization, applicable } from '../src/formalization.mjs';
import type { Rule, Spec } from '../src/model.mjs';

const path = (value: string) => ({ path: value });
const bind = (value: number, body: object) => ({ let: ['x', value, body] });
const unequal = () => ({ xor: [path('arg.p'), path('arg.p')] });
const check = () => ({ eq: [path('x'), 1] });
const source = { file: 'main.tsp', line: 1, column: 1 };
const rule = (kind: string, expr: unknown): Rule => ({ id: kind, owner: 'go', kind, args: [expr], source });

function specification(item: Rule): Spec {
  return {
    operations: [{ id: 'go', parameters: ['p', 'b'].map(name => ({ name, type: 'boolean', optional: false })), returns: ['void'] }],
    types: [], rules: [item], diagnostics: [], operationAliases: {}, formalizationExceptions: [],
  };
}

function dag(parts: object[]) {
  let repeated: object = { literal: true };
  for (let i = 0; i < 14; i++) repeated = { and: [repeated, repeated] };
  const expr = { and: [repeated, ...parts] };
  restoreConditionDag(expr);
  return expr;
}

test('Формализуемость требует достижимой ветви для каждого вхождения общей охраны if', () => {
  const guard = check(), failure = unequal();
  const branches = (a: number, b: number) => [
    bind(a, { if: [guard, failure, path('arg.b')] }),
    bind(b, { if: [guard, path('arg.b'), failure] }),
  ];
  const tree = JSON.parse(JSON.stringify({ and: branches(1, 2) }));
  const expression = dag(branches(1, 2));
  assert.ok(conditionDag(expression));
  assert.equal(evaluateCondition(tree), null);
  assert.equal(evaluateCondition(expression), null);
  for (const kind of ['requires', 'ensures']) {
    assert.equal(applicable(rule(kind, tree)), false);
    const assertion = rule(kind, expression);
    assert.equal(applicable(assertion), false);
    const report = analyzeFormalization(specification(assertion));
    assert.equal(report.operations.covered, 0);
    assert.deepEqual(report.operations.missing.map(item => item.id), ['go']);
    if (kind === 'requires') assert.equal(report.matrix[0].inputs.requirements.evidence[0].status, 'inapplicable');
  }

  const possible = rule('requires', dag(branches(2, 1)));
  assert.equal(applicable(possible), true);
  assert.equal(analyzeFormalization(specification(possible)).matrix[0].inputs.requirements.evidence[0].status, 'checkable');
});

test('Возможные ответы используют факты в not, implies, or и теле локальной функции', () => {
  const guard = check();
  const fn = { define: [{ name: 'accept', params: [], body: guard }, { call: ['accept'] }] };
  const parts = [
    bind(1, { implies: [{ not: { not: fn } }, unequal()] }),
    bind(2, { or: [fn, unequal()] }),
  ];
  const expression = dag(parts);
  assert.equal(evaluateCondition(expression), null);
  assert.equal(applicable(rule('requires', expression)), false);
});
