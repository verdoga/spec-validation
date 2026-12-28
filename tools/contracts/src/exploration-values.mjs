import { predicate } from './coverage.mjs';
import { typeIndex } from './trace-types.mjs';

const literal = name => /^(?:true|false|null|-?\d+(?:\.\d+)?|"(?:[^"\\]|\\.)*")$/.test(name);
const numeric = /^(?:u?int\d+|float\d*|decimal\d*|numeric|integer|safeint)$/;
const comparisons = new Set(['gt', 'ge', 'lt', 'le', 'eq', 'ne']);

// Вариации одного параметра пробуем до многомерного перебора.
function product(fields, cap, limited) {
  if (fields.some(([, choices]) => !choices.length)) return [];
  const count = fields.reduce((n, [, choices]) => n * choices.length, 1);
  if (count > cap) limited.add('combinations');
  const results = new Map(), base = fields.map(([, choices]) => choices[0]);
  const emit = values => {
    const row = Object.fromEntries(fields.flatMap(([k], i) => values[i] === undefined ? [] : [[k, values[i]]]));
    results.set(JSON.stringify(row), row);
  };
  emit(base);
  if (count > cap) {
    for (let k = 1; k < cap && results.size < cap; k++) {
      for (let i = 0; i < fields.length && results.size < cap; i++) {
        const choices = fields[i][1];
        if (k < choices.length) emit(base.with(i, choices[k]));
      }
    }
  }
  for (let i = 1; i < count && i < cap && results.size < cap; i++) {
    let n = i;
    emit(fields.map(([, choices]) => {
      const current = choices[n % choices.length];
      n = Math.floor(n / choices.length);
      return current;
    }));
  }
  return [...results.values()];
}

export function inputs(ir, boundaries, strong, limited) {
  const hints = new Map(), types = new Map(ir.types.map(t => [t.id, t])), index = typeIndex(ir);
  const combinations = strong ? 96 : 32, perField = strong ? 24 : 12;
  const maxDepth = strong ? 6 : 4;
  let remaining;
  function hint(op, path, value) {
    const key = op + ':' + path;
    if (!hints.has(key)) hints.set(key, new Set());
    hints.get(key).add(value);
  }
  for (const point of boundaries?.points ?? []) {
    if (point.available) hint(point.operation, point.path, point.value);
  }
  function visit(op, expr) {
    if (!expr || typeof expr !== 'object' || 'literal' in expr) return;
    for (const [operator, args] of Object.entries(expr)) {
      if (comparisons.has(operator) && Array.isArray(args)) {
        const [left, right] = args;
        const path = left?.path ?? right?.path, value = left?.path ? right : left;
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

  function fields(operation, specs, path, depth) {
    return product(specs.map(p => {
      const list = values(operation, p, path + '.' + p.name, depth);
      return [p.name, p.optional ? [undefined, ...list] : list];
    }), combinations, limited);
  }
  function values(operation, spec, path, depth) {
    if (--remaining < 0) { limited.add('value-size'); return []; }
    if (depth > maxDepth) { limited.add('value-depth'); return []; }
    const original = spec.type, direct = [...(hints.get(operation + ':' + path) ?? [])];
    const nested = name => values(operation, { type: name }, path, depth + 1);
    const candidates = [...direct];
    const bounds = [spec];
    let name = original, def = types.get(name);
    while (def?.kind === 'Scalar' && !numeric.test(name) && def.base && !bounds.includes(def)) {
      bounds.push(def);
      name = def.base;
      def = types.get(name);
    }
    if (def) bounds.push(def);
    if (literal(name)) candidates.push(JSON.parse(name));
    else if (numeric.test(name)) {
      for (const b of bounds) for (const k of ['minValue', 'maxValue', 'minValueExclusive', 'maxValueExclusive']) {
        if (b[k] !== undefined) candidates.push(b[k], b[k] + 1, b[k] - 1);
      }
      candidates.push(0, 1, -1, 2);
    } else if (name === 'boolean') candidates.push(false, true);
    else if (name === 'string') {
      candidates.push('x', '', 'A', '1');
      for (const size of [...direct, ...bounds.flatMap(t => [t.minLength, t.maxLength])]) {
        if (Number.isInteger(size) && size >= 0 && size <= 128) candidates.push('x'.repeat(size));
      }
    } else if (def?.kind === 'Enum') candidates.push(...def.values);
    else if (def?.kind === 'Union') for (const type of def.variants) candidates.push(...nested(type));
    else if (def?.kind === 'Model') candidates.push(...fields(operation, def.properties ?? [], path, depth + 1));
    else if (def?.kind === 'Array') {
      const elements = values(operation, { type: def.element }, path + '.0', depth + 1);
      candidates.push([]);
      for (const size of [1, 2, ...direct, ...bounds.flatMap(t => [t.minItems, t.maxItems])]) {
        if (Number.isInteger(size) && size > 0 && size <= 8 && elements.length) candidates.push(Array(size).fill(elements[0]));
      }
    }
    const distinct = new Map();
    for (const value of candidates) {
      if (index.mismatch(value, original, spec)) continue;
      const key = JSON.stringify(value);
      if (key.length > 8192) { limited.add('value-size'); continue; }
      if (distinct.size === perField && !distinct.has(key)) { limited.add('values'); break; }
      distinct.set(key, value);
    }
    return [...distinct.values()];
  }

  return operation => {
    remaining = strong ? 4096 : 1024;
    const args = fields(operation.id, operation.parameters, 'arg', 0);
    const outcomes = operation.returns.flatMap(type => {
      const results = values(operation.id, { type }, 'result', 0);
      if (!results.length) return [{ type }];
      return results.map(value => ({ type, value }));
    });
    if (!args.length || !outcomes.length) limited.add('no-values');
    return { args, outcomes };
  };
}
