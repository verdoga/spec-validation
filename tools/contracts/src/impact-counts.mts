import { componentsOf } from "./termination.mjs";
import type { ImpactCounts } from "./impact-model.mjs";
import type { DirectRoot, Observation, RuleEntry, Vertex } from "./impact-walk.mjs";

type Node = Vertex | DirectRoot;
type Column = Exclude<keyof ImpactCounts, 'indirect' | 'paths' | 'chains'>;
interface Projection {
  parents: number[][];
  parts: number[];
  columns: Partial<Record<Column, number[][]>>;
}

// Одно и то же правило может попасть в результат с вершины, с нескольких
// рёбер и из контекста операции. Запоминаем все компоненты, где оно видно.
function mark<T>(index: Map<T, number[]>, item: T, part: number) {
  const parts = index.get(item);
  if (!parts) index.set(item, [part]);
  else if (parts.at(-1) !== part) parts.push(part);
}

function projection(roots: Vertex[], direct: false): Projection;
function projection(roots: Node[], direct: true): Projection;
function projection(roots: Node[], direct: boolean): Projection {
  // componentsOf забирает соседей из массива по одному. Не отдаём ему
  // массив исходного графа, который понадобится для подробных путей.
  const outNeighbors = (node: Node): Vertex[] => direct
    ? node.operation ? [] : node.structural.slice()
    : node.edges!.map(arc => arc.to);
  const incoming = new Map<Node, Node[]>();
  function connect(node: Node, to: Vertex) {
    const sources = incoming.get(to);
    if (sources) sources.push(node);
    else incoming.set(to, [node]);
  }
  for (const root of roots) incoming.set(root, []);
  // При построении обратных связей копии списков соседей не нужны.
  for (const node of incoming.keys()) {
    if (!direct) for (const { to } of node.edges!) connect(node, to);
    else if (!node.operation) for (const to of node.structural) connect(node, to);
  }
  const graph = { outNeighbors,
    forEachInNeighbor: (node: Node, visit: (neighbor: Node) => void) => incoming.get(node)!.forEach(visit) };
  const rank = new Map<Node, number>(), parents: number[][] = [], operations: number[][] = [];
  const scenarios = new Map<Observation, number[]>(), rules = new Map<RuleEntry, number[]>();
  // Компоненты сильной связности идут от источников к стокам. Все
  // предшественники очередной компоненты к этому моменту уже известны.
  for (const group of componentsOf<Node>(graph, incoming.keys())) {
    const part = parents.length, previous = new Set<number>();
    for (const node of group) rank.set(node, part);
    for (const node of group) {
      for (const from of incoming.get(node)!) {
        const parent = rank.get(from)!;
        if (parent !== part) previous.add(parent);
      }
      if (node.operation) {
        operations.push([part]);
        for (const item of node.observations) mark(scenarios, item, part);
        if (!direct) for (const rule of node.context) mark(rules, rule, part);
      }
      if (direct) continue;
      if (node.rule) {
        mark(rules, node.rule, part);
        for (const item of node.observations) mark(scenarios, item, part);
      }
      for (const arc of node.edges!) if (arc.rule) mark(rules, arc.rule, part);
    }
    parents.push([...previous]);
  }
  const parts = roots.map(root => rank.get(root)!);
  if (direct) return { parents, parts, columns: { direct: operations, directScenarios: [...scenarios.values()] } };
  const columns: Record<'operations' | 'scenarios' | 'rules' | 'conditions' | 'transitions' | 'flows', number[][]> =
    { operations, scenarios: [...scenarios.values()], rules: [], conditions: [], transitions: [], flows: [] };
  for (const [rule, parts] of rules) {
    columns.rules.push(parts);
    if (rule.condition) columns.conditions.push(parts);
    if (rule.transition) columns.transitions.push(parts);
    if (rule.flow) columns.flows.push(parts);
  }
  return { parents, columns, parts };
}

function popcount(x: number) {
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

// Бит обозначает один элемент списка, даже если к нему ведут разные пути.
// Объединяем множества от стоков к источникам. Храним один блок битов
// (16 МиБ либо одно слово на компоненту) вместо всей матрицы достижимости.
function count({parents, columns, parts}: Projection, rows: ImpactCounts[]) {
  const n = parents.length;
  const largest = Math.max(...Object.values(columns).map(list => list.length));
  const stride = Math.min(Math.ceil(largest / 32), Math.max(1, Math.floor(4 * 1024 * 1024 / n)));
  const bits = new Uint32Array(n * stride), active = new Uint8Array(n), totals = new Uint32Array(n);
  for (const key of Object.keys(columns) as Column[]) {
    const list = columns[key]!;
    totals.fill(0);
    for (let start = 0; start < list.length; start += stride * 32) {
      const end = Math.min(list.length, start + stride * 32);
      const width = Math.ceil((end - start) / 32);
      for (let i = start; i < end; i++) for (const part of list[i]) {
        bits[part * width + ((i - start) >>> 5)] |= 1 << (i & 31);
        active[part] = 1;
      }
      for (let part = n - 1; part >= 0; part--) {
        if (!active[part]) continue;
        const offset = part * width;
        for (const parent of parents[part]) {
          const dest = parent * width;
          for (let j = 0; j < width; j++) bits[dest + j] |= bits[offset + j];
          active[parent] = 1;
        }
        for (let j = 0; j < width; j++) {
          totals[part] += popcount(bits[offset + j]);
          bits[offset + j] = 0;
        }
        active[part] = 0;
      }
    }
    for (let i = 0; i < rows.length; i++) rows[i][key] = totals[parts[i]];
  }
}

export function impactCounts(roots: Vertex[], directRoot: (node: Vertex) => Node): ImpactCounts[] {
  const rows = roots.map(() => ({
    operations: 0, direct: 0, indirect: 0, paths: 0, rules: 0, conditions: 0, transitions: 0,
    flows: 0, chains: 0, scenarios: 0, directScenarios: 0,
  }));
  count(projection(roots, false), rows);
  count(projection(roots.map(directRoot), true), rows);
  for (const row of rows) {
    row.indirect = row.operations - row.direct;
    row.paths = row.operations;
    // У каждого правила потока одна цепочка с любым числом вариантов.
    row.chains = row.flows;
  }
  return rows;
}
