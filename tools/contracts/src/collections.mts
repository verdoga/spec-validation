import { compareNumbers, isNumeric, numberSize, safeInteger, type Numeric } from './exact.mjs';
import { graphOps, matrixType } from './graph-ops.mjs';
import type { BoundBody, Descriptor, OperandType, ProjectedElement, ResultType } from './expression-operators.mjs';
import type { Budget } from './expression-values.mjs';
import type { OperatorContext } from './value-operators.mjs';

interface Group {
  key: unknown;
  items: unknown[];
}
type Projection = (args: [unknown, BoundBody], meter: Budget, projected?: ProjectedElement) => unknown;
type OperatorBudget = Budget & Pick<OperatorContext, 'hitLimit'>;
export const maxCollectionCells = 0xffffffff;

// Массивы с пропусками не представляют JSON. Не читаем унаследованные индексы.
const element = (items: unknown[], i: number) => Object.hasOwn(items, i) ? items[i] : undefined;
const dictionary = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) && !isNumeric(v);

function get([object, name]: unknown[], { blocked, fits, spend, missing, unknown }: Budget) {
  if (!dictionary(object) || typeof name !== 'string' || !fits(name) ||
      !spend(Math.floor(name.length / 64)) || blocked.has(name)) return unknown;
  if (!Object.hasOwn(object, name)) return missing;
  const value = object[name];
  return value === undefined ? unknown : value;
}

function enumerate(pairs: boolean) {
  return ([object]: unknown[], { blocked, fits, spend, fitsItems, unknown }: Budget) => {
    if (!dictionary(object)) return unknown;
    const result: (string | { key: string; value: unknown })[] = [];
    for (const name in object) {
      if (!spend()) return unknown;
      if (!Object.hasOwn(object, name)) continue;
      if (!fitsItems(result.length + 1) || !fits(name) || blocked.has(name)) return unknown;
      if (pairs) {
        const value = object[name];
        if (value === undefined) return unknown;
        result.push({ key: name, value });
      } else result.push(name);
    }
    return result;
  };
}

function at([items, index]: unknown[], { missing, unknown }: Budget) {
  const i = safeInteger(index);
  if (!Array.isArray(items) || i === undefined || i < 0) return unknown;
  if (i >= items.length) return missing;
  const value = element(items, i);
  return value === undefined ? unknown : value;
}

// Списываем весь отрезок до копирования. Не передаём его через spread:
// число элементов корректного результата может превышать лимит аргументов JS.
function append(result: unknown[], items: unknown[], start: number, end: number, { spend, fitsItems }: Budget,
    projected?: ProjectedElement) {
  if (!fitsItems(result.length + end - start) || !spend(end - start)) return false;
  for (let i = start; i < end; i++) {
    const value = element(items, i);
    if (value === undefined) return false;
    projected?.(result.length, i);
    result.push(value);
  }
  return true;
}

function slice([items, from, to]: unknown[], meter: Budget) {
  const { unknown } = meter;
  const start = safeInteger(from), end = safeInteger(to);
  if (!Array.isArray(items) || start === undefined || end === undefined ||
      start < 0 || start > end || end > items.length) return unknown;
  const result: unknown[] = [];
  return append(result, items, start, end, meter) ? result : unknown;
}

function range([from, to, by = 1]: unknown[], { spend, fitsItems, unknown, hitLimit }: OperatorBudget) {
  const start = safeInteger(from), end = safeInteger(to), step = safeInteger(by);
  if (start === undefined || end === undefined || step === undefined || !step) return unknown;
  if (step > 0 ? start >= end : start <= end) return [];
  // Даже у безопасных концов разность иногда превосходит MAX_SAFE_INTEGER.
  const width = step > 0 ? BigInt(end) - BigInt(start) : BigInt(start) - BigInt(end);
  const stride = BigInt(Math.abs(step));
  const length = (width + stride - 1n) / stride;
  if (length > BigInt(maxCollectionCells)) { hitLimit?.('range-items'); return unknown; }
  if (!fitsItems(Number(length)) || !spend(Number(length))) return unknown;
  const result = new Array<number>(Number(length));
  result[0] = start;
  for (let i = 1; i < result.length; i++) result[i] = result[i - 1] + step;
  return result;
}

function cartesian([axes]: unknown[], { spend, fitsItems, unknown, hitLimit }: OperatorBudget) {
  if (!Array.isArray(axes) || !spend(axes.length)) return unknown;
  const width = axes.length;
  let empty = false;
  for (let i = 0; i < width; i++) {
    const axis = element(axes, i);
    if (!Array.isArray(axis)) return unknown;
    if (!axis.length) empty = true;
  }
  if (empty) return [];
  // Считаем и кортежи, и их поля. Ограничиваем число ячеек до умножения.
  const limit = Math.floor(maxCollectionCells / (width + 1));
  let count = 1;
  for (const axis of axes) {
    if (count > Math.floor(limit / axis.length)) { hitLimit?.('cartesian-cells'); return unknown; }
    count *= axis.length;
  }
  if (!fitsItems(count * (width + 1)) || !spend(count * (width + 1))) return unknown;
  const result = new Array<unknown[]>(count);
  for (let row = 0; row < count; row++) {
    const tuple = new Array<unknown>(width);
    let position = row;
    for (let i = width - 1; i >= 0; i--) {
      const axis = axes[i], value = element(axis, position % axis.length);
      if (value === undefined) return unknown;
      tuple[i] = value;
      position = Math.floor(position / axis.length);
    }
    result[row] = tuple;
  }
  return result;
}

function project(op: 'filter' | 'map' | 'flatMap'): Projection {
  return ([items, body], meter, projected) => {
    const { spend, fitsItems, unknown } = meter;
    if (!Array.isArray(items) || !spend(items.length)) return unknown;
    const result: unknown[] = [];
    for (let i = 0; i < items.length; i++) {
      const item = element(items, i);
      if (item === undefined) return unknown;
      const value = body(item, i);
      if (value === unknown) return unknown;
      if (op === 'flatMap') {
        if (!Array.isArray(value) || !append(result, value, 0, value.length, meter, projected)) return unknown;
      } else {
        if (op === 'filter' && typeof value !== 'boolean') return unknown;
        if (op === 'filter' && !value) continue;
        if (!fitsItems(result.length + 1)) return unknown;
        projected?.(result.length);
        result.push(op === 'map' ? value : item);
      }
    }
    return result;
  };
}

function reduce([items, initial, body]: [unknown, unknown, BoundBody], { spend, unknown }: Budget) {
  if (!Array.isArray(items) || !spend(items.length)) return unknown;
  let acc = initial;
  for (let i = 0; i < items.length; i++) {
    const item = element(items, i);
    if (item === undefined) return unknown;
    acc = body(item, i, acc);
    if (acc === unknown) return unknown;
  }
  return acc;
}

function byKey(unique: boolean): Projection {
  return ([items, body], { spend, fitsItems, unknown, key }) => {
    if (!Array.isArray(items) || !fitsItems(items.length) || !spend(items.length)) return unknown;
    const groups = unique ? new Set<string>() : new Map<string, Group>();
    for (let i = 0; i < items.length; i++) {
      const item = element(items, i);
      if (item === undefined) return unknown;
      const value = body(item, i);
      if (value === unknown) return unknown;
      const id = key(value);
      if (id === unknown) return unknown;
      if (groups instanceof Set) {
        if (groups.has(id)) return false;
        groups.add(id);
      } else {
        const group = groups.get(id);
        if (group) group.items.push(item);
        else groups.set(id, { key: value, items: [item] });
      }
    }
    return groups instanceof Set || [...groups.values()];
  };
}

function sortBy([items, body]: [unknown, BoundBody], { fits, fitsItems, spend, unknown }: Budget) {
  if (!Array.isArray(items) || !fitsItems(items.length)) return unknown;
  const n = items.length, levels = Math.ceil(Math.log2(n || 1));
  if (!spend(n * (1 + levels))) return unknown;
  // Ключ вычисляется один раз на элемент. Стабильная сортировка не меняет вход.
  const rows: { item: unknown; value: string | Numeric }[] = [];
  let kind: 'string' | 'number' | undefined;
  for (let i = 0; i < n; i++) {
    const item = element(items, i);
    if (item === undefined) return unknown;
    const value = body(item, i);
    if (typeof value !== 'string' && !isNumeric(value)) return unknown;
    const type = typeof value === 'string' ? 'string' : 'number';
    if (kind && kind !== type || !fits(value)) return unknown;
    if (Number.isInteger(value) && !Number.isSafeInteger(value)) return unknown;
    const units = typeof value === 'string' ? value.length : numberSize(value);
    if (units > 64 && !spend(Math.ceil((units - 64) / 64) * levels)) return unknown;
    kind = type;
    rows.push({ item, value });
  }
  let failed = false;
  rows.sort(({ value: a }, { value: b }) => {
    if (kind === 'string') return a < b ? -1 : a > b ? 1 : 0;
    const cmp = compareNumbers(a, b);
    if (cmp === undefined) failed = true;
    return cmp ?? 0;
  });
  return failed ? unknown : rows.map(row => row.item);
}

function indicesType(op: 'range' | 'slice' | 'at'): ResultType {
  return (_, args, fail) => {
    const values = (op === 'range' ? args : args.slice(1)).map(x => {
      if (typeof x === 'number') return x;
      if (x && typeof x === 'object' && 'literal' in x && typeof x.literal === 'number') return x.literal;
    });
    if (values.some(x => typeof x === 'number' && (!Number.isSafeInteger(x) || op !== 'range' && x < 0))) {
      fail('Ожидалось безопасное целое число' + (op === 'range' ? '' : ' от нуля'));
    }
    if (op === 'range' && values[2] === 0) fail('Шаг диапазона не может быть нулём');
    if (op === 'slice' && values[0] !== undefined && values[1] !== undefined && values[0] > values[1]) {
      fail('Конец среза меньше начала');
    }
    return op === 'at' ? 'dynamic' : 'array';
  };
}

const transform = (run: Projection, body: OperandType = 'dynamic', type = 'array'): Descriptor =>
  ({ args: ['array', body], type, bind: true, run });

export const collectionOps = {
  ...graphOps,
  get: { args: ['object', 'string'], type: 'dynamic', run: get },
  keys: { args: ['object'], type: 'array', run: enumerate(false) },
  entries: { args: ['object'], type: 'array', run: enumerate(true) },
  at: { args: ['array', 'number'], type: indicesType('at'), run: at },
  slice: { args: ['array', 'number', 'number'], type: indicesType('slice'), run: slice },
  range: { args: ['number', 'number', 'number'], optional: 1, type: indicesType('range'), run: range },
  cartesian: { args: ['array'], type: matrixType('array'), run: cartesian },
  map: transform(project('map')),
  filter: transform(project('filter'), 'boolean'),
  flatMap: transform(project('flatMap'), 'array'),
  reduce: {
    args: ['array', 'dynamic', 'dynamic'], bind: 'reduce', run: reduce,
    type: types => types[1] === types[2] ? types[1] : 'dynamic',
  },
  groupBy: transform(byKey(false)),
  uniqueBy: transform(byKey(true), 'dynamic', 'boolean'),
  sortBy: transform(sortBy, ['number', 'string']),
} satisfies Record<string, Descriptor>;
