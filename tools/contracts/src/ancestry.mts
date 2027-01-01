type Hierarchy = ReadonlyMap<string, { id: string; base?: string }>;
type Spans = Map<string, { start: number; end: number }>;
export type AncestorTable = Record<string, string[]>;

// Прямое обращение к таблице предков сохраняет прежний API. Во время
// массовых проверок достаточно интервалов в дереве одиночного наследования.
const indexes = new WeakMap<AncestorTable, { types: Hierarchy; spans?: Spans }>();

function intervals(types: Hierarchy) {
  const children = new Map<string, string[]>(), spans: Spans = new Map();
  for (const { id, base } of types.values()) {
    if (!base) continue;
    const siblings = children.get(base);
    if (siblings) siblings.push(id);
    else children.set(base, [id]);
  }
  for (const root of children.keys()) {
    if (types.get(root)?.base) continue;
    const stack = [root];
    while (stack.length) {
      const id = stack.at(-1)!, range = spans.get(id);
      if (range) {
        range.end = spans.size;
        stack.pop();
      } else {
        spans.set(id, { start: spans.size, end: 0 });
        for (const child of children.get(id) ?? []) stack.push(child);
      }
    }
  }
  return spans;
}

export function ancestorTable(types: Hierarchy): AncestorTable {
  const table: AncestorTable = {};
  for (const id of types.keys()) {
    let parents: string[] | undefined;
    Object.defineProperty(table, id, { enumerable: true, get() {
      if (!parents) {
        const seen = new Set<string>();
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

export function inherits(table: AncestorTable | undefined, actual: string, expected: string) {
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

export function inheritanceRanges(table: AncestorTable): ReadonlyMap<string, { start: number; end: number }> {
  const index = indexes.get(table)!;
  return index.spans ??= intervals(index.types);
}
