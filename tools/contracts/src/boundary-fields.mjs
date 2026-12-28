// На общем типе с тысячами полей выбираем значимые поддеревья один раз.
// Повторное применение модели не должно расходовать бюджет на поля без границ.
export function boundaryFields(types, constrained, narrow, index, strong) {
  const relevant = new Set(), parents = new Map(), properties = new Map();
  function link(child, type) {
    if (!child) return;
    if (!parents.has(child)) parents.set(child, new Set());
    parents.get(child).add(type.id);
  }
  for (const t of types.values()) {
    if (constrained(t)) relevant.add(t.id);
    link(t.base, t);
    link(t.element, t);
    for (const id of t.variants ?? t.elements ?? []) link(id, t);
    for (const p of t.properties ?? []) {
      if (constrained(p)) relevant.add(t.id);
      link(p.type, t);
    }
  }
  for (const id of relevant) for (const parent of parents.get(id) ?? []) relevant.add(parent);
  const needed = field => relevant.has(field.type) || constrained(field);
  for (const t of types.values()) {
    if (t.properties && relevant.has(t.id)) properties.set(t, t.properties.filter(needed));
  }

  let remaining = strong ? 100000 : 10000, depthLimited = false;
  function visit(op, inspect) {
    function walk(field, path, node, read, ancestors) {
      if (!needed(field) || --remaining < 0) return;
      const t = types.get(field.type);
      // При maxItems(0) обсуждаем сам размер, но элементы невозможны.
      if (t?.kind !== 'Union' && inspect(field, path, node, read) === false) return;
      if (!t || ancestors.has(t) || !['Model', 'Array', 'Tuple', 'Record', 'Union'].includes(t.kind)) return;
      if (ancestors.size >= (strong ? 32 : 12)) { depthLimited = true; return; }
      const next = new Set(ancestors).add(t);
      if (t.kind === 'Model') {
        for (const p of properties.get(t) ?? []) {
          if (remaining < 0) break;
          walk(p, path + '.' + p.name, t.id + '.' + p.name, function* (call) {
            for (const value of read(call)) if (value && Object.hasOwn(value, p.name)) yield value[p.name];
          }, next);
        }
      } else if (t.kind === 'Array' || t.kind === 'Record') {
        const array = t.kind === 'Array';
        walk({ type: t.element }, path + (array ? '[]' : '{*}'), node, function* (call) {
          for (const value of read(call)) if (value) yield* array ? value : Object.values(value);
        }, next);
      } else if (t.kind === 'Tuple') {
        for (const [i, type] of t.elements.entries()) {
          if (remaining < 0) break;
          walk({ type }, path + '[' + i + ']', node, function* (call) {
            for (const value of read(call)) if (value) yield value[i];
          }, next);
        }
      } else {
        for (const type of new Set(t.variants)) {
          if (remaining < 0) break;
          walk(narrow(field, type), path + '<' + type + '>', node, function* (call) {
            // Совпадения длины поля мало. Вся ветвь должна принять объект.
            for (const value of read(call)) if (!index.mismatch(value, type, field)) yield value;
          }, next);
        }
      }
    }
    for (const p of op.parameters) {
      if (remaining < 0) break;
      walk(p, 'arg.' + p.name, op.id + '::parameters.' + p.name, call => [call.arg[p.name]], new Set());
    }
  }
  return { visit, limited: () => depthLimited || remaining < 0 };
}
