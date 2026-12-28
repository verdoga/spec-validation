// Прямое обращение к таблице предков сохраняет прежний API. Во время
// массовых проверок достаточно интервалов в дереве одиночного наследования.
const indexes = new WeakMap();

function intervals(types) {
  const children = new Map(), spans = new Map();
  for (const { id, base } of types.values()) {
    if (!base) continue;
    if (!children.has(base)) children.set(base, []);
    children.get(base).push(id);
  }
  for (const root of children.keys()) {
    if (types.get(root)?.base) continue;
    const stack = [root];
    while (stack.length) {
      const id = stack.at(-1), range = spans.get(id);
      if (range) {
        range.end = spans.size;
        stack.pop();
      } else {
        spans.set(id, { start: spans.size });
        for (const child of children.get(id) ?? []) stack.push(child);
      }
    }
  }
  return spans;
}

export function ancestorTable(types) {
  const table = {};
  for (const id of types.keys()) {
    let parents;
    Object.defineProperty(table, id, { enumerable: true, get() {
      if (!parents) {
        const seen = new Set();
        let next = types.get(id)?.base;
        while (next && next !== id && !seen.has(next)) {
          seen.add(next);
          next = types.get(next)?.base;
        }
        parents = [...seen];
      }
      return parents;
    } });
  }
  indexes.set(table, { types });
  return table;
}

export function inherits(table, actual, expected) {
  if (!table || !Object.hasOwn(table, actual)) return;
  const index = indexes.get(table);
  if (index) {
    if (!index.types.get(actual)?.base) return false;
    index.spans ??= intervals(index.types);
    const item = index.spans.get(actual), base = index.spans.get(expected);
    if (item) return !!base && base.start < item.start && item.start < base.end;
  }
  // Ручная таблица API либо цикл в синтетическом IR.
  const parents = table[actual];
  if (Array.isArray(parents)) return parents.includes(expected);
}
