import type { Field, PreparedField, SelectValues } from './boundary-types.mjs';
import { boundaryCutCounts, boundaryCutReasons, GrowthExamples, type BoundaryCutReason, type BoundaryGrowth,
  type BoundaryGrowthBranch, type BoundaryGrowthCut, type BoundaryGrowthPaths, type BoundaryGrowthSource } from './boundary-growth.mjs';
import type { Operation, SourceLocation, SpecType } from './model.mjs';
import type { TypeIndex } from './trace-types.mjs';

type ReadValues = (value: unknown) => Iterable<unknown>;
type Inspect = (info: PreparedField, path: string, node: string, select?: SelectValues) => void;
type InspectPath = (info: PreparedField, path: string, node?: string, read?: ReadValues) => void;

interface Options {
  constrained(field: Field): boolean;
  prepare(field: Field): PreparedField | undefined;
  narrow(field: Field, type: string): Field;
  source(node: string): SourceLocation | undefined;
  index: TypeIndex;
  strong: boolean;
}

interface Site {
  entry: Entry;
  path: string;
  node?: string;
  source?: SourceLocation;
}

interface GrowthSource extends Site {
  variants: number;
  paths: BoundaryGrowthPaths;
  branches: BoundaryGrowthBranch[];
}

type GrowthCut = Site & Pick<BoundaryGrowthCut, 'reason' | 'depth' | 'count' | 'limit'>;

interface Projection {
  overflow: boolean;
  cut?: { path: string; reason: string };
  sources: GrowthExamples<GrowthSource>['items'];
  cuts: GrowthCut[];
  sourceCount: number;
  cutCounts: BoundaryGrowth['cutCounts'];
}

interface Edge {
  child: Entry;
  suffix: string;
  values: ReadValues;
  node?: string;
  source?: SourceLocation;
}

interface Entry {
  field: Field;
  origin: Field;
  schema?: SpecType;
  info?: PreparedField;
  children: Edge[];
  parents: Entry[];
  count: number;
  planned: number;
  saturated?: true;
  pending: number;
  excess?: boolean;
  projection?: Projection;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Граф строится от входов операций. Для поля с собственными декораторами
// сохраняем его ограничения и источник даже при сужении ветвей объединения.
export function boundaryFields(types: Map<string, SpecType>, operations: Operation[],
    { constrained, prepare, narrow, source, index, strong }: Options) {
  const plain = new Map<string, Entry>(), overrides = new WeakMap<Field, Map<string, Entry>>();
  const nodes: Entry[] = [], relevant = new Set<Entry>();
  function plan(field: Field, origin = field): Entry {
    let cache = plain;
    if (constrained(field)) {
      cache = overrides.get(origin) ?? new Map<string, Entry>();
      overrides.set(origin, cache);
    }
    const { type } = field;
    const known = cache.get(type);
    if (known) return known;
    const schema = types.get(type);
    const info = schema?.kind === 'Union' ? undefined : prepare(field);
    // Сужение декорированного входа может исключить отдельную ветвь.
    // Узлы без локальных ограничений общие у всех входов данного типа.
    if (info && origin !== field && constrained(field)) info.union = origin;
    const count = info ? 1 : 0;
    const entry: Entry = { field, origin, schema, info, children: [], parents: [], count, planned: count, pending: 0 };
    cache.set(type, entry);
    nodes.push(entry);
    if (info) relevant.add(entry);
    return entry;
  }
  for (const op of operations) for (const p of op.parameters) plan(p);

  for (const entry of nodes) {
    const { field, origin, schema: t, info } = entry;
    if (!t || info?.emptyArray) continue;
    function link(child: Entry, suffix: string, values: ReadValues, node?: string, source?: SourceLocation) {
      child.parents.push(entry);
      entry.children.push({ child, suffix, values, node, source });
    }
    if (t.kind === 'Model' || t.kind === 'Record') {
      for (const p of t.properties ?? []) {
        link(plan(p), '.' + p.name, function* (value) {
          if (isRecord(value) && Object.hasOwn(value, p.name)) yield value[p.name];
        }, t.id + '.' + p.name, (p as Field).source);
      }
    }
    if (t.kind === 'Array') {
      link(plan({ type: t.element }), '[]', value => Array.isArray(value) ? value : []);
    } else if (t.kind === 'Record') {
      const declared = index.properties(t.id);
      link(plan({ type: t.element }), '{*}', function* (value) {
        if (!isRecord(value)) return;
        for (const key of Object.keys(value)) if (!declared.has(key)) yield value[key];
      });
    } else if (t.kind === 'Tuple') {
      for (const [i, type] of t.elements.entries()) {
        link(plan({ type }), '[' + i + ']', function* (value) {
          if (Array.isArray(value)) yield value[i];
        });
      }
    } else if (t.kind === 'Union') {
      for (const type of new Set(t.variants)) {
        link(plan(narrow(field, type), origin), '<' + type + '>', function* (value) {
          // Совпадения длины поля мало. Вся ветвь должна принять объект.
          if (!index.mismatch(value, type, field)) yield value;
        });
      }
    }
  }

  // Удаляем целые подграфы без проверяемых границ и диагностик.
  for (const entry of relevant) for (const parent of entry.parents) relevant.add(parent);
  const ready: Entry[] = [];
  let edges = 0;
  for (const entry of relevant) {
    entry.children = entry.children.filter(e => relevant.has(e.child));
    edges += entry.children.length;
    entry.pending = entry.children.length;
    if (!entry.pending) ready.push(entry);
  }

  // Считаем пути снизу вверх до разворачивания ациклических подграфов.
  // Слишком дорогую ветвь изолируем, оставляя соседние поля доступными.
  const depth = 32, capacity = Math.max(strong ? 262144 : 131072, edges + 1);
  const excess = 'больше ' + capacity + ' путей одного параметра';
  for (const entry of ready) {
    entry.excess = entry.count > capacity;
    for (const parent of entry.parents) {
      parent.count += entry.excess ? 1 : entry.count;
      // Для объяснения считаем также вклад до отсечек. Повторное ребро
      // добавляет его снова. Ограничиваем число диапазоном целых JSON.
      if (entry.saturated || parent.planned > Number.MAX_SAFE_INTEGER - entry.planned) {
        parent.planned = Number.MAX_SAFE_INTEGER;
        parent.saturated = true;
      } else parent.planned += entry.planned;
      if (--parent.pending === 0) ready.push(parent);
    }
  }

  function pathCounts(entry: Entry, visited: number, incomplete = false): BoundaryGrowthPaths {
    return { visited, ...(!entry.pending && { planned: entry.planned, ...(entry.saturated && { saturated: true as const }) }),
      ...(incomplete && { incomplete: true as const }) };
  }

  function sampleBranch(examples: GrowthExamples<BoundaryGrowthBranch>, {child, suffix}: Edge,
      visited: number, incomplete: boolean) {
    const score = child.pending ? visited : child.planned;
    if (examples.accepts(score)) {
      examples.add(score, {suffix, type: child.field.type, paths: pathCounts(child, visited, incomplete)});
    }
  }

  let limit: { source?: SourceLocation; message: string } | undefined;
  function expand(root: Entry, inspect?: InspectPath, select = false): Projection {
    const ancestors = new Set<SpecType | undefined>();
    const sources = new GrowthExamples<GrowthSource>(8), cuts: GrowthCut[] = [], cutCounts = boundaryCutCounts();
    const sampled = new Set<Entry>();
    // У циклической части число путей зависит от предков. Её проверяем
    // во время обхода. У следующего параметра независимый запас.
    let count = 0, sourceCount = 0, limited = 0, cut: Projection['cut'];
    function stop(entry: Entry, path: string, node: string | undefined, source: SourceLocation | undefined,
        reason: BoundaryCutReason, count?: number, limit?: number) {
      if (inspect) return;
      if (reason !== 'cycle') limited++;
      if (++cutCounts[reason] <= 2) cuts.push({entry, path, node, source, reason, depth: ancestors.size, count, limit});
    }
    function walk(entry: Entry, path: string, node: string | undefined, incoming: SourceLocation | undefined,
        read?: ReadValues): void {
      const { schema, info, children } = entry;
      const cycle = children.length > 0 && ancestors.has(schema);
      const end = !children.length || cycle || entry.excess, deep = ancestors.size >= depth;
      const start = count, limitedBefore = limited;
      if ((info || end || deep) && ++count > capacity) {
        cut = { path, reason: excess };
        stop(entry, path, node, incoming, 'capacity', count, capacity);
        return;
      }
      if (entry.excess) {
        cut ??= { path, reason: excess };
        stop(entry, path, node, incoming, 'estimated-capacity', entry.count, capacity);
      } else if (cycle) {
        stop(entry, path, node, incoming, 'cycle');
      } else if (!end && deep) {
        cut ??= { path, reason: 'глубина больше ' + depth };
        stop(entry, path, node, incoming, 'depth', ancestors.size, depth);
      }
      if (info) inspect?.(info, path, node, read);

      let example: GrowthSource | undefined, branches: GrowthExamples<BoundaryGrowthBranch> | undefined;
      if (!inspect && !cycle && children.length > 1) {
        sourceCount++;
        const score = entry.pending ? children.length : entry.planned;
        if (sources.accepts(score) && !sampled.has(entry)) {
          example = {entry, path, node, source: incoming, variants: children.length, paths: {visited: 0}, branches: []};
          const displaced = sources.add(score, example);
          if (displaced) sampled.delete(displaced.entry);
          sampled.add(entry);
          branches = new GrowthExamples<BoundaryGrowthBranch>(5);
        }
      }
      if (!end && !deep) {
        ancestors.add(schema);
        let i = 0;
        for (; i < children.length; i++) {
          const edge = children[i];
          const start = count, limitedBefore = limited;
          const childRead = read && function* (value: unknown) {
            for (const parent of read(value)) yield* edge.values(parent);
          };
          walk(edge.child, path + edge.suffix, edge.node ?? node, edge.node ? edge.source : incoming, childRead);
          if (branches) sampleBranch(branches, edge, count - start, limited > limitedBefore);
          if (count > capacity) {
            i++;
            break;
          }
        }
        ancestors.delete(schema);
        if (branches) for (; i < children.length; i++) sampleBranch(branches, children[i], 0, true);
      } else if (branches) {
        for (const edge of children) sampleBranch(branches, edge, 0, true);
      }
      if (example) {
        example.paths = pathCounts(entry, count - start, limited > limitedBefore);
        example.branches = branches!.items.map(item => item.value);
      }
    }
    walk(root, '', undefined, undefined, select ? value => [value] : undefined);
    return { overflow: count > capacity, cut, sources: sources.items, cuts, sourceCount, cutCounts };
  }

  const sources = new GrowthExamples<BoundaryGrowthSource>(32);
  const cuts: BoundaryGrowthCut[] = [], cutCounts = boundaryCutCounts(), sampledCuts = boundaryCutCounts();
  let parameterCount = 0, limitedParameters = 0, sourceCount = 0;
  function visit(op: Operation, inspect: Inspect, select: boolean, progress?: (path: string) => void) {
    for (const p of op.parameters) {
      const prefix = 'arg.' + p.name;
      progress?.(prefix);
      const root = plan(p);
      if (!relevant.has(root)) continue;
      const projection = root.projection ??= expand(root);
      const { overflow, cut } = projection;
      const paramNode = op.id + '::parameters.' + p.name;
      function site({ entry, path, node, source: incoming }: Site) {
        const location = (node ? incoming : (p as Field).source) ?? source(node ?? paramNode) ?? entry.schema?.source ?? op.source;
        return { operation: op.id, parameter: p.name, path: prefix + path, type: entry.field.type,
          kind: entry.schema?.kind ?? 'intrinsic' as const, source: location };
      }
      parameterCount++;
      sourceCount += projection.sourceCount;
      for (const reason of boundaryCutReasons) cutCounts[reason] += projection.cutCounts[reason];
      for (const {score, value} of projection.sources) if (sources.accepts(score)) {
        sources.add(score, {...site(value), variants: value.variants, paths: value.paths, branches: value.branches});
      }
      for (const value of projection.cuts) {
        const {reason, depth, count, limit} = value;
        if (sampledCuts[reason] < 8) {
          sampledCuts[reason]++;
          cuts.push({...site(value), reason, depth, count, limit});
        }
      }
      if (cut) {
        limitedParameters++;
        limit ??= { source: op.source, message: op.id + ' ' + prefix + cut.path + ' — ' + cut.reason };
      }
      // Сводка запоминает отсечки параметра. Пути и функции чтения
      // нужны только в текущей ветви и освобождаются при выходе из неё.
      if (!overflow) expand(root, (info, path, node, read) => {
        inspect(info, prefix + path, node ?? paramNode, read && (call => read(call.arg[p.name])));
      }, select);
    }
  }
  function growth(): BoundaryGrowth {
    return { capacity, depthLimit: depth, parameterCount, limitedParameters, sourceCount, cutCounts,
      sources: sources.items.map(item => item.value), cuts: boundaryCutReasons.flatMap(reason => cuts.filter(cut => cut.reason === reason)) };
  }
  return { visit, growth, limit: () => limit };
}
