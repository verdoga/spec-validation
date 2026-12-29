import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MultiDirectedGraph } from 'graphology';
import { analyzeSpec } from '../src/analysis.mjs';
import { analyzeComplexity } from '../src/complexity.mjs';
import { expandImpact } from '../src/impact.mjs';
import { impactWalker } from '../src/impact-walk.mjs';
import type { ImpactData, ImpactReport } from '../src/impact-model.mjs';
import type { Spec } from '../src/model.mjs';

test('При равных путях сохраняются первое ребро и порядок правил после раскрытия отчёта', () => {
  const source = { file: 'routes.tsp', line: 1, column: 1 };
  const data: ImpactData = {
    operations: ['use'], invocations: {}, flows: [],
    rules: ['r1', 'r2'].map(id => ({ id, owner: 'use', kind: 'call', source, evidence: [] })),
    dependencies: [
      { source: 'start', target: 'b', graph: 'behavior', kind: 'call', rule: 'r2' },
      { source: 'start', target: 'b', graph: 'data', kind: 'flow', rule: 'r1' },
      { source: 'start', target: 'a', graph: 'structural', kind: 'hasType' },
      { source: 'b', target: 'use', graph: 'behavior', kind: 'invokes' },
      { source: 'a', target: 'use', graph: 'structural', kind: 'hasParameter' },
      { source: 'use', target: 'b', graph: 'behavior', kind: 'call', rule: 'r2' },
    ],
  };
  const index = impactWalker(data);
  const [counts] = index.batch(['start']);
  const report: ImpactReport = {
    ...data, scenarios: [], status: 'evaluated', total: 1, processed: 1, truncated: false,
    mode: 'compact', results: [{ target: 'start', counts }], diagnostics: [],
  };
  const detail = expandImpact(JSON.parse(JSON.stringify(report)), 'start');
  assert.deepEqual(detail, index.details('start'));
  assert.deepEqual(detail.paths[0].steps, [data.dependencies[0], data.dependencies[3]]);
  assert.deepEqual(detail.rules, ['r2', 'r1']);
  assert.deepEqual(detail.direct, ['use']);
  assert.equal(counts.direct, 1);
  assert.equal(counts.rules, 2);
});

test('Параллельные вызовы, петли и изолированные операции сохраняют метрики при импорте графа', () => {
  const ir: Spec = {
    operations: [...'abcd'].map(id => ({ id, parameters: [], returns: ['void'] })),
    rules: ['ab', 'ab', 'ba', 'bb', 'bc'].map(([owner, callee], i) => ({
      id: 'r' + i, kind: 'call', owner, args: ['Step.s' + i, callee],
      source: { file: 'routes.tsp', line: i + 1, column: 1 },
    })),
    operationAliases: {}, types: [], formalizationExceptions: [], diagnostics: [],
  };
  const { behavior } = analyzeSpec(ir);
  const copy = MultiDirectedGraph.from(JSON.parse(JSON.stringify(behavior.export())));
  const actual = analyzeComplexity(ir, { graphs: { behavior: copy } });
  assert.deepEqual(actual, analyzeComplexity(ir));
  assert.deepEqual([actual.calls, actual.edges, actual.loops, actual.components], [5, 4, 1, 2]);
  assert.deepEqual(actual.articulations, ['b']);
  assert.deepEqual(actual.nodes.map(node => node.depth), [0, 0, 1, 0]);
});
