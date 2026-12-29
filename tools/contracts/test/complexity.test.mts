import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { compileSpec } from '../src/compiler.mjs';
import { analyzeSpec } from '../src/analysis.mjs';
import { analyzeComplexity } from '../src/complexity.mjs';

function model(n: number, edges: [number, number, number?][]) {
  return {
    types: [],
    operations: Array.from({length: n}, (_, i) => ({ id: 'm' + i, returns: ['void'], parameters: [] })),
    rules: edges.map(([a, b, count], i) => ({ id: 'r' + i, owner: 'm' + a, kind: 'call',
      args: ['Place.site' + i, 'm' + b, count ? { count } : {}] })),
  };
}

test('повтор места, кратность и обратная связь считаются раздельно', () => {
  const ir = model(5, [[0, 1, 4], [0, 1], [1, 2], [2, 1], [2, 3], [3, 3]]);
  const r = analyzeComplexity(ir);
  assert.deepEqual(r, analyzeComplexity(ir, { graphs: analyzeSpec(ir) }));
  assert.deepEqual([r.operations, r.calls, r.edges, r.loops], [5, 6, 5, 1]);
  assert.deepEqual(r.sites.map(s => s.count), [4, 1, 1, 1, 1, 1]);
  assert.equal(r.density, 4 / 20);
  assert.equal(r.rank, 3);
  assert.equal(r.pairRank, 2);
  assert.equal(r.components, 2);
  assert.equal(r.scc, 4);
  assert.deepEqual(r.cycles, [['m1', 'm2'], ['m3']]);
  assert.deepEqual(r.articulations, ['m1', 'm2']);
  assert.deepEqual(r.nodes.map(n => [n.id, n.depth, n.fanIn, n.fanOut]), [
    ['m0', 0, 0, 1], ['m1', 1, 2, 1], ['m2', 1, 1, 2], ['m3', 2, 2, 1], ['m4', 0, 0, 0],
  ]);
  assert.equal(r.nodes[1].inCalls, 3);
  assert.equal(r.depth, 2);
  assert.deepEqual(r.central.find(x => x.operation === 'm2').reasons, ['maxFanOut','articulation']);
});

test('узлы сочленения у корня, в ромбе, в несвязных и пустых графах', () => {
  const star = analyzeComplexity(model(4, [[0,1],[0,2],[0,3]]));
  assert.deepEqual(star.articulations, ['m0']);
  assert.equal(star.maxFanOut, 3);
  const diamond = analyzeComplexity(model(4, [[0,1],[0,2],[1,3],[2,3]]));
  assert.deepEqual(diamond.articulations, []);
  assert.equal(diamond.rank, 1);
  assert.equal(diamond.cyclic, 0);
  for (const n of [0, 1, 3]) {
    const graph = analyzeComplexity(model(n, []));
    assert.deepEqual([graph.density, graph.rank, graph.depth], [0, 0, 0]);
    assert.equal(graph.components, n);
    assert.deepEqual(graph.central, []);
  }
});

test('объявленный протокол и места вызовов извлечены из настоящего контракта', async () => {
  const root = fileURLToPath(new URL('../examples/bulletin/', import.meta.url));
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  const graphs = analyzeSpec(ir);
  const r = analyzeComplexity(ir, { graphs });
  assert.equal(r.maxFanOut, 5);
  assert.deepEqual(r.articulations, ['Bulletin.release']);
  assert.equal(r.sites.find(s => s.site === 'Bulletin.Step.copy').count, 2);
  assert.ok(r.sites.every(s => s.source.file === 'main.tsp'));
  assert.deepEqual(r.protocols['Bulletin.Phase'], {
    states: 2, transitions: 1, cyclic: 0, branches: 0, excessChoices: 0, rank: 0,
  });
});

test('длинная цепочка обрабатывается без рекурсивных вызовов', () => {
  const n = 10000;
  const r = analyzeComplexity(model(n, Array.from({ length:n - 1 }, (_, i) => [i, i+1])));
  assert.equal(r.depth, n - 1);
  assert.equal(r.articulations.length, n - 2);
  assert.equal(r.scc, n);
  assert.equal(r.rank, 0);
});
