import { inspect } from './expression-check.mjs';
import { restrictVariants } from './expression-types.mjs';
import { arrayType } from './trace-types.mjs';
import { sitePath } from './iterations.mjs';
import { isNumeric, parseInteger } from './exact.mjs';

const reverse = { lt: 'gt', le: 'ge', gt: 'lt', ge: 'le', eq: 'eq', ne: 'ne' };
export const integral = /^(?:u?int\d+|integer|safeint)$/;
const position = key => /^(0|[1-9]\d*)$/.test(key) && Number(key) < 0xffffffff;
const array = { type: 'array', kind: 'Array' };
const integer = { type: 'integer' }, numeric = { type: 'numeric' };
const size = { ...integer, minValue: 0, maxValue: 0xffffffff };

// Схемы пути нужны и для is, и для выбора соседей сравнения. У элемента
// цикла selector содержит *, у явно запрошенной позиции — её номер.
export function boundaryExpressions(operation, local, operations, index, shape) {
  const { types, properties, variants } = index;
  const snapshot = local.find(r => r.kind === 'snapshot');
  const sites = new Map(local.filter(r => r.kind === 'call').map(r => [r.args[0], r.args[1]]));
  const parameters = new Map(operation.parameters.map(p => [p.name, p]));
  const cache = new Map();
  let work;

  function family(info) {
    if (info.measure === 'value') return 'number';
    if (info.measure === 'items') return 'array';
    if (info.measure === 'length') return 'string';
    const type = info.field.type, schema = types.get(type);
    if (['Model', 'Record'].includes(schema?.kind)) return 'object';
    if (type === 'null') return type;
    if (['boolean', 'true', 'false'].includes(type) || info.chain.some(t => t.base === 'boolean')) return 'boolean';
    return 'dynamic';
  }

  const projection = { base: type => family(shape({ type })), properties, accepts: index.accepts, types };
  function project(selector, guards, mode, outcome) {
    let [root, ...parts] = selector.split('.'), op = operation;
    if (root === 'history' || root === 'steps') {
      const match = sitePath(selector, name => sites.has(name));
      if (!match || !(op = operations.get(sites.get(match.site)))) return [];
      parts = match.parts;
      if (root === 'history') {
        if (!parts.length) return [shape(array)];
        const key = parts.shift();
        if (key !== '*' && !position(key)) return [];
      }
      root = parts.shift();
    }
    let fields;
    if (root === 'arg') {
      const key = parts.shift();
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
    for (let i = 0; i <= parts.length; i++) {
      const key = parts[i], last = key === undefined;
      const restricted = guards?.filter(g => g.tail === parts.length - i);
      const result = [], seen = new Set();
      for (const original of fields) {
        const current = restricted?.length ? new Set(variants(original.type)) : variants(original.type);
        for (const id of current) {
          if (--work < 0) return [];
          if (!last && seen.has(id)) continue;
          seen.add(id);
          const schema = types.get(id);
          if (restricted?.length && !restrictVariants(current, id, schema, mode, restricted, projection)) continue;
          if (last) {
            result.push(shape(original.type === id ? original : { ...original, type: id }));
            continue;
          }
          const element = schema?.element ?? arrayType(id);
          const property = properties(id).get(key);
          if (property) result.push({ ...property, owner: id });
          else if (schema?.kind === 'Tuple') {
            if (key === '*') {
              if ((work -= schema.elements.length) < 0) return [];
              for (const type of schema.elements) result.push({ type });
            } else if (position(key) && schema.elements[key]) result.push({ type: schema.elements[key] });
          } else if (element && (schema?.kind === 'Record' || key === '*' || position(key))) {
            result.push({ type: element });
          }
        }
      }
      if (last || !result.length) return result;
      fields = result;
    }
  }

  function schemas(selector, guards, mode, outcome) {
    if (guards?.length) return project(selector, guards, mode, outcome);
    const key = outcome === undefined ? selector : selector + ':' + outcome;
    if (!cache.has(key)) {
      const result = project(selector, guards, mode, outcome);
      if (work < 0) return [];
      cache.set(key, result);
    }
    return cache.get(key);
  }
  function resolvePath(path, mode, selector = path, outcome, guards) {
    const result = schemas(selector, guards, mode, outcome);
    if (mode === 'probe') return result.map(x => x.field.type);
    if (mode === 'record') return result.length > 0 && result.every(s => types.get(s.field.type)?.kind === 'Record');
    const kinds = [...new Set(result.map(family))];
    return mode === 'kinds' || kinds.length > 1 ? kinds : kinds[0];
  }

  // Общий тип неоднородного массива может быть dynamic, хотя у каждой
  // строки, например, третья позиция — целое. Храним связь с источником
  // и раскрываем такие позиции только для числовых сравнений.
  function bind(info, source, parts) {
    // project вернул схему первого аргумента из кеша. После рекурсивного
    // вызова у параметра могут появиться значения вне этой схемы.
    if (source.recurrent) {
      const current = { ...info, selection: { source, parts } };
      if (!parts.length && source.families.size > 1) {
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
  function select(info, parts, depth = 0, walk = { cache: new Map(), active: new Set(), repeats: 0 }) {
    if (!info || --work < 0) return [];
    if (depth > 128) { work = -1; return []; }
    const key = JSON.stringify(parts), cache = walk.cache.get(info);
    const known = cache?.get(key);
    // При более длинном префиксе проверяем предел глубины заново.
    if (known && depth <= known.depth) return known.values;
    const before = walk.repeats;
    const values = expand(info, parts, depth, walk);
    if (before === walk.repeats && work >= 0) {
      if (!cache) walk.cache.set(info, new Map());
      walk.cache.get(info).set(key, { depth, values: known?.values ?? values });
    }
    return known?.values ?? values;
  }
  function expand(info, parts, depth, walk) {
    const next = (source, tail = parts) => select(source, tail, depth + 1, walk);
    const union = (choices, tail) => {
      const result = new Set();
      for (const choice of choices) {
        const values = next(choice, tail);
        if ((work -= values.length) < 0) return [];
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
      if (info.path) return schemas((info.selector ?? info.path) + '.' + parts.join('.'));
      const [key, ...tail] = parts;
      if (key === '*' && info.items) return union(info.items, tail);
      if (key === '*' || position(key)) return next(info.items?.[key] ?? info.element, tail);
      return next(info.fields?.get(key), tail);
    }
    if (info.domains) return info.domains;
    if (info.path) {
      const result = schemas(info.selector ?? info.path, info.guards, undefined, info.outcome);
      if (!info.checked) return result;
      const narrowed = result.filter(x => info.checked.includes(family(x)));
      if (narrowed.length) return narrowed;
    }
    if (info.type === 'array') {
      const n = info.accumulator ? undefined : info.items?.length;
      return [shape(n === undefined ? array : { ...array, minItems: n, maxItems: n })];
    }
    if (info.type === 'number') {
      const n = info.constant;
      return [shape(Number.isFinite(n) ?
        { ...Number.isInteger(n) ? integer : numeric, minValue: n, maxValue: n } : numeric)];
    }
    return [];
  }
  const domains = info => select(info, []);
  const whole = choices => choices.length > 0 && choices.every(x => integral.test(x.base));
  function discrete(info) {
    return whole(domains(info));
  }
  function widen(seed, seen = new Map()) {
    if (seen.has(seed)) return seen.get(seed);
    if (--work < 0) return seed;
    let item = seed;
    if (seed.type === 'number') item = { type: 'number', domains: [shape(discrete(seed) ? integer : numeric)] };
    if (seed.type === 'array') item = { type: 'array', accumulator: true, element: seed.element,
      items: seed.items?.map(x => widen(x, seen)) };
    seen.set(seed, item);
    return item;
  }
  // Первый аргумент и результат следующего шага могут принадлежать
  // разным семействам. Сохраняем все источники значений для сравнения.
  function repeated(seed) {
    return { ...seed, recurrent: [seed], families: new Set(seed.kinds ?? [seed.type]) };
  }
  const accumulator = seed => repeated(widen(seed));
  function advance(source, next) {
    source.recurrent.push(next);
    const kinds = source.families, count = kinds.size;
    if (kinds.has('dynamic')) return false;
    for (const kind of next.kinds ?? next.checked ?? [next.type]) kinds.add(kind);
    return kinds.size !== count;
  }

  return function analyze(expr) {
    work = 100000;
    const found = new Map();
    function visit({ op, expr, path, args, inputs, info, branches, accumulator, shifted }) {
      if (Object.hasOwn(reverse, op)) {
        for (const [i, side] of args.entries()) {
          const name = side?.path ?? side?.count?.path, other = args[1 - i];
          const threshold = typeof other?.integer === 'string' ? parseInteger(other.integer) : other?.literal ?? other;
          if (typeof name !== 'string' || !isNumeric(threshold)) continue;
          const pointer = path.replace(/\[(\d+)\]/g, '.$1');
          // Несколько вызовов функции уточняют одну и ту же точку.
          if (!found.has(pointer)) found.set(pointer, { expr, pointer, path: name, side: i,
            threshold, measure: side.path ? 'value' : 'items', operator: i ? reverse[op] : op, inputs: new Set() });
          const comparison = found.get(pointer);
          comparison.shifted ||= shifted;
          comparison.inputs.add(side.path ? inputs[i] : inputs[i].countOf);
        }
      }
      const [a, b, c] = inputs;
      if (op === 'get' && !info.path && b.selection?.parts[0] === '*') {
        const keys = b.selection.source.items;
        if (keys?.length && keys.every(x => typeof x.constant === 'string' && !x.constant.includes('.'))) {
          return { ...info, origins: keys.map(x => bind({}, a, [x.constant])) };
        }
      }
      if (op === 'filter' || op === 'sortBy' || op === 'slice' || op === 'flatMap') {
        return { ...info, element: bind(info.element, op === 'flatMap' ? b : a, ['*']) };
      }
      if (op === 'at') return bind(info, a, [Number.isSafeInteger(b.constant) ? String(b.constant) : '*']);
      if (op === 'count') {
        const arrays = domains(a).filter(x => x.measure === 'items');
        const sizes = arrays.map(x => {
          const bounds = { ...size };
          for (const t of x.chain) {
            if (t.kind === 'Tuple') bounds.minValue = bounds.maxValue = t.elements.length;
            if (t.minItems > bounds.minValue) bounds.minValue = t.minItems;
            if (t.maxItems < bounds.maxValue) bounds.maxValue = t.maxItems;
          }
          return shape(bounds);
        });
        return { ...info, countOf: a, domains: sizes.length ? sizes : [shape(size)] };
      }
      if (branches && (!branches.yes.length || !branches.no.length)) return info;
      if (op === 'if') return { ...info, origins: [b, c] };
      if (op === 'reduce') return { ...info, origins: accumulator.recurrent };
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
    const result = inspect(expr, { resolvePath, variantPath: true }, true,
      { bind, repeated, advance, accumulator, operation: visit });
    const comparisons = [];
    for (const { inputs, ...comparison } of found.values()) {
      const choices = [...inputs].flatMap(domains);
      const alternatives = [...new Set(choices.filter(x => x.measure === comparison.measure))];
      const addresses = new Set([...inputs].map(x => x?.recurrent || x?.selection?.source.recurrent
        ? undefined : x?.selector ?? x?.path));
      const [source] = addresses;
      if (addresses.size === 1 && source && !source.includes('*')) comparison.reference = source;
      comparisons.push({ ...comparison, alternatives });
    }
    if (work < 0) result.diagnostics.push({ code: 'condition.limit', path: '$',
      severity: 'error', message: 'Превышен лимит проверки типов граничных значений' });
    return { ...result, comparisons };
  };
}
