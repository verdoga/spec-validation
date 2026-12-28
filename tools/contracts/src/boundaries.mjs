import { predicate } from './coverage.mjs';
import { conditionPaths, evaluateCondition } from './conditions.mjs';
import { traceCalls } from './trace.mjs';
import { integerRange, typeIndex } from './trace-types.mjs';
import { boundaryFields } from './boundary-fields.mjs';
import { stringDomain } from './string-domain.mjs';

const relations = { lt: 'gt', le: 'ge', gt: 'lt', ge: 'le', eq: 'eq', ne: 'ne' };
const measures = {
  minValue: 'value', minValueExclusive: 'value', maxValue: 'value', maxValueExclusive: 'value',
  minItems: 'items', maxItems: 'items', minLength: 'length', maxLength: 'length',
};
const temporal = new Set(['always', 'eventually', 'next', 'until']);
const numberType = /^(?:u?int\d+|integer|safeint|float\d*|decimal\d*|numeric)$/;
const integral = /^(?:u?int\d+|integer|safeint)$/;
const read = (object, path) => path.split('.').reduce((value, k) =>
  value != null && Object.hasOwn(value, k) ? value[k] : undefined, object);

// Соседние числа JSON. Для дробных порогов целого аргумента сам порог недоступен.
function neighbor(value, direction, discrete) {
  if (!direction) return value;
  if (discrete) return direction < 0 ? Math.ceil(value) - 1 : Math.floor(value) + 1;
  if (value === 0) return direction * Number.MIN_VALUE;
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  view.setBigUint64(0, view.getBigUint64(0) + BigInt(Math.sign(value) * direction));
  return view.getFloat64(0);
}

function comparisons(expr, callback, pointer = '$', shifted = false) {
  if (!expr || typeof expr !== 'object') return;
  for (const [operator, args] of Object.entries(expr)) {
    if (operator === 'literal') continue;
    if (Object.hasOwn(relations, operator) && Array.isArray(args)) {
      for (const [i, side] of args.entries()) {
        const path = side?.path ?? side?.count?.path;
        const other = args[1 - i];
        const threshold = other?.literal ?? other;
        if (typeof path === 'string' && Number.isFinite(threshold)) {
          callback({ expr, path, pointer, threshold, shifted,
            measure: side.path ? 'value' : 'items', operator: i ? relations[operator] : operator });
        }
      }
    }
    comparisons(args, callback, pointer + '.' + operator, shifted || temporal.has(operator));
  }
}

function shape(types, field) {
  const chain = [field];
  for (let t = types.get(field.type); t && !chain.includes(t); t = types.get(t.base)) chain.push(t);
  const literal = /^(?:"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)$/i;
  const finite = literal.test(field.type) ? [JSON.parse(field.type)] :
    chain[1]?.kind === 'Enum' ? chain[1].values : undefined;
  if (finite?.length && finite.every(v => typeof v === 'string')) return { field, chain, finite, measure: 'length' };
  if (finite?.length && finite.every(v => typeof v === 'number')) {
    return { field, chain, finite, measure: 'value', base: finite.every(Number.isInteger) ? 'integer' : 'numeric' };
  }
  const base = [field.type, ...chain.slice(1).map(t => t.id)].find(id => numberType.test(id));
  const measure = base ? 'value' : chain.some(t => t.kind === 'Array') ? 'items'
    : field.type === 'string' || chain.some(t => t.id === 'string' || t.base === 'string') ? 'length' : undefined;
  return { field, chain, base, measure };
}

function unavailable(shape, n, index) {
  const { field, chain, measure, finite } = shape;
  const range = integerRange(shape.base);
  if (range && (n < range[0] || n > range[1])) return 'outside-type';
  if (!Number.isFinite(n) || (Number.isInteger(n) && !Number.isSafeInteger(n))) return 'numeric-limit';
  if (measure === 'value') return index.mismatch(n, field.type, field) ? 'outside-type' : undefined;
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) return 'outside-type';
  if (finite && !finite.some(v => [...v].length === n && !index.mismatch(v, field.type, field))) return 'outside-type';
  const [min, max] = measure === 'items' ? ['minItems', 'maxItems'] : ['minLength', 'maxLength'];
  return chain.some(t => n < t[min] || n > t[max]) ? 'outside-type' : undefined;
}

// Отсекаем только доказуемый отказ до вычисления сравнения. Отсутствие других
// аргументов в искусственном контексте нельзя трактовать как их реальное отсутствие.
function unreachable(rules, rule, comparison, value) {
  const { path, expr, measure } = comparison;
  if (measure !== 'value') return;
  const context = path.split('.').reduceRight((child, key) => ({ [key]: child }), value);
  const first = rule.kind === 'requires' || rule.kind === 'invariant';
  const relevant = first ? rules.slice(0, rules.indexOf(rule) + 1) : rules;
  for (const other of relevant) {
    if (other !== rule && other.kind !== 'requires') continue;
    const condition = predicate(other);
    if (conditionPaths(condition).some(p => p !== path)) continue;
    const observed = new Set();
    const outcome = evaluateCondition(condition, context, observed);
    if (other === rule) {
      if (outcome !== null && !observed.has(expr)) return 'short-circuit';
    } else if (outcome === false) return 'precondition';
  }
}

function observations(calls, measure, select, rule, expr) {
  const values = new Map();
  for (const { scenario, call } of calls) {
    if (expr && !call.comparisons.get(rule)?.has(expr)) continue;
    const seen = new Set();
    for (const raw of select(call)) {
      const actual = measure === 'value' ? raw
        : measure === 'items' && Array.isArray(raw) ? raw.length
        : measure === 'length' && typeof raw === 'string' ? [...raw].length : undefined;
      if (!Number.isFinite(actual) || seen.has(actual)) continue;
      seen.add(actual);
      if (!values.has(actual)) values.set(actual, []);
      values.get(actual).push({ scenario, alias: call.alias, source: call.source });
    }
  }
  return values;
}

const keys = [...Object.keys(measures), 'pattern'];
const constrained = t => keys.some(k => t[k] !== undefined);

function emptyRange({ measure, chain, base }) {
  const [min, max] = measure === 'length' ? ['minLength', 'maxLength'] :
    measure === 'items' ? ['minItems', 'maxItems'] : ['minValue', 'maxValue'];
  let [low, high] = integerRange(base) ?? [measure === 'value' ? -Infinity : 0, Infinity];
  for (const t of chain) {
    if (t[min] !== undefined) low = Math.max(low, t[min]);
    if (t[max] !== undefined) high = Math.min(high, t[max]);
    if (t.minValueExclusive !== undefined) low = Math.max(low, neighbor(t.minValueExclusive, 1, integral.test(base)));
    if (t.maxValueExclusive !== undefined) high = Math.min(high, neighbor(t.maxValueExclusive, -1, integral.test(base)));
  }
  return low > high || (integral.test(base) && Math.ceil(low) > Math.floor(high));
}

// Пути сравнений не обязаны содержать декораторы на типах.
function resolve(types, operation, path) {
  const [root, arg, ...fields] = path.split('.');
  if (root !== 'arg') return;
  let p = operation.parameters.find(p => p.name === arg);
  for (const key of fields) p = types.get(p?.type)?.properties?.find(p => p.name === key);
  if (p) return shape(types, p);
}

export function analyzeBoundaries(ir, scenarios = [], { strong = false } = {}) {
  const points = [], unsupported = [], diagnostics = [];
  const accepted = scenarios.filter(s => s.status === 'passed' || s.status === 'negative');
  const byOperation = new Map(), rules = new Map();
  for (const scenario of accepted) {
    for (const call of traceCalls(ir, scenario)) {
      if (!byOperation.has(call.operation)) byOperation.set(call.operation, []);
      byOperation.get(call.operation).push({ scenario: scenario.id, call });
    }
  }
  const types = new Map(ir.types.map(t => [t.id, t])), index = typeIndex(ir);
  for (const rule of ir.rules) {
    if (!rules.has(rule.owner)) rules.set(rule.owner, []);
    rules.get(rule.owner).push(rule);
  }
  function narrow(field, type) {
    const branch = { ...field, type };
    if (types.get(type)?.kind !== 'Union') {
      const { measure } = shape(types, branch);
      for (const key of keys) {
        if ((key === 'pattern' ? 'length' : measures[key]) !== measure) delete branch[key];
      }
    }
    return branch;
  }
  const domains = new Map();
  function prepare(field) {
    const info = shape(types, field);
    if (!info.chain.some(constrained)) return;
    const thresholds = [], seen = new Set();
    for (const schema of info.chain) {
      for (const [operator, measure] of Object.entries(measures)) {
        const threshold = schema[operator];
        if (!Number.isFinite(threshold) || seen.has(operator + threshold)) continue;
        seen.add(operator + threshold);
        thresholds.push({ schema, operator, threshold, measure });
      }
    }
    let domain;
    if (!info.finite && info.measure === 'length' && info.chain.some(t => t.pattern !== undefined)) {
      const key = JSON.stringify(info.chain.map(t => [t.minLength, t.maxLength, t.pattern]));
      if (!domains.has(key)) domains.set(key, stringDomain(info.chain));
      domain = domains.get(key);
      // Совместимый формат без порогов не порождает точек. Противоречия и
      // неопределённые форматы проверяем по каждому пути с его наблюдениями.
      if (!thresholds.length && domain.probe().status === 'witness') return;
    }
    const emptyArray = info.measure === 'items' && info.chain.some(t => t.maxItems === 0);
    return { ...info, thresholds, domain, emptyArray };
  }
  const fields = boundaryFields(types, ir.operations, { constrained, prepare, narrow, index, strong });
  for (const op of ir.operations) {
    const local = rules.get(op.id) ?? [], calls = byOperation.get(op.id) ?? [];
    const add = (path, shape, condition, comparison, observed, domain) => {
      const { operator, threshold, measure, pointer = '', expr } = comparison;
      const rule = condition.id;
      const common = { operation: op.id, path, type: shape?.field.type, measure,
        rule, source: condition.source, operator, threshold };
      if (!shape || !measure || shape.measure !== measure || comparison.shifted) {
        unsupported.push({ ...common, reason: comparison.shifted ? 'temporal-context' : 'unsupported-domain' });
        return;
      }
      observed ??= observations(calls, measure, call => [read(call, path)], rule, expr);
      const start = points.length;
      for (const [i, position] of ['below', 'at', 'above'].entries()) {
        const value = neighbor(threshold, i - 1, measure !== 'value' || integral.test(shape.base));
        let reason = unavailable(shape, value, index) ||
          (expr && unreachable(local, condition, comparison, value));
        const id = rule + pointer + ':' + position;
        const evidence = reason ? [] : observed.get(value) ?? [];
        // Фактическое типизированное значение уже доказывает допустимость длины.
        if (domain && !reason && !evidence.length) {
          const result = domain.probe(value);
          if (result.status === 'impossible') reason = 'outside-pattern';
          if (result.status === 'unknown') {
            reason = result.reason;
            unsupported.push({ ...common, id, position, value, reason });
          }
        }
        points.push({ ...common, id, position, value: Number.isFinite(value) ? value : null,
          available: !reason, ...(reason && { reason }), evidence });
      }
      const triple = points.slice(start);
      if (!triple.some(p => p.available)) {
        for (const { id, position, reason } of triple) {
          if (reason === 'numeric-limit') unsupported.push({ ...common, id, position, reason });
        }
      }
    };
    fields.visit(op, (info, path, node, select) => {
      const { field, domain, thresholds } = info;
      const observed = observations(calls, info.measure, select);
      const source = schema => schema.source ?? (ir.structural?.hasNode(node)
        ? ir.structural.getNodeAttribute(node, 'source') : undefined) ?? op.source;
      const location = source(info.chain.find(constrained));
      const result = !observed.size && domain?.probe();
      if (!observed.size && (result?.status === 'impossible' || emptyRange(info) ||
          info.finite?.every(value => index.mismatch(value, field.type, field)))) {
        diagnostics.push({ severity: 'error', code: 'BOUNDARY_EMPTY_DOMAIN', source: location,
          message: 'Ограничения исключают все значения ' + op.id + ' ' + path + ' (' + field.type + ')' });
      }
      const before = unsupported.length;
      for (const { schema, operator, threshold, measure } of thresholds) {
        add(path, info, { id: op.id + ':' + path + '@' + operator + '=' + threshold, source: source(schema) },
          { threshold, operator, measure }, observed, domain);
      }
      if (result?.status === 'unknown' && unsupported.length === before) {
        unsupported.push({ operation: op.id, path, type: field.type, source: location,
          measure: 'length', operator: 'pattern', reason: result.reason });
      }
    });
    for (const rule of local) {
      comparisons(predicate(rule), c => add(c.path, resolve(types, op, c.path), rule, c));
    }
  }
  const applicable = points.filter(p => p.available);
  const missing = applicable.filter(p => !p.evidence.length).map(p => p.id);
  const total = applicable.length, covered = total - missing.length;
  const percent = accepted.length && total ? 100 * covered / total : null;
  const limit = fields.limit();
  const reason = limit ? 'limit' : !total ? (unsupported.length ? 'unsupported'
    : points.length ? 'no-available-points' : 'no-boundaries') : !accepted.length ? 'no-scenarios'
    : accepted.length !== scenarios.length ? 'invalid-scenarios' : unsupported.length ? 'unsupported' : undefined;
  if (limit) diagnostics.push({ severity: 'warning', code: 'BOUNDARIES_LIMIT', source: limit.source,
    message: 'Исчерпан лимит обхода вложенных полей для граничных значений — ' + limit.message });
  return { status: percent === null ? 'not-evaluated' : reason ? 'partial' : 'evaluated',
    ...(reason && { reason }), total, covered, percent, points, missing, unsupported, diagnostics };
}
