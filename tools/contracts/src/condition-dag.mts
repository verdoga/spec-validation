type Scalar = null | string | boolean | number;
export type ConditionArgument = Scalar | ConditionArgument[] | { [key: string]: ConditionArgument };

export interface ConditionDag {
  readonly expandedNodes: number;
  readonly expandedText: number;
  readonly depth: number;
}

export const conditionArgumentLimits = Object.freeze({
  nodes: 100_000,
  edges: 100_000,
  expandedNodes: 1_000_000,
  expandedText: 16_777_216,
  depth: 256,
});

const metadata = new WeakMap<object, ConditionDag>();
const negativeZero = Symbol();
const scalarKey = (value: Scalar) => Object.is(value, -0) ? negativeZero : value;
const container = (value: unknown): value is object => typeof value === "object" && value !== null;

export function conditionDag(value: unknown): ConditionDag | undefined {
  return container(value) ? metadata.get(value) : undefined;
}

interface Shape {
  kind: "array" | "record" | "null-record";
  keys: string[];
  width: number;
}

function shapeOf(value: object): Shape {
  const prototype: unknown = Object.getPrototypeOf(value);
  const keys = Object.keys(value);
  if (Array.isArray(value) && prototype === Array.prototype) {
    return { kind: "array", keys, width: value.length };
  }
  if (!Array.isArray(value) && (prototype === Object.prototype || prototype === null)) {
    return { kind: prototype === null ? "null-record" : "record", keys, width: keys.length };
  }
  throw new Error("В условии допустимы только JSON-значения");
}

function scalarMetrics(value: unknown): ConditionDag {
  if (value !== null && typeof value !== "string" && typeof value !== "boolean" && typeof value !== "number") {
    throw new Error("В условии допустимы только JSON-значения");
  }
  if (typeof value === "number" && (!Number.isFinite(value) ||
      Number.isInteger(value) && !Number.isSafeInteger(value))) {
    throw new Error("Число нельзя точно представить в JSON");
  }
  const expandedText = typeof value === "string" ? value.length : 0;
  if (expandedText > conditionArgumentLimits.expandedText) throw new Error("Превышен размер текста аргумента правила");
  return { expandedNodes: 1, expandedText, depth: 0 };
}

function measure({ kind, keys, width }: Shape, children: readonly ConditionDag[]): ConditionDag {
  const array = kind === "array";
  let expandedNodes = 1 + width - keys.length, expandedText = 0, depth = width ? 1 : 0;
  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    expandedNodes += child.expandedNodes;
    expandedText += child.expandedText + (array ? 0 : keys[i].length);
    depth = Math.max(depth, 1 + child.depth);
    if (expandedNodes > conditionArgumentLimits.expandedNodes || depth > conditionArgumentLimits.depth) {
      throw new Error("Превышен размер или глубина аргумента правила");
    }
    if (expandedText > conditionArgumentLimits.expandedText) throw new Error("Превышен размер текста аргумента правила");
  }
  return { expandedNodes, expandedText, depth };
}

function sizeCounter() {
  let nodes = 0, edges = 0;
  return {
    get edges() { return edges; },
    add(width: number) {
      edges += width;
      if (++nodes > conditionArgumentLimits.nodes || edges > conditionArgumentLimits.edges) {
        throw new Error("Превышен размер аргумента правила");
      }
    },
  };
}

interface Entry {
  id: number;
  value: ConditionArgument;
  metrics: ConditionDag;
}

// При обязательном сжатии интернер получает свежие результаты нормализации.
// Пробное сжатие строит копию и оставляет исходное дерево доступным.
export function conditionInterner(copy = false) {
  const scalars = new Map<Scalar | symbol, Entry>();
  const records = new Map<string, Entry>();
  const seen = new WeakMap<object, Entry>(), path = new Set<object>();
  const size = sizeCounter();

  function intern(value: ConditionArgument, depth = 0): Entry {
    if (depth > conditionArgumentLimits.depth) throw new Error("Превышен размер или глубина аргумента правила");
    if (!container(value)) {
      const key = scalarKey(value);
      let entry = scalars.get(key);
      if (!entry) {
        size.add(0);
        entry = { id: scalars.size + records.size, value, metrics: scalarMetrics(value) };
        scalars.set(key, entry);
      }
      return entry;
    }
    const previous = seen.get(value);
    if (previous) return previous;
    if (path.has(value)) throw new Error("Циклический объект в параметрах правила");
    const shape = shapeOf(value);
    if (shape.width > conditionArgumentLimits.edges) throw new Error("Превышен размер аргумента правила");
    path.add(value);
    const fields = value as Record<string, ConditionArgument>;
    const children = shape.keys.map(key => intern(fields[key], depth + 1));
    path.delete(value);
    const signature = JSON.stringify([shape.kind, shape.width, shape.keys, children.map(child => child.id)]);
    let entry = records.get(signature);
    if (!entry) {
      size.add(shape.width);
      const metrics = measure(shape, children.map(child => child.metrics));
      let candidate = value;
      if (copy) {
        candidate = shape.kind === "array" ? new Array<ConditionArgument>(shape.width)
          : Object.create(shape.kind === "null-record" ? null : Object.prototype);
        for (const [i, key] of shape.keys.entries()) {
          Object.defineProperty(candidate, key, { value: children[i].value, enumerable: true });
        }
      } else {
        for (const [i, key] of shape.keys.entries()) {
          if (!Object.is(fields[key], children[i].value)) fields[key] = children[i].value;
        }
      }
      metadata.set(Object.freeze(candidate), Object.freeze(metrics));
      entry = { id: scalars.size + records.size, value: candidate, metrics };
      records.set(signature, entry);
    }
    seen.set(value, entry);
    return entry;
  }

  return {
    get edges() { return size.edges; },
    intern(value: ConditionArgument): ConditionArgument { return intern(value).value; },
  };
}

export function compactConditionArgument(value: ConditionArgument, member?: string): ConditionArgument | undefined {
  if (!container(value) || conditionDag(value)) return;
  try {
    const interner = conditionInterner(true);
    const result = interner.intern(value);
    const metrics = conditionDag(result)!;
    const wrapper = member === undefined ? 0 : 1;
    const slots = interner.edges + 1;
    // Кеш учитывает и корень опций, если отдельно хранится только when.
    if (slots + wrapper > conditionArgumentLimits.nodes || metrics.depth + wrapper > conditionArgumentLimits.depth ||
        metrics.expandedNodes + wrapper > conditionArgumentLimits.expandedNodes ||
        metrics.expandedText + (member?.length ?? 0) > conditionArgumentLimits.expandedText) return;
    // Повторяющиеся позиции массива остаются рёбрами даже тогда, когда
    // у них общий операнд. Принимаем сокращение объёма хотя бы на треть.
    if (3 * slots <= 2 * metrics.expandedNodes) return result;
  } catch {
    // Выражение уже прошло обычную нормализацию. Если формат или предел
    // DAG не допускает пробное сжатие, оставляем исходные значения.
  }
}

// Передача между процессами не сохраняет WeakMap и заморозку. Вызывающий
// код указывает корень, переданный как DAG. Проверяем до заморозки.
export function restoreConditionDag(root: unknown): void {
  if (!container(root)) throw new Error("Корень DAG аргумента правила должен быть объектом или массивом");
  const seen = new Map<object, ConditionDag>(), path = new Set<object>();
  const scalars = new Map<Scalar | symbol, ConditionDag>();
  const size = sizeCounter();

  function inspect(value: unknown, depth: number): ConditionDag {
    if (depth > conditionArgumentLimits.depth) throw new Error("Превышен размер или глубина аргумента правила");
    if (!container(value)) {
      const key = scalarKey(value as Scalar);
      let metrics = scalars.get(key);
      if (!metrics) {
        metrics = scalarMetrics(value);
        size.add(0);
        scalars.set(key, metrics);
      }
      return metrics;
    }
    const previous = seen.get(value);
    if (previous) return previous;
    if (path.has(value)) throw new Error("Циклический объект в параметрах правила");
    const shape = shapeOf(value), array = shape.kind === "array";
    size.add(shape.width);
    if (Reflect.ownKeys(value).length !== shape.keys.length + Number(array)) {
      throw new Error("Недопустимое свойство DAG аргумента правила");
    }
    path.add(value);
    const children = shape.keys.map(key => {
      const property = Object.getOwnPropertyDescriptor(value, key);
      const index = Number(key);
      if (!property || !("value" in property) || array &&
          (!Number.isInteger(index) || index < 0 || index >= shape.width || String(index) !== key)) {
        throw new Error("Недопустимое свойство DAG аргумента правила");
      }
      return inspect(property.value, depth + 1);
    });
    const metrics = measure(shape, children);
    path.delete(value);
    seen.set(value, metrics);
    return metrics;
  }

  inspect(root, 0);
  for (const [value, metrics] of seen) metadata.set(Object.freeze(value), Object.freeze(metrics));
}
