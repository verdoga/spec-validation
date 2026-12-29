import type { MultiDirectedGraph } from 'graphology';
import { contractGraph } from './contract-graph.mjs';
import type { Rule, Spec } from './model.mjs';

export const protocolOf = (member: string) => member.slice(0, member.lastIndexOf('.'));

// Все пути здесь топологические. Значения и охраны проверяет поиск по трассам.
// Множество одновременно служит очередью, общей для всех конечных состояний.
export function reachable(graph: MultiDirectedGraph, starts: Iterable<string>, direction: 'in' | 'out',
    missing: 'skip' | 'throw' = 'throw') {
  const seen = new Set<string>();
  for (const start of starts) {
    if (!graph.hasNode(start)) {
      // При прямом вызове topology без анализа сохраняем исключение и
      // текст Graphology. В анализе уже есть диагностика protocol.initial.
      if (missing === 'skip') continue;
      if (direction === 'in') graph.inNeighbors(start);
      else graph.outNeighbors(start);
    }
    seen.add(start);
  }
  const add = (target: string) => { seen.add(target); };
  if (direction === 'in') {
    for (const id of seen) graph.forEachInNeighbor(id, add);
  } else {
    for (const id of seen) graph.forEachOutNeighbor(id, add);
  }
  return seen;
}

// Граф влияния использует сами объекты в качестве вершин. Обходу
// достаточно двух операций проекции, без преобразования объектов в строки.
interface Neighbors<T> {
  outNeighbors(id: T): T[];
  forEachInNeighbor(id: T, visit: (neighbor: T) => void): void;
}

// Итеративный алгоритм Косарайю. Кадр хранит оставшихся соседей
// одной вершины. В плотном графе не ставим в стек копию кадра на каждое
// входящее ребро. Метрикам достаточно одной компоненты за раз.
export function componentsOf<T>(graph: Neighbors<T> & { nodes(): T[] },
  nodes?: Iterable<T>, allowed?: ReadonlySet<T>): Generator<T[]>;
export function componentsOf<T>(graph: Neighbors<T>, nodes: Iterable<T>, allowed?: ReadonlySet<T>): Generator<T[]>;
export function* componentsOf<T>(graph: Neighbors<T> & { nodes?(): T[] },
    nodes: Iterable<T> = graph.nodes!(), allowed?: ReadonlySet<T>) {
  const seen = new Set<T>(), order: T[] = [];
  function frame(id: T) {
    seen.add(id);
    return { id, next: graph.outNeighbors(id) };
  }
  for (const start of nodes) {
    if (seen.has(start)) continue;
    const stack = [frame(start)];
    while (stack.length) {
      const current = stack[stack.length - 1];
      if (!current.next.length) {
        order.push(current.id);
        stack.pop();
        continue;
      }
      const child = current.next.pop()!;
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
export function strongComponents(graph: MultiDirectedGraph, states?: ReadonlySet<string>) {
  return Array.from(componentsOf<string>(graph, states, states), members => members.sort());
}

function cycles(graph: MultiDirectedGraph, states: ReadonlySet<string>) {
  const closedCycles: string[][] = [], openCycles: string[][] = [];
  for (const members of strongComponents(graph, states)) {
    if (members.length === 1 && !graph.hasDirectedEdge(members[0], members[0])) continue;
    const component = new Set(members);
    const out = members.some(x => graph.outNeighbors(x).some(y => !component.has(y)));
    (out ? openCycles : closedCycles).push(members);
  }
  return { closedCycles, openCycles };
}

export interface TopologyReport {
  status: 'evaluated' | 'not-evaluated';
  reason?: 'no-terminal';
  initial: string;
  terminal: string[];
  reachable: string[];
  unreachable: string[];
  canFinish: string[];
  withoutExit: string[];
  deadEnds: string[];
  closedCycles: string[][];
  openCycles: string[][];
}

export interface ProtocolGraph {
  rule: Rule;
  graph: MultiDirectedGraph;
  members: string[];
  initial: string;
  scope?: string;
  terminal: string[];
}

export interface ProtocolTopology extends ProtocolGraph {
  report: TopologyReport;
}

export function topology(ir: Spec, options?: { reports?: true }): Map<string, ProtocolTopology>;
export function topology(ir: Spec, options: { reports?: boolean }): Map<string, ProtocolGraph>;
export function topology(ir: Spec, { reports = true } = {}) {
  const protocols = new Map<string, ProtocolGraph & { report?: TopologyReport }>();
  const types = new Map(ir.types.map(t => [t.id, t]));
  for (const rule of ir.rules) {
    if (rule.kind !== 'protocol') continue;
    const [initial, scope, options] = rule.args;
    const members = types.get(rule.owner)?.members ?? [];
    const graph = contractGraph();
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
    const reachableStates = reachable(graph, [initial], 'out');
    const endings = new Set(terminal);
    const canFinish = reachable(graph, endings, 'in');
    const filter = (fn: (id: string) => boolean) => members.filter(x => reachableStates.has(x) && fn(x));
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

export interface TerminationReport {
  status: 'evaluated' | 'partial' | 'not-evaluated';
  reason?: 'no-terminal' | 'no-protocol';
  total: number;
  evaluated: number;
  withoutExit: number;
  closedCycles: number;
  openCycles: number;
  protocols: Record<string, TopologyReport>;
}

export function terminationReport(protocols: ReadonlyMap<string, ProtocolTopology>): TerminationReport {
  const groups = [...protocols.values()].map(p => p.report);
  const sum = (key: 'withoutExit' | 'closedCycles' | 'openCycles') =>
    groups.reduce((n, p) => n + p[key].length, 0);
  const active = groups.filter(p => p.terminal.length);
  const total = groups.length;
  const status = !active.length ? 'not-evaluated' : total === active.length ? 'evaluated' : 'partial';
  return { status, ...(status !== 'evaluated' && { reason: total ? 'no-terminal' : 'no-protocol' }),
    total, evaluated: active.length, withoutExit: sum('withoutExit'),
    closedCycles: sum('closedCycles'), openCycles: sum('openCycles'),
    protocols: Object.fromEntries([...protocols].map(([name, p]) => [name, p.report])) };
}
