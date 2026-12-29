import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MultiDirectedGraph } from 'graphology';
import { analyzeSpec, graphMetrics } from '../src/analysis.mjs';
import { strongComponents, topology } from '../src/termination.mjs';
import type { Rule, Spec } from '../src/model.mjs';

const source = (line: number) => ({ file: 'protocol.tsp', line, column: 1 });

function protocol(members: string[], initial: string, terminal: string[]): Spec {
  return {
    types: [{ id: 'P', kind: 'Enum', members, values: members.map(name => name.slice(2)) }],
    rules: [{ id: 'start', owner: 'P', kind: 'protocol', source: source(1), args: [initial, undefined, { terminal }] }],
    operations: [], operationAliases: {}, diagnostics: [], formalizationExceptions: [],
  };
}

test('Метрики учитывают параллельные рёбра, петли и изолированные вершины после экспорта', () => {
  const graph = new MultiDirectedGraph();
  assert.deepEqual(graphMetrics(graph), {
    nodes: 0, edges: 0, components: 0, scc: 0, cyclic: 0, branches: 0, fanIn: 0, fanOut: 0, rank: 0,
  });
  for (const id of 'ABCDEF') graph.addNode(id);
  for (const [a, b] of ['AB', 'AB', 'BA', 'BC', 'CC', 'DD', 'CE']) graph.addDirectedEdge(a, b);
  const copy = MultiDirectedGraph.from(JSON.parse(JSON.stringify(graph.export())));
  for (const g of [graph, copy]) {
    assert.deepEqual(graphMetrics(g), {
      nodes: 6, edges: 7, components: 3, scc: 5, cyclic: 3, branches: 3, fanIn: 2, fanOut: 2, rank: 4,
    });
    assert.deepEqual(strongComponents(g, new Set('ABC')), [['A', 'B'], ['C']]);
  }
});

test('Обратный обход учитывает оба окончания, открытый и закрытый циклы различаются', () => {
  const members = ['P.A', 'P.B', 'P.C', 'P.D', 'P.End', 'P.Fail', 'P.Trap', 'P.Isolated'];
  const ir = protocol(members, 'P.A', ['P.End', 'P.Fail']);
  const edges = [['A', 'B'], ['A', 'C'], ['B', 'B'], ['B', 'End'], ['C', 'D'], ['C', 'Trap'],
    ['D', 'Fail'], ['Trap', 'Trap']];
  for (const [i, [a, b]] of edges.entries()) {
    ir.rules.push({ id: 'r' + i, owner: 'move', kind: 'transition', source: source(i + 2),
      args: ['P.' + a, 'P.' + b, 'void'] });
  }
  const { report } = topology(ir).get('P')!;
  assert.deepEqual(report.reachable, ['P.A', 'P.B', 'P.C', 'P.End', 'P.D', 'P.Trap', 'P.Fail']);
  assert.deepEqual(report.unreachable, ['P.Isolated']);
  assert.deepEqual(report.canFinish, members.slice(0, 6));
  assert.deepEqual(report.withoutExit, ['P.Trap']);
  assert.deepEqual(report.closedCycles, [['P.Trap']]);
  assert.deepEqual(report.openCycles, [['P.B']]);
});

test('Неизвестное начальное состояние даёт диагностику анализа и прежнюю ошибку прямого вызова', () => {
  const invalid = protocol(['P.A', 'P.B'], 'P.missing', ['P.B']);
  const { diagnostics, metrics } = analyzeSpec(invalid);
  assert.deepEqual(diagnostics.map(d => d.code), ['protocol.initial', 'protocol.unreachable', 'protocol.unreachable']);
  assert.deepEqual(metrics.protocols.P.unreachable, ['P.A', 'P.B']);
  assert.throws(() => topology(invalid), { name: 'NotFoundGraphError', message: /Graph\.outNeighbors:.*P\.missing/ });
  assert.throws(() => topology(protocol(['P.A'], 'P.A', ['P.missing'])),
    { name: 'NotFoundGraphError', message: /Graph\.inNeighbors:.*P\.missing/ });
});

test('Перемежающиеся исходы проверяются в порядке первых правил с исходными координатами', () => {
  const ir = protocol(['P.A', 'P.B'], 'P.A', ['P.B']);
  const parameters = ['x', 'y'].map(name => ({ name, type: 'boolean', optional: false }));
  ir.operations.push({ id: 'run', returns: ['first', 'second', 'missing'], parameters });
  const guards = [['second', 'x'], ['first', 'y'], ['second', 'y'], ['first', 'x']];
  ir.rules.push(...guards.map(([outcome, name], i): Rule => ({
    id: 'r' + i, owner: 'run', kind: 'transition', source: source(i + 2),
    args: ['P.A', 'P.B', outcome, {}, { path: 'arg.' + name }],
  })));
  const { diagnostics } = analyzeSpec(ir);
  assert.deepEqual(diagnostics.map(d => [d.code, d.rule, d.otherRule, d.source?.line]), [
    ['transition.missing', 'r0', undefined, 2],
    ['transition.gap', 'r0', undefined, 2],
    ['transition.overlap', 'r2', 'r0', 4],
    ['transition.gap', 'r1', undefined, 3],
    ['transition.overlap', 'r3', 'r1', 5],
  ]);
  assert.deepEqual(diagnostics[1].witness, { arg: { x: false, y: false } });
  assert.deepEqual(diagnostics[4].witness, { arg: { x: true, y: true } });
});
