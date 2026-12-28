import { MultiDirectedGraph } from 'graphology';
import { graphMetrics } from './analysis.mjs';
import { strongComponents, topology } from './termination.mjs';

// Точки сочленения в простой неориентированной проекции. Корень DFS
// обрабатываем отдельно. Явный стек выдерживает длинные цепочки вызовов.
function undirected(graph) {
  const groups = [], cuts = new Set(), entered = new Map(), low = new Map();
  function frame(id, parent) {
    entered.set(id, entered.size);
    low.set(id, entered.get(id));
    return { id, parent, children: 0, next: graph.neighbors(id).values() };
  }
  for (const root of graph.nodes()) {
    if (entered.has(root)) continue;
    const group = [root], stack = [frame(root)];
    while (stack.length) {
      const current = stack.at(-1), { id, parent } = current;
      const { done, value: neighbor } = current.next.next();
      if (done) {
        stack.pop();
        if (parent === undefined) {
          if (current.children > 1) cuts.add(id);
        } else {
          low.set(parent, Math.min(low.get(parent), low.get(id)));
          if (parent !== root && low.get(id) >= entered.get(parent)) cuts.add(parent);
        }
      } else if (!entered.has(neighbor)) {
        current.children++;
        group.push(neighbor);
        stack.push(frame(neighbor, id));
      } else if (parent !== neighbor) {
        low.set(id, Math.min(low.get(id), entered.get(neighbor)));
      }
    }
    groups.push(group.sort());
  }
  return { groups, cuts };
}

function projection(ir, behavior) {
  const graph = new MultiDirectedGraph();
  for (const operation of ir.operations) graph.addNode(operation.id);
  function add(owner, callee, site, options, rule, source) {
    const { count, forEach } = options ?? {};
    graph.addDirectedEdge(owner, callee, { site, rule, source, ...(forEach ? {forEach} : {count: count ?? 1}) });
  }
  if (behavior) {
    behavior.forEachEdge((key, attrs, owner, target) => {
      if (attrs.kind === 'call') add(owner, attrs.callee, behavior.getNodeAttribute(target, 'step'),
        attrs.options, attrs.rule, attrs.source);
    });
  } else {
    for (const r of ir.rules) {
      if (r.kind === 'call') add(r.owner, r.args[1], r.args[0], r.args[2], r.id, r.source);
    }
  }
  return graph;
}

/** Архитектурные метрики объявленных вызовов. Структурный импорт
 *  сам по себе не считается взаимодействием операций. */
export function analyzeComplexity(ir, { graphs } = {}) {
  const graph = projection(ir, graphs?.behavior);
  const { groups, cuts } = undirected(graph);
  const scc = strongComponents(graph), part = new Map(), cyclic = new Set();
  const levels = scc.map(() => 0), cycles = [];
  scc.forEach((members, i) => {
    for (const id of members) part.set(id, i);
    if (members.length > 1 || graph.hasDirectedEdge(members[0], members[0])) {
      cycles.push(members);
      cyclic.add(i);
    }
  });
  let edges = 0, loops = 0, depth = 0;
  scc.forEach((members, i) => {
    depth = Math.max(depth, levels[i]);
    for (const id of members) {
      for (const to of graph.outNeighbors(id)) {
        edges++;
        if (to === id) loops++;
        const other = part.get(to);
        if (i !== other) levels[other] = Math.max(levels[other], levels[i] + 1);
      }
    }
  });
  let maxFanIn = 0, maxFanOut = 0;
  const nodes = ir.operations.map(op => {
    const { id } = op;
    const incoming = graph.inNeighbors(id).sort(), outgoing = graph.outNeighbors(id).sort();
    const fanIn = incoming.length, fanOut = outgoing.length;
    maxFanIn = Math.max(maxFanIn, fanIn);
    maxFanOut = Math.max(maxFanOut, fanOut);
    return { id, source: op.source, incoming, outgoing, fanIn, fanOut,
      inCalls: graph.inDegree(id), outCalls: graph.outDegree(id),
      depth: levels[part.get(id)], cyclic: cyclic.has(part.get(id)), articulation: cuts.has(id) };
  });
  const central = [];
  for (const node of nodes) {
    const reasons = [];
    if (node.fanIn && node.fanIn === maxFanIn) reasons.push('maxFanIn');
    if (node.fanOut && node.fanOut === maxFanOut) reasons.push('maxFanOut');
    if (node.articulation) reasons.push('articulation');
    if (reasons.length) central.push({ operation: node.id, reasons });
  }
  const sites = graph.mapEdges((key, attrs, from, to) => ({ from, to, ...attrs }));
  const protocols = Object.fromEntries([...topology(ir, { reports: false })].map(([name, p]) => {
    const metrics = graphMetrics(p.graph);
    let decisions = 0;
    for (const id of p.members) decisions += Math.max(0, p.graph.outDegree(id) - 1);
    return [name, { states: metrics.nodes, transitions: metrics.edges, cyclic: metrics.cyclic,
      branches: metrics.branches, excessChoices: decisions, rank: metrics.rank }];
  }));
  const operations = graph.order, calls = graph.size, components = groups.length;
  return { status: 'evaluated', operations, calls, edges, loops, components, groups, depth,
    scc: scc.length, cyclic: cycles.length, cycles, articulations: [...cuts].sort(),
    maxFanIn, maxFanOut, central, rank: calls - operations + components,
    pairRank: edges - operations + components,
    density: operations > 1 ? (edges - loops) / (operations * (operations - 1)) : 0,
    nodes, sites, protocols };
}
