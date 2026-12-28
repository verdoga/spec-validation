import {componentsOf} from "./termination.mjs";

// Одно и то же правило может попасть в результат с вершины, с нескольких
// рёбер и из контекста операции. Запоминаем все компоненты, где оно видно.
function mark(index, item, part) {
  const parts = index.get(item);
  if (!parts) index.set(item, [part]);
  else if (parts.at(-1) !== part) parts.push(part);
}

function projection(roots, direct) {
  // componentsOf забирает соседей из массива по одному. Не отдаём ему
  // массив исходного графа, который понадобится для подробных путей.
  const outNeighbors = direct ? node => node.operation ? [] : node.structural.slice()
    : node => node.edges.map(arc => arc.to);
  const incoming = new Map();
  for (const root of roots) incoming.set(root, []);
  for (const node of incoming.keys()) for (const to of outNeighbors(node)) {
    if (!incoming.has(to)) incoming.set(to, []);
    incoming.get(to).push(node);
  }
  const graph = {outNeighbors, forEachInNeighbor:(node, visit) => incoming.get(node).forEach(visit)};
  const rank = new Map(), parents = [], operations = [], scenarios = new Map(), rules = new Map();
  // Компоненты сильной связности идут от источников к стокам. Все
  // предшественники очередной компоненты к этому моменту уже известны.
  for (const group of componentsOf(graph, incoming.keys())) {
    const part = parents.length, previous = new Set();
    for (const node of group) rank.set(node, part);
    for (const node of group) {
      for (const from of incoming.get(node)) if (rank.get(from) !== part) previous.add(rank.get(from));
      if (node.operation) {
        operations.push([part]);
        for (const item of node.observations) mark(scenarios, item, part);
        if (!direct) for (const rule of node.context) mark(rules, rule, part);
      }
      if (direct) continue;
      if (node.rule) mark(rules, node.rule, part);
      for (const arc of node.edges) if (arc.rule) mark(rules, arc.rule, part);
    }
    parents.push([...previous]);
  }
  const columns = direct ? {direct:operations, directScenarios:[...scenarios.values()]}
    : {operations, scenarios:[...scenarios.values()], rules:[], conditions:[], transitions:[], flows:[]};
  for (const [rule, parts] of rules) {
    columns.rules.push(parts);
    if (rule.condition) columns.conditions.push(parts);
    if (rule.transition) columns.transitions.push(parts);
    if (rule.flow) columns.flows.push(parts);
  }
  return {parents, columns, parts:roots.map(root => rank.get(root))};
}

function popcount(x) {
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

// Бит обозначает один элемент списка, даже если к нему ведут разные пути.
// Объединяем множества от стоков к источникам. Храним один блок битов
// (16 МиБ либо одно слово на компоненту) вместо всей матрицы достижимости.
function count({parents, columns, parts}, rows) {
  const n = parents.length;
  const largest = Math.max(...Object.values(columns).map(list => list.length));
  const stride = Math.min(Math.ceil(largest / 32), Math.max(1, Math.floor(4 * 1024 * 1024 / n)));
  const bits = new Uint32Array(n * stride), active = new Uint8Array(n), totals = new Uint32Array(n);
  for (const [key, list] of Object.entries(columns)) {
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

export function impactCounts(roots, directRoot) {
  const rows = roots.map(() => ({}));
  count(projection(roots, false), rows);
  count(projection(roots.map(directRoot), true), rows);
  return rows.map(({operations, direct, rules, conditions, transitions, flows, scenarios, directScenarios}) =>
    ({operations, direct, indirect:operations - direct, paths:operations, rules, conditions,
      transitions, flows, chains:flows, scenarios, directScenarios}));
}
