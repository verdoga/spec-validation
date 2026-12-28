import { MultiDirectedGraph } from 'graphology';

export const protocolOf = member => member.slice(0, member.lastIndexOf('.'));

// Все пути здесь топологические. Значения и охраны проверяет поиск по трассам.
function reachable(starts, next) {
  const seen = new Set(starts);
  for (const id of seen) for (const to of next(id)) seen.add(to);
  return seen;
}

// Итеративный алгоритм Косарайю. Кадр хранит оставшихся соседей
// одной вершины. В плотном графе не ставим в стек копию кадра на каждое
// входящее ребро. Метрикам достаточно одной компоненты за раз.
export function* componentsOf(graph, nodes = graph.nodes(), allowed) {
  const seen = new Set(), order = [];
  function frame(id) {
    seen.add(id);
    return { id, next: graph.outNeighbors(id) };
  }
  for (const start of nodes) {
    if (seen.has(start)) continue;
    const stack = [frame(start)];
    while (stack.length) {
      const current = stack.at(-1);
      if (!current.next.length) {
        order.push(stack.pop().id);
        continue;
      }
      const child = current.next.pop();
      if (!seen.has(child) && (!allowed || allowed.has(child))) stack.push(frame(child));
    }
  }
  seen.clear();
  for (const start of order.reverse()) {
    if (seen.has(start)) continue;
    seen.add(start);
    const group = [start];
    for (const id of group) graph.forEachInNeighbor(id, child => {
      if (seen.has(child) || allowed && !allowed.has(child)) return;
      seen.add(child);
      group.push(child);
    });
    yield group;
  }
}

// Компоненты идут от источников к стокам. Этот порядок требуется при
// вычислении глубины графа вызовов и проверке параллельных шагов.
export function strongComponents(graph, states) {
  return Array.from(componentsOf(graph, states, states), members => members.sort());
}

function cycles(graph, states) {
  const closedCycles = [], openCycles = [];
  for (const members of strongComponents(graph, states)) {
    if (members.length === 1 && !graph.hasDirectedEdge(members[0], members[0])) continue;
    const component = new Set(members);
    const out = members.some(x => graph.outNeighbors(x).some(y => !component.has(y)));
    (out ? openCycles : closedCycles).push(members);
  }
  return { closedCycles, openCycles };
}

export function topology(ir, { reports = true } = {}) {
  const protocols = new Map(), types = new Map(ir.types.map(t => [t.id, t]));
  for (const rule of ir.rules) {
    if (rule.kind !== 'protocol') continue;
    const [initial, scope, options] = rule.args;
    const members = types.get(rule.owner)?.members ?? [];
    const graph = new MultiDirectedGraph();
    for (const id of members) graph.mergeNode(id);
    protocols.set(rule.owner, { rule, graph, members, initial, scope, terminal: options?.terminal ?? [] });
  }
  for (const rule of ir.rules) {
    if (rule.kind !== 'transition') continue;
    const [from, to] = rule.args;
    const graph = protocols.get(protocolOf(from))?.graph;
    if (graph?.hasNode(from) && graph.hasNode(to)) graph.addDirectedEdgeWithKey(rule.id, from, to);
  }
  if (!reports) return protocols;
  for (const p of protocols.values()) {
    const { initial, graph, terminal, members } = p;
    const reachableStates = reachable([initial], x => graph.outNeighbors(x));
    const endings = new Set(terminal);
    const canFinish = reachable(endings, x => graph.inNeighbors(x));
    const filter = fn => members.filter(x => reachableStates.has(x) && fn(x));
    p.report = {
      status: terminal.length ? 'evaluated' : 'not-evaluated',
      ...(!terminal.length && { reason: 'no-terminal' }),
      initial, terminal, reachable: [...reachableStates],
      unreachable: members.filter(x => !reachableStates.has(x)),
      canFinish: members.filter(x => canFinish.has(x)),
      withoutExit: terminal.length ? filter(x => !canFinish.has(x)) : [],
      deadEnds: filter(x => !graph.outDegree(x) && !endings.has(x)),
      ...cycles(graph, reachableStates),
    };
  }
  return protocols;
}

export function terminationReport(protocols) {
  const groups = [...protocols.values()].map(p => p.report);
  const sum = key => groups.reduce((n, p) => n + p[key].length, 0);
  const active = groups.filter(p => p.terminal.length);
  const total = groups.length;
  const status = !active.length ? 'not-evaluated' : total === active.length ? 'evaluated' : 'partial';
  return { status, ...(status !== 'evaluated' && { reason: total ? 'no-terminal' : 'no-protocol' }),
    total, evaluated: active.length, withoutExit: sum('withoutExit'),
    closedCycles: sum('closedCycles'), openCycles: sum('openCycles'),
    protocols: Object.fromEntries([...protocols].map(([name, p]) => [name, p.report])) };
}
