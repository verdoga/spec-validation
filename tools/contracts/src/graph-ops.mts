import type { Descriptor, ResultType } from './expression-operators.mjs';
import type { Budget, Truth } from './expression-values.mjs';
import type { Spend } from './value-operators.mjs';

// Внешние ключи сравниваются как в eq. Внутри алгоритмов вершины — плотные
// индексы. Для обходов не нужны ни рекурсивные вызовы, ни копии путей.
function nodeIndex(context: Budget) {
  const { key } = context;
  const ids = new Map<string, number>(), values: unknown[] = [];
  function id(value: unknown): number | Budget['unknown'] {
    if (value === undefined) return context.unknown;
    const name = key(value);
    if (name === context.unknown) return context.unknown;
    const known = ids.get(name);
    if (known !== undefined) return known;
    const index = values.length;
    ids.set(name, index);
    values.push(value);
    return index;
  }
  return { id, values };
}

function graph(op: 'acyclic' | 'reachable' | 'descendants') {
  return ([edges, from, to]: unknown[], context: Budget): Truth | unknown[] => {
    const { spend } = context;
    // Учитываем индексирование, обход и для acyclic подсчёт входящих рёбер.
    if (!Array.isArray(edges) || !spend(edges.length * (op === 'acyclic' ? 3 : 2))) return context.unknown;
    const { id, values } = nodeIndex(context), next: number[][] = [];
    for (let i = 0; i < edges.length; i++) {
      const pair: unknown = Object.hasOwn(edges, i) && edges[i];
      if (!Array.isArray(pair) || pair.length !== 2 ||
          !Object.hasOwn(pair, 0) || !Object.hasOwn(pair, 1)) return context.unknown;
      const a = id(pair[0]), b = id(pair[1]);
      if (a === context.unknown || b === context.unknown) return context.unknown;
      (next[a] ??= []).push(b);
    }
    if (op === 'acyclic') {
      if (!spend(values.length)) return context.unknown;
      return acyclic(next, values.length);
    }
    const start = id(from), target = op === 'reachable' ? id(to) : undefined;
    if (start === context.unknown || target === context.unknown || !spend(values.length)) return context.unknown;
    const seen = new Uint8Array(values.length), queue = [start];
    seen[start] = 1;
    for (let i = 0; i < queue.length; i++) {
      const current = queue[i];
      if (current === target) return true;
      for (const n of next[current] ?? []) {
        if (seen[n]) continue;
        seen[n] = 1;
        queue.push(n);
      }
    }
    if (op === 'reachable') return false;
    const result: unknown[] = [];
    for (let i = 1; i < queue.length; i++) result.push(values[queue[i]]);
    return result;
  };
}

// Убираем вершины без входящих рёбер. В остатке есть цикл, в том числе петля.
function acyclic(next: number[][], size: number) {
  const incoming = new Uint32Array(size), queue: number[] = [];
  for (const row of next) if (row) for (const n of row) incoming[n]++;
  for (let i = 0; i < size; i++) if (!incoming[i]) queue.push(i);
  for (let i = 0; i < queue.length; i++) {
    for (const n of next[queue[i]] ?? []) if (--incoming[n] === 0) queue.push(n);
  }
  return queue.length === size;
}

// Сначала проверяем всю матрицу. Даже для пустой строки некорректный
// соседний список не должен превращаться в доказанное отсутствие решения.
function validRows(rows: unknown, spend: Spend): rows is unknown[][] {
  if (!Array.isArray(rows) || !spend(rows.length)) return false;
  for (let i = 0; i < rows.length; i++) {
    const row: unknown = Object.hasOwn(rows, i) && rows[i];
    if (!Array.isArray(row) || !spend(row.length)) return false;
  }
  return true;
}

function perfectMatching([rows]: unknown[], context: Budget): Truth {
  const { spend } = context;
  if (!validRows(rows, spend)) return context.unknown;
  const { id, values } = nodeIndex(context), next: number[][] = [];
  let empty = false;
  for (const row of rows) {
    if (!row.length) {
      empty = true;
      continue;
    }
    const choices = new Set<number>();
    for (let j = 0; j < row.length; j++) {
      if (!Object.hasOwn(row, j)) return context.unknown;
      const candidate = id(row[j]);
      if (candidate === context.unknown) return context.unknown;
      choices.add(candidate);
    }
    next.push([...choices]);
  }
  if (empty || values.length < rows.length) return false;
  if (!spend(rows.length + values.length)) return context.unknown;
  return match(next, values.length, context);
}

// Хопкрофт — Карп. На каждой фазе сначала находим длину кратчайших
// увеличивающих путей, затем наращиваем паросочетание по этим слоям.
function match(next: number[][], size: number, context: Budget): Truth {
  const { spend } = context;
  const n = next.length;
  const left = new Int32Array(n).fill(-1), right = new Int32Array(size).fill(-1);
  // В первой фазе все пути имеют одно ребро. Не строим слои, пока
  // прямых назначений достаточно.
  let matched = 0;
  for (let i = 0; i < n; i++) {
    for (const v of next[i]) {
      if (!spend()) return context.unknown;
      if (right[v] >= 0) continue;
      left[i] = v;
      right[v] = i;
      matched++;
      break;
    }
  }
  if (matched === n) return true;
  const depth = new Int32Array(n), cursor = new Uint32Array(n), queue = new Int32Array(n);
  while (matched < n) {
    if (!spend(n)) return context.unknown;
    let tail = 0, shortest = n + 1;
    for (let i = 0; i < n; i++) {
      depth[i] = left[i] < 0 ? 0 : -1;
      if (!depth[i]) queue[tail++] = i;
    }
    for (let i = 0; i < tail; i++) {
      const u = queue[i], level = depth[u] + 1;
      if (level > shortest) break;
      if (!spend(next[u].length)) return context.unknown;
      for (const v of next[u]) {
        const owner = right[v];
        if (owner < 0) shortest = level;
        else if (depth[owner] < 0) {
          depth[owner] = level;
          queue[tail++] = owner;
        }
      }
    }
    if (shortest > n) return false;
    cursor.fill(0);
    for (let i = 0; i < n; i++) {
      if (left[i] >= 0) continue;
      // Очередь обхода в ширину свободна. Переиспользуем её как стек.
      queue[0] = i;
      let top = 0;
      while (top >= 0) {
        const u = queue[top];
        if (cursor[u] === next[u].length) {
          depth[u] = -1;
          top--;
          continue;
        }
        if (!spend()) return context.unknown;
        let v = next[u][cursor[u]++];
        const owner = right[v], level = depth[u] + 1;
        if (owner >= 0) {
          if (level < shortest && depth[owner] === level) queue[++top] = owner;
        } else if (level === shortest) {
          while (top >= 0) {
            const row = queue[top--], old = left[row];
            left[row] = v;
            right[v] = row;
            v = old;
          }
          matched++;
        }
      }
    }
  }
  return true;
}

// У literal весь вложенный массив содержит данные. В обычном массиве
// строка также может быть выражением, её форму тогда проверяет вычислитель.
export function matrixType(result: 'array' | 'boolean', pairs = false): ResultType {
  return (_, [source], fail) => {
    const raw = !Array.isArray(source);
    const rows: unknown = raw && source && typeof source === 'object' && 'literal' in source ? source.literal : source;
    if (Array.isArray(rows)) {
      for (let row of rows as unknown[]) {
        if (!raw && row && typeof row === 'object' && !Array.isArray(row)) {
          if (!Object.hasOwn(row, 'literal') || !('literal' in row)) continue;
          row = row.literal;
        }
        if (!Array.isArray(row) || pairs && row.length !== 2) {
          fail(pairs ? 'Ожидался список рёбер из пар вершин' : 'Ожидался массив массивов');
          break;
        }
      }
    }
    return result;
  };
}

export const graphOps = {
  reachable: { args: ['array', 'dynamic', 'dynamic'], type: matrixType('boolean', true), run: graph('reachable') },
  descendants: { args: ['array', 'dynamic'], type: matrixType('array', true), run: graph('descendants') },
  acyclic: { args: ['array'], type: matrixType('boolean', true), run: graph('acyclic') },
  perfectMatching: { args: ['array'], type: matrixType('boolean'), run: perfectMatching },
} satisfies Record<string, Descriptor>;
