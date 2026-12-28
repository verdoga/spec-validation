import { predicate } from './coverage.mjs';
import { conditionPaths, evaluateCondition } from './conditions.mjs';
import { traceCalls } from './trace.mjs';
import { typeIndex } from './trace-types.mjs';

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
  const base = [field.type, ...chain.slice(1).map(t => t.id)].find(id => numberType.test(id));
  const measure = base ? 'value' : chain.some(t => t.kind === 'Array') ? 'items'
    : field.type === 'string' || chain.some(t => t.id === 'string') ? 'length' : undefined;
  return { field, chain, base, measure };
}

function unavailable(shape, n, index) {
  const { field, chain, measure } = shape;
  if (!Number.isFinite(n) || (Number.isInteger(n) && !Number.isSafeInteger(n))) return 'numeric-limit';
  if (measure === 'value') return index.mismatch(n, field.type, field) ? 'outside-type' : undefined;
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) return 'outside-type';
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

function observe(calls, path, measure, value, rule, expr) {
  const evidence = [];
  for (const { scenario, call } of calls) {
    if (expr && !call.comparisons.get(rule)?.has(expr)) continue;
    const raw = read(call, path);
    const actual = measure === 'value' ? raw
      : measure === 'items' && Array.isArray(raw) ? raw.length
      : measure === 'length' && typeof raw === 'string' ? [...raw].length : undefined;
    if (actual === value) evidence.push({ scenario, alias: call.alias, source: call.source });
  }
  return evidence;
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
  let remaining = strong ? 100000 : 10000;
  for (const op of ir.operations) {
    const fields = new Map(), local = rules.get(op.id) ?? [];
    const add = (path, shape, condition, comparison) => {
      const { operator, threshold, measure, pointer = '', expr } = comparison;
      const rule = condition.id;
      const common = { operation: op.id, path, type: shape?.field.type, measure,
        rule, source: condition.source, operator, threshold };
      if (!shape || !measure || shape.measure !== measure || comparison.shifted ||
          (measure === 'length' && shape.chain.some(t => t.pattern !== undefined))) {
        unsupported.push({ ...common, reason: comparison.shifted ? 'temporal-context' : 'unsupported-domain' });
        return;
      }
      for (const [i, position] of ['below', 'at', 'above'].entries()) {
        const value = neighbor(threshold, i - 1, measure !== 'value' || integral.test(shape.base));
        const reason = unavailable(shape, value, index) ||
          (expr && unreachable(local, condition, comparison, value));
        const id = rule + pointer + ':' + position;
        const evidence = reason ? [] : observe(byOperation.get(op.id) ?? [], path, measure, value, rule, expr);
        points.push({ ...common, id, position, value: Number.isFinite(value) ? value : null,
          available: !reason, ...(reason && { reason }), evidence });
      }
    };
    function walk(field, path, node, parents) {
      if (--remaining < 0) return;
      const info = shape(types, field);
      fields.set(path, info);
      const seen = new Set();
      for (const schema of info.chain) {
        for (const [operator, measure] of Object.entries(measures)) {
          const threshold = schema[operator];
          if (!Number.isFinite(threshold) || seen.has(operator + threshold)) continue;
          seen.add(operator + threshold);
          const source = schema.source ?? (ir.structural?.hasNode(node)
            ? ir.structural.getNodeAttribute(node, 'source') : undefined) ?? op.source;
          add(path, info, { id: op.id + ':' + path + '@' + operator + '=' + threshold, source },
            { threshold, operator, measure });
        }
      }
      const model = types.get(field.type);
      if (model?.kind !== 'Model' || parents.has(model)) return;
      if (parents.size >= (strong ? 32 : 12)) { remaining = -1; return; }
      for (const p of model.properties) {
        if (remaining < 0) break;
        walk(p, path + '.' + p.name, model.id + '.' + p.name, new Set(parents).add(model));
      }
    }
    for (const p of op.parameters) walk(p, 'arg.' + p.name, op.id + '::parameters.' + p.name, new Set());
    for (const rule of local) {
      comparisons(predicate(rule), c => add(c.path, fields.get(c.path), rule, c));
    }
  }
  const applicable = points.filter(p => p.available);
  const missing = applicable.filter(p => !p.evidence.length).map(p => p.id);
  const total = applicable.length, covered = total - missing.length;
  const percent = accepted.length && total ? 100 * covered / total : null;
  const reason = remaining < 0 ? 'limit' : !total ? (unsupported.length ? 'unsupported'
    : points.length ? 'no-available-points' : 'no-boundaries') : !accepted.length ? 'no-scenarios'
    : accepted.length !== scenarios.length ? 'invalid-scenarios' : unsupported.length ? 'unsupported' : undefined;
  if (strong && remaining < 0) diagnostics.push({ severity: 'warning', code: 'BOUNDARIES_LIMIT',
    message: 'Исчерпан лимит обхода вложенных полей для граничных значений' });
  return { status: percent === null ? 'not-evaluated' : reason ? 'partial' : 'evaluated',
    ...(reason && { reason }), total, covered, percent, points, missing, unsupported, diagnostics };
}
