import { conditionDag } from './condition-dag.mjs';
import { compareNumbers, isNumeric, numberKey, numberSize } from './exact.mjs';
import { fixtureType, isOpaque, type FixtureValue } from './fixture-values.mjs';
import type { ConditionLimit } from './model.mjs';

export const unknown = Symbol('нет наблюдения'), missing = Symbol('нет поля');
export type Primitive = null | string | number | boolean;
export type Truth = boolean | typeof unknown;
export type Budget = ReturnType<typeof budget>;

export const unavailable = (x: unknown) => x === unknown || x === missing || x === undefined;
export const record = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === 'object' && !Array.isArray(x) && !isNumeric(x) && !isOpaque(x);
export const primitive = (x: unknown): x is Primitive => x === null || ['string', 'number', 'boolean'].includes(typeof x);
export const own = <K extends string>(x: unknown, key: K): x is Record<K, unknown> =>
  x !== null && typeof x === 'object' && !isNumeric(x) && !isOpaque(x) && Object.hasOwn(x, key);
export const valueType = (x: unknown) => x === null ? 'null' : Array.isArray(x) ? 'array' :
  isNumeric(x) ? 'number' : isOpaque(x) ? 'opaque' : typeof x;
export const issue = (code: string, path: string, message: string) => ({ code, path, message, severity: 'error' as const });

export function limitIssue(kind: ConditionLimit['kind'], threshold: number, observed: number, path: string) {
  const label = { nodes: 'число узлов', depth: 'глубина', work: 'число шагов проверки', parameters: 'число параметров функции',
    'boundary-work': 'число шагов проверки типов граничных значений',
    'boundary-depth': 'глубина поиска источников граничных значений' }[kind];
  const message = 'Предел анализа — ' + label + ', порог ' + threshold + ', обнаружено ' + observed + ', фрагмент ' + path;
  return { ...issue('condition.limit', path, message), conditionLimit: { kind, threshold, observed, path } };
}

export const roots = new Set(('arg result state old new vars steps event index time ' +
  'self parent history iteration').split(' '));
export const blocked = new Set(['__proto__', 'prototype', 'constructor']);
export const validPath = (p: unknown): p is string => typeof p === 'string' && p.length <= 2048 &&
  p.split('.').every(k => /^[\p{L}\p{N}_$-]+$/u.test(k) && !blocked.has(k));
export const validName = (x: unknown): x is string => validPath(x) && !x.includes('.') && !/^[-\p{N}]/u.test(x) &&
  !roots.has(x) && x !== 'item' && x !== 'acc';

export const bool = (x: unknown): Truth => typeof x === 'boolean' ? x : unknown;
export const negate = (x: unknown): Truth => bool(x) === unknown ? unknown : !x;
export const and = (a: unknown, b: unknown): Truth => a === false || b === false ? false : a === true && b === true ? true : unknown;
export const or = (a: unknown, b: unknown): Truth => a === true || b === true ? true : a === false && b === false ? false : unknown;

export function read(obj: unknown, path: string, root = true): unknown {
  for (const key of path.split('.')) {
    if (!own(obj, key)) return root || unavailable(obj) ? unknown : missing;
    obj = obj[key];
    root = false;
  }
  return obj === undefined || typeof obj === 'number' && !Number.isFinite(obj) ? unknown : obj;
}

// Один счётчик на всю проверку, в том числе на функции, ключи и вложенные обходы.
export type ValueBudgetLimit = 'work' | 'value-depth' | 'value-string-length' | 'value-expanded-size' | 'value-key-units';
export const valueBudgetCaps = { work: 100_000, depth: 64, string: 65_536, expandedSize: 100_000, keyUnits: 8_388_608 } as const;

export function budget(work: number = valueBudgetCaps.work, observe?: (limit: ValueBudgetLimit) => void) {
  let left = work, threshold = work, skipped = false, keyUnits = 0;
  const spend = (n = 1) => (left -= n) >= 0;
  const fitsItems = (length: number) => {
    if (length < valueBudgetCaps.expandedSize) return true;
    observe?.('value-expanded-size');
    return false;
  };
  const text = (s: string) => {
    if (s.length <= valueBudgetCaps.string) return spend(Math.floor(s.length / 64));
    observe?.('value-string-length');
    return false;
  };

  // Общие поддеревья считаются по развёрнутому размеру. Повторный обход не нужен.
  // Например, reduce с acc = [acc, acc] может построить огромный JSON за 30 шагов.
  type Size = [count: number, height: number];
  const sizes = new WeakMap<object, Size | undefined>();
  function size(x: unknown, depth = 0): Size | undefined {
    if (depth > valueBudgetCaps.depth) { observe?.('value-depth'); return; }
    if (unavailable(x)) return;
    if (typeof x === 'string') {
      if (x.length <= valueBudgetCaps.string) return [1 + Math.floor(x.length / 64), 0];
      observe?.('value-string-length');
      return;
    }
    if (isNumeric(x)) return [1 + Math.floor(numberSize(x) / 64), 0];
    if (x === null || typeof x === 'boolean') return [1, 0];
    if (typeof x !== 'object') return;
    if (sizes.has(x)) return sizes.get(x);
    sizes.set(x, undefined); // Обратная ссылка не является значением JSON.
    try {
      const result = measureSize(x, depth);
      if (result) sizes.set(x, result);
      return result;
    } finally {
      // Другое вхождение литерала может оказаться мельче. Повторный
      // отказ также должен заново сообщить о пределе текущей ветви.
      if (sizes.get(x) === undefined && conditionDag(x)) sizes.delete(x);
    }
  }

  function measureSize(x: object, depth: number): Size | undefined {
    let keys: string[] | undefined, length: number;
    if (Array.isArray(x)) length = x.length;
    else { keys = Object.keys(x); length = keys.length; }
    if (!spend(length)) return;
    let count = 1, height = 0;
    for (let i = 0; i < length; i++) {
      if (keys ? !text(keys[i]) : !Object.hasOwn(x, i)) return;
      const field = keys ? keys[i] : i;
      const child = size((x as Record<string, unknown>)[field], depth + 1);
      if (!child) return;
      count += child[0] + (keys ? Math.floor(keys[i].length / 64) : 0);
      height = Math.max(height, child[1] + 1);
      if (count > valueBudgetCaps.expandedSize) { observe?.('value-expanded-size'); return; }
      if (height > valueBudgetCaps.depth) { observe?.('value-depth'); return; }
    }
    return [count, height];
  }

  // При сравнении данных сортируем ключи. В синтаксисе выражений порядок
  // полей литерала может влиять на результат keys и entries.
  // Числа получают общий ключ для обычного и точного представления.
  type KeyOptions = { preserveOrder: boolean; checkedExpression?: boolean };
  type KeyIndex = { shapes: Map<string, string>; marked: WeakMap<object, string> };
  function key(x: unknown, options?: KeyOptions, index?: KeyIndex): string | typeof unknown {
    if (threshold > work && !options?.checkedExpression && (Array.isArray(x) || record(x)) && !size(x)) return unknown;
    const tokens: string[] = [];
    // Проверенный AST уже прошёл свой предел глубины. Длину его строк
    // учитываем в общем бюджете, ограничивая место под сохранённые ключи.
    const keyText = options?.checkedExpression ? (s: string) => spend(Math.floor(s.length / 8)) : text;
    function emit(output: string[], first: string, second?: string) {
      // Ключи могут остаться в Set или Map. Считаем экранированный текст,
      // включая знаки JSON, даже если расширенный бюджет включится позже.
      keyUnits += first.length + (second?.length ?? 0);
      if (threshold > work && keyUnits > valueBudgetCaps.keyUnits) {
        observe?.('value-key-units');
        return false;
      }
      if (second === undefined) output.push(first);
      else output.push(first, second);
      return true;
    }
    function append(v: unknown, depth: number, output: string[]): boolean {
      if (!spend()) return false;
      if (!options?.checkedExpression && depth > valueBudgetCaps.depth) { observe?.('value-depth'); return false; }
      if (unavailable(v)) return false;
      if (isNumeric(v)) {
        const n = numberKey(v);
        // Потерянные разряды JS-целого нельзя восстановить даже для
        // сравнения с точным значением внутри массива или объекта.
        if (n === undefined || n.startsWith('unsafe:') || !keyText(n)) return false;
        return emit(output, 'n', n);
      } else if (isOpaque(v)) {
        const type = fixtureType(v)!; // Конструктор Opaque всегда регистрирует тип.
        if (!keyText(v.$opaque) || !keyText(type)) return false;
        return emit(output, 'o', JSON.stringify([type, v.$opaque]));
      } else if (typeof v === 'string') {
        if (!keyText(v)) return false;
        return emit(output, JSON.stringify(v));
      } else if (v === null || typeof v === 'boolean') return emit(output, String(v));
      else if (Array.isArray(v) || record(v)) return appendContainer(v, depth, output);
      return false;
    }
    function appendContainer(v: unknown[] | Record<string, unknown>, depth: number, output: string[]): boolean {
      const graph = index && conditionDag(v);
      if (index && graph) {
        const previous = index.marked.get(v);
        if (previous !== undefined) {
          if (!options?.checkedExpression && depth + graph.depth > valueBudgetCaps.depth) {
            observe?.('value-depth');
            return false;
          }
          return emit(output, previous);
        }
      }
      const parts = index ? [] : output;
      if (Array.isArray(v)) {
        if (!emit(parts, '[')) return false;
        for (let i = 0; i < v.length; i++) {
          if (!Object.hasOwn(v, i) || !append(v[i], depth + 1, parts) || !emit(parts, ',')) return false;
        }
        if (!emit(parts, ']')) return false;
      } else {
        const fields = Object.keys(v);
        if (fields.length > left) {
          skipped = true;
          observe?.('work');
          return false;
        }
        if (!fields.every(keyText)) return false;
        if (!emit(parts, '{')) return false;
        for (const field of options?.preserveOrder ? fields : fields.sort()) {
          if (!emit(parts, JSON.stringify(field), ':') || !append(v[field], depth + 1, parts) || !emit(parts, ',')) return false;
        }
        if (!emit(parts, '}')) return false;
      }
      if (index) {
        const shape = parts.join('');
        let id = index.shapes.get(shape);
        if (id === undefined) index.shapes.set(shape, id = '#' + index.shapes.size);
        if (graph) index.marked.set(v, id);
        return emit(output, id);
      }
      return true;
    }
    return append(x, 0, tokens) ? tokens.join('') : unknown;
  }
  // Упорядоченные ключи выражений в одном сравнении. Компактные ссылки
  // идентичны для равных узлов графа и дерева, но только помеченные узлы
  // при повторе не требуют повторного чтения полей и расхода шагов.
  function orderedExpressionKeys(checkedExpression = false) {
    const index: KeyIndex = { shapes: new Map(), marked: new WeakMap() };
    const options = { preserveOrder: true, checkedExpression };
    return (x: unknown): string | typeof unknown => key(x, options, index);
  }
  function equal(a: unknown, b: unknown): Truth {
    if (unavailable(a) || unavailable(b)) return unknown;
    if (typeof a === 'string' && typeof b === 'string') {
      return spend() && text(a) && spend() && text(b) ? a === b : unknown;
    }
    if (isNumeric(a) && isNumeric(b)) {
      const order = compareNumbers(a, b);
      return order === undefined ? unknown : order === 0;
    }
    const x = key(a), y = key(b);
    return x === unknown || y === unknown ? unknown : x === y;
  }
  const fits = (x: unknown): x is FixtureValue => !!size(x);
  return { unknown, missing, blocked, spend, fitsItems,
    key: (x: unknown, options?: KeyOptions): string | typeof unknown => key(x, options),
    orderedExpressionKeys, equal, fits, exhausted: () => left < 0,
    limited: () => skipped || left < 0, used: () => skipped || left < 0 ? threshold : threshold - left,
    extendWork(next: number) {
      if (next <= threshold || left < 0) return;
      left += next - threshold;
      threshold = next;
    },
  } as const;
}
