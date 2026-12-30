import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeSpec } from '../src/analysis.mjs';
import { conditionKeys, syntacticPaths } from '../src/analysis-reads.mjs';
import { valueSignatures } from '../src/analysis-signatures.mjs';
import { normalizeLimits, withComputeLimits } from '../src/compute-limits.mjs';
import { restoreConditionDag } from '../src/condition-dag.mjs';
import { contractGraph } from '../src/contract-graph.mjs';
import { evaluateCondition, type ConditionEvaluation } from '../src/expression-run.mjs';
import { analyzeImpact, expandImpact } from '../src/impact.mjs';
import type { Rule, Spec, StructuralGraph } from '../src/model.mjs';

function dag<T extends object>(node: T): T {
  restoreConditionDag(node);
  return node;
}

const path = (value: string) => ({ path: value });
const greater = (name: string) => ({ gt: [path('arg.' + name), 0] });
const exists = (literal: unknown) => ({ exists: { literal } });
const tree = (expr: object): unknown => JSON.parse(JSON.stringify(expr));

test('Литерал после отказа по глубине измеряется заново в более мелком вхождении', () => {
  let value: unknown = true;
  for (let i = 0; i < 64; i++) value = { k: value };
  const expr = { or: [exists({ k: value }), exists(value)] };
  const limits = normalizeLimits({ 'condition-depth': 128 });
  withComputeLimits(limits, () => {
    assert.equal(evaluateCondition(tree(expr)), true);
    assert.equal(evaluateCondition(dag(expr)), true);
  });
});

test('Повторный отказ литерала сохраняет причину после короткого замыкания первой ветви', () => {
  const x = exists({ k: 'a'.repeat(65_537) });
  const expr = { and: [{ or: [x, true] }, x] };
  const plainTrace: ConditionEvaluation = {}, dagTrace: ConditionEvaluation = {};
  assert.equal(evaluateCondition(tree(expr), {}, undefined, plainTrace), null);
  assert.equal(evaluateCondition(dag(expr), {}, undefined, dagTrace), null);
  assert.deepEqual(plainTrace.limits, ['value-string-length']);
  assert.deepEqual(dagTrace, plainTrace);
});

const source = { file: 'main.tsp', line: 1, column: 1 };
const rule = (id: string, kind: string, args: unknown[], owner = 'go'): Rule => ({ id, kind, args, owner, source });
function specification(...rules: Rule[]): Spec {
  return {
    operations: [{ id: 'go', parameters: ['a', 'b'].map(name => ({ name, type: 'int32', optional: false })), returns: ['void'] }],
    rules, diagnostics: [], types: [], operationAliases: {}, formalizationExceptions: [],
  };
}

test('Точечная проверка находит условие с существенным операндом после 9000 повторных рёбер', () => {
  const first = greater('a'), last = greater('b');
  const expr = { and: [...Array(9_000).fill(first), last] };
  const signature = valueSignatures();
  const tailKey = 'term:' + signature(last);
  assert.deepEqual([...syntacticPaths(expr)], ['arg.a']);
  assert.equal(conditionKeys(expr, signature).has(tailKey), false);

  dag(expr);
  assert.deepEqual([...syntacticPaths(expr)], ['arg.a', 'arg.b']);
  assert.equal(conditionKeys(expr, signature).has(tailKey), true);
  const ir = specification(rule('first', 'requires', [expr]), rule('last', 'requires', [{ le: [path('arg.b'), 0] }]));
  const full = analyzeSpec(ir);
  const focused = analyzeSpec(ir, { rule: 'last' });
  assert.deepEqual(full.diagnostics.map(d => [d.rule, d.code]), [['first', 'condition.contradiction']]);
  assert.deepEqual(focused.diagnostics, full.diagnostics);
  assert.deepEqual(focused.focus?.dependencies.rules, ['first']);
});

test('Влияние протокола учитывает позднее чтение пути после общей ветви DAG', () => {
  const reads = (name: string) => ({ eq: [path('state.' + name), 'Idle'] });
  let prefix: object = reads('P');
  for (let i = 0; i < 15; i++) prefix = { or: [prefix, prefix] };
  const condition = dag({ and: [prefix, reads('Q')] });
  const ir = specification(rule('p', 'protocol', ['P.Idle'], 'P'), rule('q', 'protocol', ['Q.Idle'], 'Q'),
    rule('condition', 'requires', [condition]));
  const structural: StructuralGraph = contractGraph();
  const graphs = { structural, behavior: contractGraph(), data: contractGraph() };
  const result = analyzeImpact(ir, { graphs, targets: ['Q'] });
  assert.deepEqual(result.diagnostics, []);
  const details = expandImpact(result, 'Q');
  assert.ok(details.operations.includes('go'));
  assert.ok(details.paths.some(p => p.operation === 'go' && p.steps.some(s => s.kind === 'operand')));
});
