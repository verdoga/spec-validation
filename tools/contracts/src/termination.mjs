import { MultiDirectedGraph } from 'graphology';

export const protocolOf = member => member.slice(0, member.lastIndexOf('.'));

// Все пути здесь топологические. Значения и охраны проверяет поиск по трассам.
function reachable(starts, next) {
  const seen = new Set(starts);
  for (const id of seen) for (const to of next(id)) seen.add(to);
  return seen;
}

// Итеративный алгоритм Косарайю. Возвращает компоненты в порядке
// от источников к стокам, его также использует проекция вызовов.
export function strongComponents(graph, states = new Set(graph.nodes())) {
  const seen = new Set(), order = [];
  for (const start of states) {
    const stack = [[start, false]];
    while (stack.length) {
      const [x, done] = stack.pop();
      if (done) { order.push(x); continue; }
      if (seen.has(x)) continue;
      seen.add(x);
      stack.push([x, true]);
      for (const y of graph.outNeighbors(x)) if (!seen.has(y)) stack.push([y, false]);
    }
  }
  seen.clear();
  const groups = [];
  for (const start of order.reverse()) {
    if (seen.has(start)) continue;
    const component = reachable([start], x =>
      graph.inNeighbors(x).filter(y => states.has(y) && !seen.has(y)));
    for (const x of component) seen.add(x);
    groups.push([...component].sort());
  }
  return groups;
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

export function topology(ir) {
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
  for (const p of protocols.values()) {
    const { initial, graph, terminal, members } = p;
    const reachableStates = reachable([initial], x => graph.outNeighbors(x));
    const canFinish = reachable(terminal, x => graph.inNeighbors(x));
    const filter = fn => members.filter(x => reachableStates.has(x) && fn(x));
    p.report = {
      status: terminal.length ? 'evaluated' : 'not-evaluated',
      ...(!terminal.length && { reason: 'no-terminal' }),
      initial, terminal, reachable: [...reachableStates],
      unreachable: members.filter(x => !reachableStates.has(x)),
      canFinish: members.filter(x => canFinish.has(x)),
      withoutExit: terminal.length ? filter(x => !canFinish.has(x)) : [],
      deadEnds: filter(x => !graph.outDegree(x) && !terminal.includes(x)),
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
