import type { MultiDirectedGraph } from 'graphology';
import { contractGraph } from './contract-graph.mjs';
import { graphMetrics } from './analysis.mjs';
import { analyzeInputUsage } from './input-usage.mjs';
import { analyzeInputWidth, type InputAnalysisScope } from './input-width.mjs';
import { strongComponents, topology } from './termination.mjs';
import type { CallOptions } from './iterations.mjs';
import type { Operation, SourceLocation, Spec } from './model.mjs';

type Multiplicity = Pick<CallOptions, 'count' | 'forEach' | 'stopOn' | 'sequence' | 'key' | 'pauseOn' | 'observed'>;
interface Site extends Multiplicity {
  site: string;
  rule: string;
  source?: SourceLocation;
}
type Centrality = 'maxFanIn' | 'maxFanOut' | 'articulation';
export type ComplexityReport = ReturnType<typeof analyzeComplexity>;
export type ComplexityInputs = ReturnType<typeof analyzeComplexityInputs>;

// Точки сочленения в простой неориентированной проекции. Корень DFS
// обрабатываем отдельно. Явный стек выдерживает длинные цепочки вызовов.
function undirected(graph: MultiDirectedGraph) {
  const groups: string[][] = [], cuts = new Set<string>();
  const entered = new Map<string, number>(), low = new Map<string, number>();
  function frame(id: string, parent?: string) {
    low.set(id, entered.size);
    entered.set(id, entered.size);
    return { id, parent, children: 0, neighbors: graph.neighbors(id), index: 0 };
  }
  graph.forEachNode(root => {
    if (entered.has(root)) return;
    const group = [root], stack = [frame(root)];
    while (stack.length) {
      const current = stack[stack.length - 1], { id, parent } = current;
      if (current.index === current.neighbors.length) {
        stack.pop();
        if (parent === undefined) {
          if (current.children > 1) cuts.add(id);
        } else {
          const first = low.get(id)!;
          low.set(parent, Math.min(low.get(parent)!, first));
          if (parent !== root && first >= entered.get(parent)!) cuts.add(parent);
        }
        continue;
      }
      const neighbor = current.neighbors[current.index++];
      if (!entered.has(neighbor)) {
        current.children++;
        group.push(neighbor);
        stack.push(frame(neighbor, id));
      } else if (parent !== neighbor) {
        low.set(id, Math.min(low.get(id)!, entered.get(neighbor)!));
      }
    }
    groups.push(group.sort());
  });
  return { groups, cuts };
}

function projection(ir: Spec, behavior?: MultiDirectedGraph) {
  const graph = contractGraph<Record<string, never>, Site>();
  for (const operation of ir.operations) graph.addNode(operation.id);
  function add(owner: string, callee: string, site: string, options: Multiplicity | undefined, rule: string, source?: SourceLocation) {
    const { count, forEach, stopOn, sequence, key, pauseOn, observed } = options ?? {};
    const repeat = sequence !== undefined ? { sequence, key, ...(pauseOn && { pauseOn }), ...(observed && { observed }) }
      : forEach ? { forEach } : { count: count ?? 1 };
    graph.addDirectedEdge(owner, callee, { site, rule, source, ...repeat, ...(stopOn !== undefined && { stopOn }) });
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

/** Сигнатуры и обращения, доступные также при частичной проверке. */
export function analyzeComplexityInputs(ir: Spec, { scope = 'full', supportOperations }: {
  scope?: InputAnalysisScope; supportOperations?: readonly Operation[];
} = {}) {
  const usage = analyzeInputUsage(ir, { supportOperations });
  return { inputWidth: analyzeInputWidth(ir, { usage, scope }),
    inputUsage: { ...usage, scope, operationCount: usage.operations.length } };
}

/** Архитектурные метрики объявленных вызовов и входных сигнатур. */
export function analyzeComplexity(ir: Spec, { graphs, inputs = analyzeComplexityInputs(ir) }: {
  graphs?: { behavior?: MultiDirectedGraph }; inputs?: ComplexityInputs;
} = {}) {
  const graph = projection(ir, graphs?.behavior);
  const { groups, cuts } = undirected(graph);
  const scc = strongComponents(graph), part = new Map<string, number>(), cyclic = new Set<number>();
  const levels = scc.map(() => 0), cycles: string[][] = [];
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
      graph.forEachOutNeighbor(id, to => {
        edges++;
        if (to === id) loops++;
        const other = part.get(to)!;
        if (i !== other) levels[other] = Math.max(levels[other], levels[i] + 1);
      });
    }
  });
  let maxFanIn = 0, maxFanOut = 0;
  const nodes = ir.operations.map(op => {
    const { id } = op;
    const incoming = graph.inNeighbors(id).sort(), outgoing = graph.outNeighbors(id).sort();
    const fanIn = incoming.length, fanOut = outgoing.length;
    maxFanIn = Math.max(maxFanIn, fanIn);
    maxFanOut = Math.max(maxFanOut, fanOut);
    const component = part.get(id)!;
    return { id, source: op.source, incoming, outgoing, fanIn, fanOut,
      inCalls: graph.inDegree(id), outCalls: graph.outDegree(id),
      depth: levels[component], cyclic: cyclic.has(component), articulation: cuts.has(id) };
  });
  const central = [];
  for (const node of nodes) {
    const reasons: Centrality[] = [];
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
  return { status: 'evaluated' as const, operations, calls, edges, loops, components, groups, depth,
    scc: scc.length, cyclic: cycles.length, cycles, articulations: [...cuts].sort(),
    maxFanIn, maxFanOut, central, rank: calls - operations + components,
    pairRank: edges - operations + components,
    density: operations > 1 ? (edges - loops) / (operations * (operations - 1)) : 0,
    nodes, sites, protocols, ...inputs };
}
