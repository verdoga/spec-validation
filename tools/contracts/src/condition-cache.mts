import { conditionArgumentLimits, restoreConditionDag } from "./condition-dag.mjs";

type Row = unknown[];
type Value = null | boolean | number | string | [] | [number] | [null];

const end = "condition-end";
const hole = (value: unknown) => Array.isArray(value) && value.length === 1 && value[0] === null;
const index = (value: unknown): value is number => typeof value === "number" &&
  Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
const numeric = (value: unknown): value is number => typeof value === "number" &&
  Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value));

function requireEntry(valid: unknown): asserts valid {
  if (!valid) throw new Error("Повреждена таблица аргумента условия");
}

// По строке на контейнер. Ссылка указывает на уже записанный контейнер.
// Примитивы передаются напрямую, кроме -0, а пустая позиция массива имеет собственный код.
export function* conditionArgumentRecords(root: object): Generator<Row> {
  const ids = new Map<object, number>();
  function* encode(value: unknown): Generator<Row, Value> {
    if (value === null || typeof value === "boolean" || typeof value === "string") return value;
    if (numeric(value)) return Object.is(value, -0) ? [] : value;
    requireEntry(value !== null && typeof value === "object");
    const id = ids.get(value);
    if (id !== undefined) return [id];
    let record: Row;
    if (Array.isArray(value)) {
      const entries: Value[] = [];
      for (let i = 0; i < value.length; i++) entries.push(Object.hasOwn(value, i) ? yield* encode(value[i]) : [null]);
      record = [0, entries];
    } else {
      const entries: [string, Value][] = [];
      for (const key of Object.keys(value)) entries.push([key, yield* encode((value as Record<string, unknown>)[key])]);
      record = [Object.getPrototypeOf(value) === null ? 2 : 1, entries];
    }
    const next = ids.size;
    ids.set(value, next);
    yield record;
    return [next];
  }
  yield* encode(root);
  yield [end];
}

export async function readConditionArgument(next: () => Promise<Row>, remainingEdges: number = conditionArgumentLimits.edges) {
  const nodes: object[] = [];
  const referenced = new Set<number>();
  const maxEdges = Math.min(remainingEdges, conditionArgumentLimits.edges);
  let edges = 0, text = 0;

  function readText(value: string) {
    text += value.length;
    requireEntry(text <= conditionArgumentLimits.expandedText);
    return value;
  }

  function decode(value: unknown): unknown {
    if (typeof value === "string") return readText(value);
    if (value === null || typeof value === "boolean" || numeric(value) && !Object.is(value, -0)) return value;
    requireEntry(Array.isArray(value));
    if (value.length === 0) return -0;
    const [id] = value;
    requireEntry(value.length === 1 && index(id) && id < nodes.length);
    referenced.add(id);
    return nodes[id];
  }

  while (true) {
    const row = await next();
    const [kind, entries] = row;
    if (kind === end) {
      // Последний контейнер — корень. Каждый предыдущий должен быть достижим из него.
      const root = nodes.at(-1);
      requireEntry(row.length === 1 && root && referenced.size === nodes.length - 1);
      restoreConditionDag(root);
      return {root, edges};
    }
    requireEntry(row.length === 2 && (kind === 0 || kind === 1 || kind === 2) && Array.isArray(entries) &&
      nodes.length < conditionArgumentLimits.nodes);
    edges += entries.length;
    requireEntry(edges <= maxEdges);
    if (kind === 0) {
      const array = new Array<unknown>(entries.length);
      for (const [i, entry] of entries.entries()) if (!hole(entry)) array[i] = decode(entry);
      nodes.push(array);
    } else {
      const object: object = Object.create(kind === 2 ? null : Object.prototype);
      for (const field of entries) {
        requireEntry(Array.isArray(field) && field.length === 2 && typeof field[0] === "string" && !Object.hasOwn(object, field[0]));
        const key = readText(field[0]);
        Object.defineProperty(object, key, {value:decode(field[1]), enumerable:true, writable:true, configurable:true});
      }
      nodes.push(object);
    }
  }
}
