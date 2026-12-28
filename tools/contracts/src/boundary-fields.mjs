// Граф строится от входов операций. Для поля с собственными декораторами
// сохраняем его ограничения и источник даже при сужении ветвей объединения.
export function boundaryFields(types, operations, { constrained, prepare, narrow, index, strong }) {
  const plain = new Map(), overrides = new WeakMap(), nodes = [], relevant = new Set();
  function plan(field, origin = field) {
    let cache = plain;
    if (constrained(field)) {
      if (!overrides.has(origin)) overrides.set(origin, new Map());
      cache = overrides.get(origin);
    }
    const { type } = field;
    if (cache.has(type)) return cache.get(type);
    const schema = types.get(type);
    const info = schema?.kind === 'Union' ? undefined : prepare(field);
    const entry = { field, origin, schema, info, children: [], parents: [] };
    cache.set(type, entry);
    nodes.push(entry);
    if (info) relevant.add(entry);
    return entry;
  }
  for (const op of operations) for (const p of op.parameters) plan(p);

  for (const entry of nodes) {
    const { field, origin, schema: t, info } = entry;
    if (!t || info?.emptyArray) continue;
    function link(child, suffix, values, node) {
      child.parents.push(entry);
      entry.children.push({ child, suffix, values, node });
    }
    if (t.kind === 'Model' || t.kind === 'Record') {
      for (const p of t.properties ?? []) {
        link(plan(p), '.' + p.name, function* (value) {
          if (value && Object.hasOwn(value, p.name)) yield value[p.name];
        }, t.id + '.' + p.name);
      }
    }
    if (t.kind === 'Array' || t.kind === 'Record') {
      const array = t.kind === 'Array';
      const declared = !array && index.properties(t.id);
      link(plan({ type: t.element }), array ? '[]' : '{*}', function* (value) {
        if (!value) return;
        if (array) yield* value;
        else for (const key of Object.keys(value)) if (!declared.has(key)) yield value[key];
      });
    } else if (t.kind === 'Tuple') {
      for (const [i, type] of t.elements.entries()) {
        link(plan({ type }), '[' + i + ']', function* (value) {
          if (value) yield value[i];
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
  const ready = [];
  let edges = 0;
  for (const entry of relevant) {
    entry.children = entry.children.filter(e => relevant.has(e.child));
    edges += entry.children.length;
    entry.pending = entry.children.length;
    entry.count = entry.info ? 1 : 0;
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

  let limit;
  function expand(root) {
    const paths = [], ancestors = new Set();
    // У циклической части число путей зависит от предков. Её проверяем
    // во время обхода. У следующего параметра независимый запас.
    let count = 0, cut;
    function walk(entry, path, node, read) {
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

  function visit(op, inspect) {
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
