import { predicate } from './coverage.mjs';
import { typeIndex } from './trace-types.mjs';
import { stringDomain } from './string-domain.mjs';
import { scopeSamples } from './exploration-scopes.mjs';

const literal = name => /^(?:true|false|null|-?\d+(?:\.\d+)?|"(?:[^"\\]|\\.)*")$/.test(name);
const numeric = /^(?:u?int\d+|float\d*|decimal\d*|numeric|integer|safeint)$/;
const comparisons = new Set(['gt', 'ge', 'lt', 'le', 'eq', 'ne']);
const dates = new Map([
  ['plainDate', '2000-01-01'], ['plainTime', '12:00:00'],
  ['utcDateTime', '2000-01-01T12:00:00Z'], ['offsetDateTime', '2000-01-01T12:00:00+01:00'],
]);
const maxSize = 8192;

// Вариации одного параметра пробуем до многомерного перебора.
function product(fields, cap, limit) {
  if (fields.some(([, choices]) => !choices.length)) return [];
  const count = fields.reduce((n, [, choices]) => n * choices.length, 1);
  if (count > cap) limit('combinations');
  const results = [], base = fields.map(([, choices]) => choices[0]);
  const emit = values => {
    const row = Object.fromEntries(fields.flatMap(([k], i) => values[i] === undefined ? [] : [[k, values[i]]]));
    results.push(row);
  };
  emit(base);
  if (count > cap) {
    for (let k = 1; k < cap && results.length < cap; k++) {
      for (let i = 0; i < fields.length && results.length < cap; i++) {
        const choices = fields[i][1];
        if (k < choices.length) emit(base.with(i, choices[k]));
      }
    }
  }
  for (let i = 1; i < count && i < cap && results.length < cap; i++) {
    let n = i, changed = 0;
    const row = fields.map(([, choices]) => {
      const position = n % choices.length;
      if (position) changed++;
      n = Math.floor(n / choices.length);
      return choices[position];
    });
    // Варианты каждого поля уже уникальны. Для большой модели не храним
    // копии всех строк в виде ключей JSON, пропускаем однофакторные повторы.
    if (count <= cap || changed > 1) emit(row);
  }
  return results;
}

export function inputs(ir, boundaries, strong, limited, observations = new Map(), details = [], index = typeIndex(ir)) {
  const hints = new Map(), { types } = index;
  const domains = new Map(), sizes = new Map();
  const combinations = strong ? 96 : 32, perField = strong ? 24 : 12;
  const maxDepth = strong ? 6 : 4;
  let remaining;
  function hint(op, path, value, map = hints) {
    const key = op + ':' + path;
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(value);
  }
  for (const point of boundaries?.points ?? []) {
    if (point.available) hint(point.operation, point.path, point.value,
      ['length', 'items'].includes(point.measure) ? sizes : hints);
  }
  function visit(op, expr) {
    if (!expr || typeof expr !== 'object' || 'literal' in expr) return;
    for (const [operator, args] of Object.entries(expr)) {
      if (comparisons.has(operator) && Array.isArray(args)) {
        const [left, right] = args;
        const path = left?.path ?? right?.path, raw = left?.path ? right : left;
        const value = raw && typeof raw === 'object' && 'literal' in raw ? raw.literal : raw;
        if (path && (typeof value !== 'object' || value === null)) {
          hint(op, path, value);
          if (typeof value === 'number') {
            hint(op, path, value - 1);
            hint(op, path, value + 1);
          }
        }
      }
      visit(op, args);
    }
  }
  for (const rule of ir.rules) visit(rule.owner, predicate(rule));
  const scoped = scopeSamples(ir, hints, observations, perField);

  function limit(op, path, code, info = {}) {
    limited.add(code);
    details.push({ limit: code, operation: op.id, source: op.source, path, ...info });
  }
  function fields(operation, specs, path, depth, schema = path, tuple = false) {
    const choices = [];
    for (const p of specs) {
      if (remaining < 0) {
        if (!p.optional) return [];
        continue;
      }
      const location = tuple ? schema + '[' + p.name + ']' : schema + '.' + p.name;
      const list = values(operation, p, path + '.' + p.name, depth, location);
      choices.push([p.name, p.optional ? [undefined, ...list] : list]);
    }
    return product(choices, combinations, code => limit(operation, path, code));
  }
  function values(operation, spec, path, depth, schema = path) {
    if (--remaining < 0) {
      if (remaining === -1) limit(operation, path, 'value-size', { reason: 'field-count' });
      return [];
    }
    if (depth > maxDepth) { limit(operation, path, 'value-depth'); return []; }
    // У наблюдения путь конкретный (arg.items.0), а у ограничения он общий
    // для типа элемента (arg.items[]) или отдельной ветви объединения.
    const original = spec.type, key = operation.id + ':' + path, bound = operation.id + ':' + schema;
    const direct = new Set([...(hints.get(key) ?? []), ...(hints.get(bound) ?? [])]);
    const requested = new Set([...(sizes.get(key) ?? []), ...(sizes.get(bound) ?? [])]);
    const before = details.length, distinct = new Map();
    const seenLimits = new Set();
    function fail(code, info) {
      if (seenLimits.has(code)) return;
      seenLimits.add(code);
      limit(operation, path, code, { type: original, ...info });
    }
    function offer(value) {
      if (value === undefined) return false;
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        // На широкой модели даже одна строка JSON может оказаться слишком
        // велика. Прерываем подсчёт уже на первых полях, переваливших лимит.
        let length = 1;
        for (const field of Object.keys(value)) {
          length += JSON.stringify(field).length + 2 + JSON.stringify(value[field]).length;
          if (length > maxSize) { fail('value-size', { reason: 'json-size' }); return false; }
        }
      }
      const match = index.normalize(value, original, spec);
      if (match.reason) fail('no-values', { reason: match.reason });
      if (match.error) return false;
      const encoded = JSON.stringify(value);
      if (encoded.length > maxSize) { fail('value-size', { reason: 'json-size' }); return false; }
      if (distinct.size === perField && !distinct.has(encoded)) { fail('values'); return false; }
      distinct.set(encoded, value);
      return true;
    }
    // В исходном вызове могут быть ссылки на непредставленные значения.
    // Подсказка дополняет генератор, только если проходит ту же проверку типа.
    function observed(size) {
      const fields = path.split('.');
      for (const call of observations.get(operation.id) ?? []) {
        const value = fields.reduce((v, k) => v != null && Object.hasOwn(v, k) ? v[k] : undefined, call);
        if (size !== undefined && (typeof value !== 'string' || [...value].length !== size)) continue;
        if (offer(value)) return true;
      }
      return false;
    }
    const candidates = [];
    const bounds = [spec], visited = new Set(bounds);
    let name = original, def = types.get(name);
    while (def?.kind === 'Scalar' && !numeric.test(name) && def.base && !visited.has(def)) {
      visited.add(def);
      bounds.push(def);
      name = def.base;
      def = types.get(name);
    }
    if (def) bounds.push(def);
    for (const value of direct) if (!offer(value) && distinct.size === perField) break;
    scoped(key, name, bounds, offer, fail);
    if (literal(name)) candidates.push(JSON.parse(name));
    else if (numeric.test(name)) {
      for (const b of bounds) for (const k of ['minValue', 'maxValue', 'minValueExclusive', 'maxValueExclusive']) {
        if (b[k] !== undefined) candidates.push(b[k], b[k] + 1, b[k] - 1);
      }
      candidates.push(0, 1, -1, 2);
    } else if (name === 'boolean') candidates.push(false, true);
    else if (name === 'unknown') candidates.push(null, 0, 'x', true, [], {});
    else if (dates.has(name)) candidates.push(dates.get(name));
    else if (name === 'string') {
      for (const value of ['x', '', 'A', '1']) offer(value);
      const lengths = new Set([...requested, ...bounds.flatMap(t => [t.minLength, t.maxLength])]);
      lengths.delete(undefined);
      const constraint = JSON.stringify(bounds.map(b => [b.minLength, b.maxLength, b.pattern]));
      if (!domains.has(constraint)) domains.set(constraint, stringDomain(bounds));
      const domain = domains.get(constraint);
      lengths.add(undefined); // Допустимое значение может лежать за обеими ближайшими границами.
      for (const size of lengths) {
        if (size === undefined && distinct.size) break;
        if (size !== undefined && [...distinct.values()].some(s => [...s].length === size)) continue;
        const probe = domain.probe(size);
        if (probe.status === 'impossible') continue;
        if (probe.status === 'witness' && offer(probe.value)) continue;
        if (!observed(size) && probe.status === 'unknown') {
          fail(probe.reason === 'string-size' ? 'value-size' : 'no-values',
            { reason: probe.reason, ...(size !== undefined && { size }) });
        }
      }
    } else if (def?.kind === 'Enum') {
      for (const value of def.values) if (!offer(value) && distinct.size === perField) break;
    } else if (def?.kind === 'Union') {
      for (const type of def.variants) {
        candidates.push(...values(operation, { ...spec, type }, path, depth + 1, schema + '<' + type + '>'));
        if (remaining < 0) break;
      }
    } else if (def?.kind === 'Model') candidates.push(...fields(operation, def.properties ?? [], path, depth + 1, schema));
    else if (def?.kind === 'Record') candidates.push({});
    else if (def?.kind === 'Tuple') {
      const specs = def.elements.map((type, i) => ({ type, name: String(i) }));
      candidates.push(...fields(operation, specs, path, depth + 1, schema, true).map(row => Object.values(row)));
    } else if (def?.kind === 'Array') {
      offer([]);
      const lengths = new Set([1, 2, ...requested, ...bounds.flatMap(t => [t.minItems, t.maxItems])]);
      let elements;
      for (const size of lengths) {
        if (!Number.isInteger(size) || size <= 0 || bounds.some(b => size < b.minItems || size > b.maxItems)) continue;
        elements ??= values(operation, { type: def.element }, path + '.0', depth + 1, schema + '[]');
        if (!elements.length) break;
        // Проверяем размер сериализации до выделения массива для заданного порога.
        const item = elements.find(v => 1 + size * (JSON.stringify(v).length + 1) <= maxSize);
        if (item === undefined) { fail('value-size', { reason: 'json-size', size }); continue; }
        if (!offer(Array(size).fill(item)) && distinct.size === perField) break;
      }
    } else {
      const parent = types.get(name.slice(0, name.lastIndexOf('.')));
      const position = parent?.kind === 'Enum' ? parent.members.indexOf(name) : -1;
      if (position >= 0) candidates.push(parent.values[position]);
    }
    for (const value of candidates) {
      if (!offer(value) && distinct.size === perField) break;
    }
    if (!distinct.size && path.startsWith('arg.') && !observed() && details.length === before) {
      fail('no-values', { reason: 'no-candidate' });
    }
    return [...distinct.values()];
  }

  return operation => {
    remaining = strong ? 4096 : 1024;
    const args = fields(operation, operation.parameters, 'arg', 0);
    const outcomes = operation.returns.flatMap(type => {
      const results = values(operation, { type }, 'result', 0);
      if (!results.length) return [{ type }];
      return results.map(value => ({ type, value }));
    });
    if (!args.length || !outcomes.length) limited.add('no-values');
    return { args, outcomes };
  };
}
