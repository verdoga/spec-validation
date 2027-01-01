import { componentsOf } from './termination.mjs';
import type { PartialDependencyRelation } from './partial-paths.mjs';

/** Индексы диагностик относятся к итоговому отчёту, зависимости — к этой таблице. */
export interface PartialCause {
  diagnosticIndices: number[];
  dependencies: number[];
  unknown?: true;
}

interface NearestBlocker {
  distance: number;
  diagnosticIndex: number;
  anchor: number;
  forwardCalls: number;
  next?: { node: number; relation: PartialDependencyRelation };
}

function relationPriority(relation: PartialDependencyRelation | undefined) {
  if (!relation) return -1;
  return (relation.direction === 'forward' ? 2 : 0) + Number(relation.kind === 'call');
}

/** Ребро идёт от потребителя к необходимой ему части контракта. */
export function dependencyGraph() {
  const outgoing: (Set<number> | undefined)[] = [];
  const incoming: (Map<number, PartialDependencyRelation | undefined> | undefined)[] = [];
  function node() {
    incoming.push(undefined);
    return outgoing.push(undefined) - 1;
  }
  function link(from: number, to: number | undefined, relation?: PartialDependencyRelation) {
    if (to === undefined || from === to) return;
    (outgoing[from] ??= new Set()).add(to);
    const users = incoming[to] ??= new Map();
    if (!users.has(from) || relationPriority(relation) > relationPriority(users.get(from))) {
      users.set(from, relation);
    }
  }
  function join(left: number, right: number | undefined, relation?: PartialDependencyRelation) {
    if (right === undefined) return;
    link(left, right, relation);
    link(right, left, relation && { ...relation, direction: 'reverse' });
  }
  function reached(roots: Iterable<number>, keep: (node: number) => boolean = () => true) {
    const visited = new Set(roots);
    for (const id of visited) for (const dependency of outgoing[id] ?? []) {
      if (keep(dependency)) visited.add(dependency);
    }
    return visited;
  }
  function blocked(seeds: ReadonlyMap<number, ReadonlySet<number>>, explain = false) {
    const visited = new Set(seeds.keys());
    const nearest = new Map<number, NearestBlocker>();
    if (explain) for (const [anchor, indices] of seeds) {
      let diagnosticIndex = Infinity;
      for (const index of indices) diagnosticIndex = Math.min(diagnosticIndex, index);
      nearest.set(anchor, { distance: 0, diagnosticIndex, anchor, forwardCalls: 0 });
    }
    // В порядке BFS все варианты с расстоянием d-1 известны до обработки
    // вершины на уровне d. Храним одно продолжение на вершину.
    for (const id of visited) for (const [user, relation] of incoming[id] ?? []) {
      visited.add(user);
      if (!explain || !relation) continue;
      const suffix = nearest.get(id)!, distance = suffix.distance + 1;
      const forwardCalls = suffix.forwardCalls + Number(relation.kind === 'call' && relation.direction === 'forward');
      const old = nearest.get(user);
      if (old && (old.distance < distance || old.distance === distance &&
        (old.forwardCalls > forwardCalls ||
          old.forwardCalls === forwardCalls && old.diagnosticIndex <= suffix.diagnosticIndex))) continue;
      nearest.set(user, { distance, forwardCalls, diagnosticIndex: suffix.diagnosticIndex, anchor: suffix.anchor,
        next: { node: id, relation } });
    }
    const graph = {
      outNeighbors(id: number) { return Array.from(outgoing[id] ?? []); },
      forEachInNeighbor(id: number, visit: (neighbor: number) => void) {
        for (const neighbor of incoming[id]?.keys() ?? []) visit(neighbor);
      },
    };
    const groups = [...componentsOf(graph, visited, visited)], causeByNode = new Map<number, number>();
    const causes: PartialCause[] = [];
    // Каждая циклическая группа получает один узел, потомки идут раньше потребителей.
    for (let i = groups.length - 1; i >= 0; i--) {
      const group = groups[i], diagnostics = new Set<number>(), dependencies = new Set<number>();
      for (const id of group) {
        for (const diagnostic of seeds.get(id) ?? []) diagnostics.add(diagnostic);
        for (const target of outgoing[id] ?? []) {
          const cause = causeByNode.get(target);
          if (cause !== undefined) dependencies.add(cause);
        }
      }
      const cause = !diagnostics.size && dependencies.size === 1 ? dependencies.values().next().value! : causes.length;
      if (cause === causes.length) causes.push({ diagnosticIndices: [...diagnostics], dependencies: [...dependencies] });
      for (const id of group) causeByNode.set(id, cause);
    }
    return { causes, causeByNode, nearest };
  }
  return { node, link, join, reached, blocked };
}

/** Один обход для объединения причин всех интересующих вывода целей. */
export function causeDiagnostics(causes: readonly PartialCause[], targets: Iterable<number>) {
  const visited = new Set(targets), indices = new Set<number>();
  for (const id of visited) {
    const cause = causes[id];
    if (!cause) continue;
    for (const index of cause.diagnosticIndices) indices.add(index);
    for (const child of cause.dependencies) visited.add(child);
  }
  return [...indices].sort((a, b) => a - b);
}

/** По каждой цели достаточно различать одну сгруппированную причину и несколько. */
export function solePartialCauses(causes: readonly PartialCause[], causeByDiagnostic: ReadonlyMap<number, number>) {
  const result = new Map<number, number>();
  for (const [id, cause] of causes.entries()) {
    if (cause.unknown) continue;
    let single: number | undefined, known = true;
    function include(group: number | undefined) {
      if (group === undefined || single !== undefined && single !== group) known = false;
      else single = group;
    }
    for (const index of cause.diagnosticIndices) include(causeByDiagnostic.get(index));
    for (const child of cause.dependencies) include(result.get(child));
    if (known && single !== undefined) result.set(id, single);
  }
  return result;
}
