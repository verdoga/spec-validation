import type { ConditionOrigin, ConditionSource, Rule, SourceLocation } from "./model.mjs";
import { predicate } from "./rule-predicate.mjs";
import { timingPolicy } from "./timing.mjs";

interface Reference {
  source: SourceLocation;
  parent?: Reference;
}

interface Frame {
  bindings: NonNullable<ConditionSource["bindings"]>;
  parent?: Frame;
}

interface Cursor {
  id: number;
  frame?: Frame;
  reference?: Reference;
}

export function conditionOrigin(sources: readonly ConditionSource[] | undefined, rule: Rule,
    expressionPath: string): ConditionOrigin | undefined {
  const root = rule.conditionSource;
  if (!sources || !root) return;
  // Ограничение относится к обходу ссылок и spread, включая ошибочный кеш.
  let remaining = 100_000;
  function find(start: Cursor, key?: string, locateOwner = false): Cursor | undefined {
    const pending: { current: Cursor; found?: boolean }[] = [{ current: start }];
    while (pending.length && remaining-- > 0) {
      const { current, found } = pending.pop()!;
      if (found) return current;
      const entry = sources![current.id];
      if (!entry) continue;
      if (entry.target !== undefined) {
        const frame = entry.bindings ? { bindings: entry.bindings, parent: current.frame } : current.frame;
        pending.push({ current: { id: entry.target, frame,
          reference: { source: entry.source, parent: current.reference } } });
        continue;
      }
      if (entry.parameter !== undefined) {
        let frame = current.frame;
        while (frame && remaining-- > 0) {
          const binding = frame.bindings.find(([parameter]) => parameter === entry.parameter);
          if (binding) {
            const [, id, atCaller] = binding;
            pending.push({ current: { id, frame: atCaller ? frame.parent : frame,
              reference: { source: entry.source, parent: current.reference } } });
            break;
          }
          frame = frame.parent;
        }
        if (frame) continue;
      }
      if (key === undefined) return current;
      // Последнее свойство после раскрытия spread задаёт значение.
      for (const [name, id] of entry.children ?? []) {
        if (name === null || name === key) {
          pending.push({ current: name === key && locateOwner ? current : { ...current, id }, found: name === key });
        }
      }
    }
  }

  let cursor: Cursor | undefined = { id: root.root };
  let expr: unknown = timingPolicy(rule.kind) ? rule.args[0] : predicate(rule);
  if (root.member !== undefined) cursor = find(cursor, root.member);
  for (const [, member, index] of expressionPath.matchAll(/\.([^.[\]]+)|\[(\d+)\]/g)) {
    if (!cursor) return;
    const key = member ?? index;
    cursor = find(cursor, key);
    expr = expr && typeof expr === "object" && Object.hasOwn(expr, key) ? (expr as Record<string, unknown>)[key] : undefined;
  }
  let definition = cursor && find(cursor);
  if (!definition) return;
  // Однооператорный объект может получить оператор через spread.
  // При нескольких ключах синтаксис нарушен в самом собранном объекте.
  if (expr && typeof expr === "object" && !Array.isArray(expr) && sources[definition.id].children?.some(([name]) => name === null)) {
    const names = Object.keys(expr);
    if (names.length === 1) definition = find(definition, names[0], true) ?? definition;
  }
  const references: SourceLocation[] = [];
  for (let link = definition.reference; link; link = link.parent) references.push(link.source);
  return { definition: sources[definition.id].source, use: rule.source, references: references.reverse(), expressionPath };
}
