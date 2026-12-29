import type { Field, PreparedField, SelectValues } from './boundary-types.mjs';
import type { Operation, SourceLocation, SpecType } from './model.mjs';
import type { TypeIndex } from './trace-types.mjs';

type ReadValues = (value: unknown) => Iterable<unknown>;
type Inspect = (info: PreparedField, path: string, node: string, select: SelectValues) => void;

interface Options {
  constrained(field: Field): boolean;
  prepare(field: Field): PreparedField | undefined;
  narrow(field: Field, type: string): Field;
  index: TypeIndex;
  strong: boolean;
}

interface Projection {
  paths: { info: PreparedField; path: string; node?: string; read: ReadValues }[];
  cut?: { path: string; reason: string };
}

interface Entry {
  field: Field;
  origin: Field;
  schema?: SpecType;
  info?: PreparedField;
  children: { child: Entry; suffix: string; values: ReadValues; node?: string }[];
  parents: Entry[];
  count: number;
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
    { constrained, prepare, narrow, index, strong }: Options) {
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
    const entry: Entry = { field, origin, schema, info, children: [], parents: [], count: info ? 1 : 0, pending: 0 };
    cache.set(type, entry);
    nodes.push(entry);
    if (info) relevant.add(entry);
    return entry;
  }
  for (const op of operations) for (const p of op.parameters) plan(p);

  for (const entry of nodes) {
    const { field, origin, schema: t, info } = entry;
    if (!t || info?.emptyArray) continue;
    function link(child: Entry, suffix: string, values: ReadValues, node?: string) {
      child.parents.push(entry);
      entry.children.push({ child, suffix, values, node });
    }
    if (t.kind === 'Model' || t.kind === 'Record') {
      for (const p of t.properties ?? []) {
        link(plan(p), '.' + p.name, function* (value) {
          if (isRecord(value) && Object.hasOwn(value, p.name)) yield value[p.name];
        }, t.id + '.' + p.name);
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
      if (--parent.pending === 0) ready.push(parent);
    }
  }

  let limit: { source?: SourceLocation; message: string } | undefined;
  function expand(root: Entry): Projection {
    const paths: Projection['paths'] = [], ancestors = new Set<SpecType | undefined>();
    // У циклической части число путей зависит от предков. Её проверяем
    // во время обхода. У следующего параметра независимый запас.
    let count = 0, cut: Projection['cut'];
    function walk(entry: Entry, path: string, node: string | undefined, read: ReadValues): void {
      const { schema, info, children } = entry;
      const end = !children.length || ancestors.has(schema) || entry.excess;
      if ((info || end || ancestors.size >= depth) && ++count > capacity) {
        cut = { path, reason: excess };
        return;
      }
      if (entry.excess) cut ??= { path, reason: excess };
      if (!end && ancestors.size >= depth) cut ??= { path, reason: 'глубина больше ' + depth };
      if (info) paths.push({ info, path, node, read });
      if (end || ancestors.size >= depth) return;
      ancestors.add(schema);
      for (const edge of children) {
        walk(edge.child, path + edge.suffix, edge.node ?? node, function* (value) {
          for (const parent of read(value)) yield* edge.values(parent);
        });
        if (count > capacity) break;
      }
      ancestors.delete(schema);
    }
    walk(root, '', undefined, value => [value]);
    return { paths: count > capacity ? [] : paths, cut };
  }

  function visit(op: Operation, inspect: Inspect) {
    for (const p of op.parameters) {
      const root = plan(p);
      if (!relevant.has(root)) continue;
      const { paths, cut } = root.projection ??= expand(root);
      const prefix = 'arg.' + p.name;
      if (cut) limit ??= { source: op.source, message: op.id + ' ' + prefix + cut.path + ' — ' + cut.reason };
      for (const { info, path, node, read } of paths) {
        inspect(info, prefix + path, node ?? op.id + '::parameters.' + p.name, call => read(call.arg[p.name]));
      }
    }
  }
  return { visit, limit: () => limit };
}
