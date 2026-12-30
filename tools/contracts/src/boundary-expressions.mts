import { inspect } from './expression-check.mjs';
import { restrictVariants } from './expression-types.mjs';
import { limitIssue, record } from './expression-values.mjs';
import { historyOps, operation } from './expression-operators.mjs';
import { arrayType, type TypeIndex } from './trace-types.mjs';
import { sitePath } from './iterations.mjs';
import { compareNumbers, exactOps, isNumeric, type Numeric } from './exact.mjs';
import { conditionDag, restoreConditionDag } from './condition-dag.mjs';
import type { Spend } from './value-operators.mjs';
import type { Operation, Rule } from './model.mjs';
import type { ExpressionInfo, Inspection, OperationVisit, PathGuard, PathMode, Visitor } from './expression-model.mjs';
import type { BoundaryInput, Field, Shape } from './boundary-types.mjs';

const reverse = { lt: 'gt', le: 'ge', gt: 'lt', ge: 'le', eq: 'eq', ne: 'ne' } as const;
export const integral = /^(?:u?int\d+|integer|safeint)$/;
const position = (key: string) => /^(0|[1-9]\d*)$/.test(key) && Number(key) < 0xffffffff;
const array: Field = { type: 'array', kind: 'Array' };
const integer = { type: 'integer' }, numeric = { type: 'numeric' };
const size = { ...integer, minValue: 0, maxValue: 0xffffffff };

interface DomainInfo extends ExpressionInfo {
  element?: DomainInfo;
  domains?: Shape[];
  selection?: { source: DomainInfo; parts: string[] };
  origins?: DomainInfo[];
  accumulator?: boolean;
  recurrent?: DomainInfo[];
  families?: Set<string>;
  countOf?: DomainInfo;
}

interface DomainVisit extends OperationVisit {
  inputs: DomainInfo[];
  accumulator?: DomainInfo;
}

interface Walk {
  cache: Map<DomainInfo, Map<string, { depth: number; values: Shape[] }>>;
  active: Set<DomainInfo[]>;
  repeats: number;
}

export interface Comparison {
  expr: object;
  pointer: string;
  expressionPath: string;
  path: string;
  side: 0 | 1;
  threshold?: Numeric;
  measure: 'value' | 'items';
  operator: keyof typeof reverse;
  shifted: boolean;
  reference?: BoundaryInput;
  sources?: BoundaryInput[];
  alternatives: Shape[];
}

type Pending = Omit<Comparison, 'alternatives'> & { inputs: Set<DomainInfo | undefined> };
export interface Analysis extends Inspection { comparisons: Comparison[] }

function isComparison(op: string): op is keyof typeof reverse {
  return Object.hasOwn(reverse, op);
}

// undefined — динамическое выражение, null — константа с неизвестным
// значением. Во втором случае нельзя молча пропустить сравнение.
function thresholdOf(expr: unknown, spend: Spend): Numeric | null | undefined {
  if (typeof expr === 'number') return expr;
  if (!record(expr)) return;
  if (typeof expr.literal === 'number') return expr.literal;
  for (const op of ['integer', 'decimal', 'rational'] as const) {
    const arg = expr[op], text = record(arg) ? arg.literal : arg;
    if (typeof text !== 'string') continue;
    const exact = exactOps[op].run([text], { spend });
    if (!isNumeric(exact)) return null;
    if (typeof exact === 'number' || exact.$integer) return exact;
    // Соседи Number применимы только при точном обратном преобразовании
    // кратчайшей десятичной записи. Иначе сохраняем дробь целиком.
    const n = Number(exactOps.numberText.run([exact], { spend }));
    return compareNumbers(n, exact) === 0 ? n : exact;
  }
}

// В проверенном условии с единственным внешним путём заменяем count(path)
// самим путём, а при вычислении передаём по этому адресу число. Проекция
// неприменима, если нужен сам массив, его элементы или снимок. Копии узлов
// нужны для наблюдения короткого замыкания, исходное условие не меняем.
export function countCondition(condition: unknown, path: string) {
  let valid = true;
  const copies = new Map<object, object>(), aliases = new Set([path]);
  const memo = conditionDag(condition) && new WeakMap<object, Map<string, unknown>>();
  const source = (x: unknown) => record(x) && typeof x.path === 'string' && aliases.has(x.path);
  function project(x: unknown): unknown {
    if (!valid) return;
    if (!memo || !x || typeof x !== 'object') return copyNode(x);
    let scopes = memo.get(x);
    if (!scopes) memo.set(x, scopes = new Map());
    const key = JSON.stringify([...aliases]);
    if (scopes.has(key)) return scopes.get(key);
    const result = copyNode(x);
    scopes.set(key, result);
    return result;
  }
  function copyNode(x: unknown): unknown {
    if (Array.isArray(x)) return x.map(project);
    if (!record(x) || 'literal' in x) return x;
    if (source(x.count)) return x.count;
    const [op] = Object.keys(x);
    // Не переносим псевдоним через другую область связывания имён.
    if (source(x) || historyOps.has(op) || aliases.size > 1 && (op === 'define' || operation(op)?.bind)) {
      valid = false;
      return;
    }
    if (Array.isArray(x.let)) {
      const [name, input, body] = x.let;
      if (aliases.has(name)) { valid = false; return; }
      if (source(input)) {
        aliases.add(name);
        const result = { let: [name, input, project(body)] };
        aliases.delete(name);
        return result;
      }
    }
    const copy = Object.fromEntries(Object.entries(x).map(([key, value]) => [key, project(value)]));
    if (!memo) copies.set(x, copy);
    return copy;
  }
  const expr = project(condition);
  if (valid && memo) {
    try { restoreConditionDag(expr); }
    catch { return null; }
  }
  return valid ? { expr, copies } : null;
}

// Схемы пути нужны и для is, и для выбора соседей сравнения. У элемента
// цикла selector содержит *, у явно запрошенной позиции — её номер.
export function boundaryExpressions(operation: Operation, rules: ReadonlyMap<string, Rule[]>, operations: ReadonlyMap<string, Operation>,
    index: TypeIndex, shape: (field: Field) => Shape) {
  const { types, properties, variants } = index;
  function context(operation: Operation) {
    const local = rules.get(operation.id) ?? [];
    const snapshot = local.find(r => r.kind === 'snapshot');
    const sites = new Map<string, string>(local.filter(r => r.kind === 'call').map(r => [r.args[0], r.args[1]]));
    const parameters = new Map(operation.parameters.map(p => [p.name, p]));
    return { operation, snapshot, sites, parameters, cache: new Map<string, Shape[]>() };
  }
  const contexts = new Map<string, ReturnType<typeof context>>();
  const workThreshold = 100000, depthThreshold = 128;
  let work: number;
  let currentPath: string;
  let limit: ReturnType<typeof limitIssue> | undefined;
  function spend(cost = 1) {
    work -= cost;
    if (work >= 0) return true;
    limit ??= limitIssue('boundary-work', workThreshold, workThreshold - work, currentPath);
    return false;
  }

  function family(info: Shape): string {
    if (info.measure === 'value') return 'number';
    if (info.measure === 'items') return 'array';
    if (info.measure === 'length') return 'string';
    const type = info.field.type, schema = types.get(type);
    if (schema?.kind === 'Model' || schema?.kind === 'Record') return 'object';
    if (type === 'null') return type;
    if (['boolean', 'true', 'false'].includes(type) || info.chain.some(t => t.base === 'boolean')) return 'boolean';
    return 'dynamic';
  }

  const projection = { base: (type: string) => family(shape({ type })), properties, accepts: index.accepts, types };
  function project({ operation, snapshot, sites, parameters }: ReturnType<typeof context>,
      selector: string, guards?: PathGuard[], mode?: PathMode, outcome?: string): Shape[] {
    let [root, ...parts] = selector.split('.'), op = operation;
    if (root === 'history' || root === 'steps') {
      const match = sitePath(selector, name => sites.has(name));
      if (!match) return [];
      const target = operations.get(sites.get(match.site)!);
      if (!target) return [];
      op = target;
      parts = match.parts;
      if (root === 'history') {
        if (!parts.length) return [shape(array)];
        const key = parts.shift()!;
        if (key !== '*' && !position(key)) return [];
      }
      if (!parts.length) return [];
      root = parts.shift()!;
    }
    let fields: Field[];
    if (root === 'arg') {
      const key = parts.shift();
      if (key === undefined) return [];
      const field = op === operation ? parameters.get(key) : op.parameters.find(p => p.name === key);
      if (!field) return [];
      fields = [field];
    } else if (root === 'result') fields = (op.returns ?? [])
      .filter(type => outcome === undefined || type === outcome).map(type => ({ type }));
    else if (snapshot && ['old', 'new'].includes(root) && parts.shift() === 'data') {
      fields = [{ type: snapshot.args[0] }];
    } else return [];

    // Варианты с одинаковым родительским типом имеют одинаковый набор
    // полей. На последнем шаге сохраняем ограничения каждого самого поля.
    const shapes: Shape[] = [];
    for (let i = 0; i <= parts.length; i++) {
      const key = parts[i], last = key === undefined;
      const restricted = guards?.filter(g => g.tail === parts.length - i);
      const result: Field[] = [], seen = new Set<string>();
      for (const original of fields) {
        const ids = variants(original.type);
        const current = restricted?.length ? new Set(ids) : undefined;
        for (const id of current ?? ids) {
          if (!spend()) return [];
          if (!last && seen.has(id)) continue;
          seen.add(id);
          const schema = types.get(id);
          if (current && restricted && !restrictVariants(current, id, schema, mode, restricted, projection)) continue;
          if (last) {
            shapes.push(shape(original.type === id ? original : { ...original, type: id }));
            continue;
          }
          const element = schema?.element ?? arrayType(id);
          const property = properties(id).get(key);
          if (property) result.push({ ...property, owner: id });
          else if (schema?.kind === 'Tuple') {
            if (key === '*') {
              if (!spend(schema.elements.length)) return [];
              for (const type of schema.elements) result.push({ type });
            } else if (position(key) && schema.elements[Number(key)]) result.push({ type: schema.elements[Number(key)] });
          } else if (element && (schema?.kind === 'Record' || key === '*' || position(key))) {
            result.push({ type: element });
          }
        }
      }
      if (last || !result.length) break;
      fields = result;
    }
    return shapes;
  }

  function schemas(selector: string, guards?: PathGuard[], mode?: PathMode, outcome?: string, event = operation.id): Shape[] {
    let source = contexts.get(event);
    if (!source) {
      const op = operations.get(event);
      if (!op) return [];
      contexts.set(event, source = context(op));
    }
    if (guards?.length) return project(source, selector, guards, mode, outcome);
    const key = outcome === undefined ? selector : selector + ':' + outcome;
    const known = source.cache.get(key);
    if (known) return known;
    const result = project(source, selector, guards, mode, outcome);
    if (work < 0) return [];
    source.cache.set(key, result);
    return result;
  }
  function resolvePath(path: string, mode?: PathMode, selector = path, outcome?: string, guards?: PathGuard[], event?: string) {
    const result = schemas(selector, guards, mode, outcome, event);
    if (mode === 'probe') return result.map(x => x.field.type);
    if (mode === 'record') return result.length > 0 && result.every(s => types.get(s.field.type)?.kind === 'Record');
    const kinds = [...new Set(result.map(family))];
    return mode === 'kinds' || kinds.length > 1 ? kinds : kinds[0];
  }

  // Общий тип неоднородного массива может быть dynamic, хотя у каждой
  // строки, например, третья позиция — целое. Храним связь с источником
  // и раскрываем такие позиции только для числовых сравнений.
  function bind(info: DomainInfo, source: DomainInfo, parts: string[]): DomainInfo {
    // project вернул схему первого аргумента из кеша. После рекурсивного
    // вызова у параметра могут появиться значения вне этой схемы.
    if (source.recurrent) {
      const current = { ...info, selection: { source, parts } };
      if (!parts.length && source.families && source.families.size > 1) {
        return { ...current, type: 'dynamic', kinds: [...source.families], checked: undefined,
          excluded: undefined, constant: undefined };
      }
      return current;
    }
    if (!parts.length || info.path || info.sources || info.domains || info.selection) return info;
    return { ...info, selection: { source, parts } };
  }
  // Один выбор позиции может многократно пройти через общий результат
  // let или if. Кеш действует только до конца выбора, так что advance
  // следующей итерации всегда виден. Результаты, зависящие от активного
  // пути рекурсии, не переиспользуем.
  function select(info: DomainInfo | undefined, parts: string[], depth = 0,
      walk: Walk = { cache: new Map(), active: new Set(), repeats: 0 }): Shape[] {
    if (!info || !spend()) return [];
    if (depth > depthThreshold) {
      limit ??= limitIssue('boundary-depth', depthThreshold, depth, currentPath);
      work = -1;
      return [];
    }
    const key = JSON.stringify(parts), cache = walk.cache.get(info);
    const known = cache?.get(key);
    // При более длинном префиксе проверяем предел глубины заново.
    if (known && depth <= known.depth) return known.values;
    const before = walk.repeats;
    const values = expand(info, parts, depth, walk);
    if (before === walk.repeats && work >= 0) {
      const choices = cache ?? new Map<string, { depth: number; values: Shape[] }>();
      if (!cache) walk.cache.set(info, choices);
      choices.set(key, { depth, values: known?.values ?? values });
    }
    return known?.values ?? values;
  }
  function expand(info: DomainInfo, parts: string[], depth: number, walk: Walk): Shape[] {
    if (info.inactivePath) return [];
    const next = (source: DomainInfo | undefined, tail = parts) => select(source, tail, depth + 1, walk);
    const union = (choices: Iterable<DomainInfo>, tail?: string[]) => {
      const result = new Set<Shape>();
      for (const choice of choices) {
        const values = next(choice, tail);
        if (!spend(values.length)) return [];
        for (const value of values) result.add(value);
      }
      return [...result];
    };
    if (info.recurrent) {
      walk.repeats++;
      if (walk.active.has(info.recurrent)) return [];
      walk.active.add(info.recurrent);
      const result = union(info.recurrent);
      walk.active.delete(info.recurrent);
      return result;
    }
    if (info.origins) return union(info.origins);
    if (info.sources) return union(info.sources);
    if (info.selection) {
      const targets = next(info.selection.source, [...info.selection.parts, ...parts]);
      if (targets.length) return targets;
    }
    if (parts.length) {
      if (info.path) return schemas((info.selector ?? info.path) + '.' + parts.join('.'), undefined, undefined, info.outcome, info.event);
      const [key, ...tail] = parts;
      if (key === '*' && info.items) return union(info.items, tail);
      if (key === '*' || position(key)) return next(info.items?.[Number(key)] ?? info.element, tail);
      return next(info.fields?.get(key), tail);
    }
    if (info.domains) return info.domains;
    if (info.path) {
      const result = schemas(info.selector ?? info.path, info.guards, undefined, info.outcome, info.event);
      const { checked } = info;
      if (!checked) return result;
      const narrowed = result.filter(x => checked.includes(family(x)));
      if (narrowed.length) return narrowed;
    }
    if (info.type === 'array') {
      const n = info.accumulator ? undefined : info.items?.length;
      return [shape(n === undefined ? array : { ...array, minItems: n, maxItems: n })];
    }
    if (info.type === 'number') {
      const n = info.constant;
      return [shape(typeof n === 'number' && Number.isFinite(n) ?
        { ...Number.isInteger(n) ? integer : numeric, minValue: n, maxValue: n } : numeric)];
    }
    return [];
  }
  const domains = (info?: DomainInfo) => select(info, []);
  const whole = (choices: Shape[]) => choices.length > 0 && choices.every(x => integral.test(x.base ?? ''));
  function discrete(info: DomainInfo) {
    return whole(domains(info));
  }
  function widen(seed: DomainInfo, seen = new Map<DomainInfo, DomainInfo>()): DomainInfo {
    const cached = seen.get(seed);
    if (cached) return cached;
    if (!spend()) return seed;
    let item = seed;
    if (seed.type === 'number') item = { type: 'number', domains: [shape(discrete(seed) ? integer : numeric)] };
    if (seed.type === 'array') item = { type: 'array', accumulator: true, element: seed.element,
      items: seed.items?.map(x => widen(x, seen)) };
    seen.set(seed, item);
    return item;
  }
  // Первый аргумент и результат следующего шага могут принадлежать
  // разным семействам. Сохраняем все источники значений для сравнения.
  function repeated(seed: DomainInfo) {
    return { ...seed, recurrent: [seed], families: new Set(seed.kinds ?? [seed.type]) };
  }
  const accumulator = (seed: DomainInfo) => repeated(widen(seed));
  function advance(source: DomainInfo, next: DomainInfo) {
    // inspect передаёт сюда только результат repeated или accumulator.
    source.recurrent!.push(next);
    const kinds = source.families!, count = kinds.size;
    if (kinds.has('dynamic')) return false;
    for (const kind of next.kinds ?? next.checked ?? [next.type]) kinds.add(kind);
    return kinds.size !== count;
  }

  return function analyze(expr: unknown): Analysis {
    work = workThreshold;
    currentPath = '$';
    limit = undefined;
    const found = new Map<string, Pending>();
    function visit({ op, expr, path, args, inputs, info, branches, accumulator, shifted }: DomainVisit): DomainInfo {
      if (isComparison(op)) {
        for (const i of [0, 1] as const) {
          const side = args[i];
          if (!record(side)) continue;
          const name = side.path ?? (record(side.count) && side.count.path);
          if (typeof name !== 'string') continue;
          const pointer = path.replace(/\[(\d+)\]/g, '.$1');
          // Несколько вызовов функции уточняют одну и ту же точку.
          let comparison = found.get(pointer);
          if (!comparison) {
            const threshold = thresholdOf(args[1 - i], spend);
            if (threshold === undefined) continue;
            comparison = { expr, pointer, expressionPath: path, path: name, side: i, threshold: threshold ?? undefined, shifted,
              measure: side.path ? 'value' : 'items', operator: i ? reverse[op] : op, inputs: new Set() };
            found.set(pointer, comparison);
          }
          comparison.shifted ||= shifted;
          comparison.inputs.add(side.path ? inputs[i] : inputs[i].countOf);
        }
      }
      const [a, b, c] = inputs;
      if (op === 'get' && !info.path && b.selection?.parts[0] === '*') {
        const keys = b.selection.source.items;
        if (keys?.length && keys.every((x): x is DomainInfo & { constant: string } =>
          typeof x.constant === 'string' && !x.constant.includes('.'))) {
          return { ...info, origins: keys.map(x => bind({ type: 'dynamic' }, a, [x.constant])) };
        }
      }
      if (op === 'filter' || op === 'sortBy' || op === 'slice' || op === 'flatMap') {
        return { ...info, element: bind(info.element!, op === 'flatMap' ? b : a, ['*']) };
      }
      if (op === 'at') return bind(info, a, [Number.isSafeInteger(b.constant) ? String(b.constant) : '*']);
      if (op === 'count') {
        const arrays = domains(a).filter(x => x.measure === 'items');
        const sizes = arrays.map(x => {
          const bounds = { ...size };
          for (const t of x.chain) {
            if (t.kind === 'Tuple') bounds.minValue = bounds.maxValue = t.elements.length;
            if (t.minItems !== undefined && t.minItems > bounds.minValue) bounds.minValue = t.minItems;
            if (t.maxItems !== undefined && t.maxItems < bounds.maxValue) bounds.maxValue = t.maxItems;
          }
          return shape(bounds);
        });
        return { ...info, countOf: a, domains: sizes.length ? sizes : [shape(size)] };
      }
      if (branches && (!branches.yes.length || !branches.no.length)) return info;
      if (op === 'if') return { ...info, origins: [b, c] };
      if (op === 'reduce') return { ...info, origins: accumulator?.recurrent };
      if (op === 'length') return { ...info, domains: [shape(size)] };
      if (op === 'indexOf') return { ...info, domains: [shape({ ...integer, minValue: -1 })] };
      if (['positions', 'range', 'codePoints'].includes(op)) {
        return { ...info, element: { type: 'number', domains: [shape(op === 'range' ? integer : size)] } };
      }
      if (op === 'integer' || ['add', 'sub', 'mul', 'mod'].includes(op) && inputs.every(discrete) ||
          ['min', 'max', 'sum'].includes(op) && whole(select(a, ['*'])) ||
          ['round', 'trunc'].includes(op) && b.constant === 0) {
        return { ...info, domains: [shape(integer)] };
      }
      return info;
    }
    const visitor: Visitor = { atPath: path => { currentPath = path; }, bind, repeated, advance, accumulator, operation: visit };
    const result: Inspection = inspect(expr, { resolvePath, variantPath: true }, true, visitor);
    const comparisons: Comparison[] = [];
    for (const { inputs, ...comparison } of found.values()) {
      currentPath = comparison.expressionPath;
      const choices = [...inputs].flatMap(domains);
      const alternatives = [...new Set(choices.filter(x => x.measure === comparison.measure))];
      const sources = new Map<string, BoundaryInput>();
      let complete = true;
      for (const input of inputs) {
        const value = input?.countOf ?? input, path = value?.selector ?? value?.path;
        if (!path || input?.recurrent || input?.selection?.source.recurrent ||
            value?.recurrent || value?.selection?.source.recurrent) {
          complete = false;
          continue;
        }
        const measure = input?.countOf ? 'items' : comparison.measure;
        sources.set(measure + ':' + path, { path, measure });
      }
      const addresses = [...sources.values()];
      if (complete && addresses.length === 1 && !addresses[0].path.includes('*')) comparison.reference = addresses[0];
      if (addresses.some(s => s.path !== comparison.path || s.measure !== comparison.measure)) {
        comparison.sources = addresses;
      }
      comparisons.push({ ...comparison, alternatives });
    }
    if (limit) result.diagnostics.push(limit);
    return { ...result, comparisons };
  };
}
