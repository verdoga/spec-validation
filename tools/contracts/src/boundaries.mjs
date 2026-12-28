import { predicate } from './coverage.mjs';
import { evaluateCondition } from './conditions.mjs';
import { inspect } from './expression-check.mjs';
import { createSimulator } from './trace.mjs';
import { arrayType, integerRange } from './trace-types.mjs';
import { boundaryExpressions, integral } from './boundary-expressions.mjs';
import { boundaryFields } from './boundary-fields.mjs';
import { stringDomain } from './string-domain.mjs';
import { adjacentInteger, compareNumbers, isNumeric, numberKey, parseInteger } from './exact.mjs';

const measures = {
  minValue: 'value', minValueExclusive: 'value', maxValue: 'value', maxValueExclusive: 'value',
  minItems: 'items', maxItems: 'items', minLength: 'length', maxLength: 'length',
};
const numberType = /^(?:u?int\d+|integer|safeint|float\d*|decimal\d*|numeric)$/;
const numberId = n => n?.$integer ?? n;
const thresholdOf = (schema, key) => schema.exactBounds?.[key] === undefined
  ? schema[key] : parseInteger(schema.exactBounds[key]);

// Соседние числа JSON. Для дробных порогов целого аргумента сам порог недоступен.
function neighbor(value, direction, discrete) {
  if (!direction) return value;
  if (discrete) {
    if (!Number.isFinite(value) || Math.abs(value) >= Number.MAX_SAFE_INTEGER) {
      return adjacentInteger(value, direction);
    }
    return direction < 0 ? Math.ceil(value) - 1 : Math.floor(value) + 1;
  }
  if (!Number.isFinite(value)) return;
  if (value === 0) return direction * Number.MIN_VALUE;
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  view.setBigUint64(0, view.getBigUint64(0) + BigInt(Math.sign(value) * direction));
  return view.getFloat64(0);
}

function shape(types, field) {
  const chain = [field], visited = new Set();
  for (let t = types.get(field.type); t && !visited.has(t); t = types.get(t.base)) {
    visited.add(t);
    chain.push(t);
  }
  const literal = /^(?:"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)$/i;
  const finite = literal.test(field.type) ? [JSON.parse(field.type)] :
    chain[1]?.kind === 'Enum' ? chain[1].values : undefined;
  if (finite?.length && finite.every(v => typeof v === 'string')) return { field, chain, finite, measure: 'length' };
  if (finite?.length && finite.every(v => typeof v === 'number')) {
    return { field, chain, finite, measure: 'value', base: finite.every(Number.isInteger) ? 'integer' : 'numeric' };
  }
  const base = [field.type, ...chain.slice(1).map(t => t.id), chain.at(-1)?.base].find(id => numberType.test(id));
  const measure = base ? 'value' : arrayType(field.type) || chain.some(t => t.kind === 'Array' || t.kind === 'Tuple') ? 'items'
    : field.type === 'string' || chain.some(t => t.id === 'string' || t.base === 'string') ? 'length' : undefined;
  return { field, chain, base, measure };
}

// Для перечисления проверяем каждый элемент один раз. Неопределённый
// @pattern не даёт ни свидетеля, ни доказательства пустоты множества.
function finiteStatus(info, index, size) {
  if (!info.sizes) {
    const allowed = new Set(), uncertain = new Map();
    for (const value of info.finite) {
      const match = index.normalize(value, info.field.type, info.field);
      if (match.error && !match.reason) continue;
      let measure = value;
      if (typeof value === 'string') {
        measure = 0;
        for (const _ of value) measure++;
      }
      if (match.reason) uncertain.set(measure, match.reason);
      else allowed.add(measure);
    }
    info.sizes = { allowed, uncertain };
  }
  const { allowed, uncertain } = info.sizes;
  if (size === undefined ? allowed.size : allowed.has(size)) return;
  return (size === undefined ? uncertain.values().next().value : uncertain.get(size)) ?? 'outside-type';
}

function unavailable(shape, n, index) {
  if (shape.alternatives) {
    let reason = 'outside-type';
    for (const option of shape.alternatives) {
      const error = unavailable(option, n, index);
      if (!error) return;
      if (error !== 'outside-type') reason = error;
    }
    return reason;
  }
  const { field, chain, measure, finite } = shape;
  const range = integerRange(shape.base, true);
  if (range && (compareNumbers(n, range[0]) < 0 || compareNumbers(n, range[1]) > 0)) return 'outside-type';
  if (!isNumeric(n) || (Number.isInteger(n) && !Number.isSafeInteger(n))) return 'numeric-limit';
  if (measure === 'value') {
    const match = index.normalize(n, field.type, field);
    if (match.error) return match.reason ?? 'outside-type';
    for (const rule of shape.invariants ?? []) {
      const metadata = { self: { type: rule.subject.type } };
      if (evaluateCondition(rule.args[0], { self: n, metadata, assignable: index.assignable }) === false) {
        return 'invariant';
      }
    }
    return;
  }
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) return 'outside-type';
  if (chain[1]?.kind === 'Tuple' && n !== chain[1].elements.length) return 'outside-type';
  if (finite) return finiteStatus(shape, index, n);
  const [min, max] = measure === 'items' ? ['minItems', 'maxItems'] : ['minLength', 'maxLength'];
  return chain.some(t => n < t[min] || n > t[max]) ? 'outside-type' : undefined;
}

// Для каждой точки нужны только предпосылки, которым достаточно значения
// одного пути. Номер правила сохраняет порядок отказов и короткого замыкания.
function conditions(rules, analyze) {
  const entries = [], required = new Map(), constants = [];
  for (const [position, rule] of rules.entries()) {
    const condition = predicate(rule);
    if (condition === undefined) continue;
    const result = analyze(rule, condition);
    if (!result) continue;
    const { paths, comparisons } = result;
    const entry = { rule, position, condition, paths, comparisons };
    entries.push(entry);
    if (rule.kind !== 'requires' || paths.length > 1) continue;
    if (!paths.length) constants.push(entry);
    else {
      if (!required.has(paths[0])) required.set(paths[0], []);
      required.get(paths[0]).push(entry);
    }
  }

  function unreachable(entry, comparison, value) {
    const { reference: path, expr, measure } = comparison;
    if (measure !== 'value' || !path) return;
    const { rule, position, condition, paths } = entry;
    const context = path.split('.').reduceRight((child, key) => ({ [key]: child }), value);
    const first = rule.kind === 'requires' || rule.kind === 'invariant';
    let rejected = Infinity;
    for (const group of [constants, required.get(path) ?? []]) for (const other of group) {
      if (other.position >= rejected || first && other.position >= position) break;
      if (evaluateCondition(other.condition, context) === false) rejected = other.position;
    }
    if (rejected < position) return 'precondition';
    if (paths.every(p => p === path)) {
      const observed = new Set();
      const outcome = evaluateCondition(condition, context, observed);
      if (outcome !== null && !observed.has(expr)) return 'short-circuit';
    }
    if (rejected < Infinity) return 'precondition';
  }
  return { entries, unreachable };
}

function observations(calls, measure, select) {
  const values = new Map();
  for (const { scenario, call } of calls) {
    const seen = new Set();
    for (const raw of select(call)) {
      const actual = measure === 'value' ? raw
        : measure === 'items' && Array.isArray(raw) ? raw.length
        : measure === 'length' && typeof raw === 'string' ? [...raw].length : undefined;
      if (!isNumeric(actual)) continue;
      const key = numberKey(actual);
      if (seen.has(key)) continue;
      seen.add(key);
      if (!values.has(key)) values.set(key, []);
      values.get(key).push({ scenario, alias: call.alias, source: call.source });
    }
  }
  return values;
}

const keys = [...Object.keys(measures), 'pattern'];
const constrained = t => t.exactBounds !== undefined || keys.some(k => t[k] !== undefined);

function emptyIntegers(chain, base) {
  const [min, max] = integerRange(base, true) ?? [];
  let low = min === undefined ? undefined : BigInt(numberId(min));
  let high = max === undefined ? undefined : BigInt(numberId(max));
  for (const schema of chain) {
    for (const name of ['minValue', 'minValueExclusive', 'maxValue', 'maxValueExclusive']) {
      const value = thresholdOf(schema, name);
      if (value === undefined || Number.isInteger(value) && !Number.isSafeInteger(value)) continue;
      const lower = name.startsWith('min'), strict = name.endsWith('Exclusive');
      const round = lower === strict ? Math.floor : Math.ceil;
      let n = BigInt(value.$integer ?? round(value));
      if (strict) n += lower ? 1n : -1n;
      if (lower && (low === undefined || n > low)) low = n;
      if (!lower && (high === undefined || n < high)) high = n;
    }
  }
  return low !== undefined && high !== undefined && low > high;
}

function emptyRange({ measure, chain, base }) {
  if (integral.test(base)) return emptyIntegers(chain, base);
  const [min, max] = measure === 'length' ? ['minLength', 'maxLength'] :
    measure === 'items' ? ['minItems', 'maxItems'] : ['minValue', 'maxValue'];
  let low = measure === 'value' ? -Infinity : 0, high = Infinity;
  for (const t of chain) {
    if (t[min] !== undefined) low = Math.max(low, t[min]);
    if (t[max] !== undefined) high = Math.min(high, t[max]);
    if (t.minValueExclusive !== undefined) low = Math.max(low, neighbor(t.minValueExclusive, 1, false));
    if (t.maxValueExclusive !== undefined) high = Math.min(high, neighbor(t.maxValueExclusive, -1, false));
  }
  return low > high;
}

function comparisonShape(comparison, index, rules) {
  const { alternatives, reference, measure } = comparison;
  if (!alternatives.length) return;
  if (/^(?:old|new)\.data\./.test(reference)) for (const info of alternatives) {
    const { owner, name } = info.field;
    if (!owner || info.invariants) continue;
    const sources = new Set([owner]);
    for (const type of sources) {
      const schema = index.types.get(type);
      if (schema?.base) sources.add(schema.base);
      for (const operand of schema?.intersections ?? []) sources.add(operand);
      for (const r of rules.get(type + '.' + name) ?? []) {
        if (r.kind === 'invariant' && r.subject?.kind === 'ModelProperty') (info.invariants ??= []).push(r);
      }
    }
  }
  if (alternatives.length === 1) return alternatives[0];
  const names = new Set(alternatives.map(x => x.field.type));
  const base = alternatives.every(x => integral.test(x.base)) ? 'integer' : 'numeric';
  return { alternatives, measure, base, field: { type: names.size === 1 ? [...names][0] : measure === 'items' ? 'array' : base } };
}

export function analyzeBoundaries(ir, scenarios = [], { strong = false } = {}) {
  const points = [], unsupported = [], diagnostics = [];
  const accepted = scenarios.filter(s => s.status === 'passed' || s.status === 'negative');
  const byOperation = new Map(), rules = new Map();
  const operations = new Map(ir.operations.map(op => [op.id, op]));
  const { calls, index } = createSimulator(ir), { types } = index;
  for (const scenario of accepted) {
    for (const call of calls(scenario)) {
      if (!byOperation.has(call.operation)) byOperation.set(call.operation, []);
      byOperation.get(call.operation).push({ scenario: scenario.id, call });
    }
  }
  // Прямой вызов API может миновать analyzeSpec. Ошибка формы или
  // оператора оставляет непроверенными целые поддеревья, включая циклы.
  // Также проверяем инварианты полей, используемые при анализе снимков.
  function checked(rule, result) {
    const { diagnostics: issues } = result;
    if (!issues.length) return result;
    const row = { operation: rule.owner, rule: rule.id, source: rule.source };
    unsupported.push({ ...row, reason: issues[0].code });
    for (const issue of issues) diagnostics.push({ ...row, ...issue });
  }
  for (const rule of ir.rules) {
    if (!operations.has(rule.owner)) {
      const condition = predicate(rule);
      if (condition !== undefined && !checked(rule, inspect(condition, undefined, true))) continue;
    }
    if (!rules.has(rule.owner)) rules.set(rule.owner, []);
    rules.get(rule.owner).push(rule);
  }
  function narrow(field, type) {
    const branch = { ...field, type };
    if (types.get(type)?.kind !== 'Union') {
      const { measure } = shape(types, branch);
      if (measure !== 'value') delete branch.exactBounds;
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
        const threshold = thresholdOf(schema, operator);
        const key = operator + numberId(threshold);
        if (!isNumeric(threshold) || seen.has(key)) continue;
        seen.add(key);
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
    const analyze = local.length && boundaryExpressions(op, local, operations, index, field => shape(types, field));
    const { entries, unreachable } = conditions(local, (rule, condition) => checked(rule, analyze(condition)));
    const add = (path, shape, condition, comparison, observed, domain) => {
      const { operator, threshold, measure, pointer = '', expr } = comparison;
      const rule = condition.id;
      const common = { operation: op.id, path, type: shape?.field.type, measure,
        rule, source: condition.source, operator, threshold };
      if (!shape || !measure || shape.measure !== measure || comparison.shifted) {
        unsupported.push({ ...common, reason: comparison.shifted ? 'temporal-context' : 'unsupported-domain' });
        return;
      }
      observed ??= observations(calls, 'value',
        call => call.comparisons.get(rule)?.get(expr)?.[comparison.side] ?? []);
      const start = points.length;
      for (const [i, position] of ['below', 'at', 'above'].entries()) {
        const value = neighbor(threshold, i - 1, measure !== 'value' || integral.test(shape.base));
        let reason = unavailable(shape, value, index) ||
          (expr && unreachable(comparison.entry, comparison, value));
        const id = rule + pointer + ':' + position;
        if (reason === 'pattern-limit' || reason === 'type-limit') {
          unsupported.push({ ...common, id, position, value, reason });
        }
        const evidence = reason ? [] : observed.get(numberKey(value)) ?? [];
        // Фактическое типизированное значение уже доказывает допустимость длины.
        if (domain && !reason && !evidence.length) {
          const result = domain.probe(value);
          if (result.status === 'impossible') reason = 'outside-pattern';
          if (result.status === 'unknown') {
            reason = result.reason;
            unsupported.push({ ...common, id, position, value, reason });
          }
        }
        points.push({ ...common, id, position, value: isNumeric(value) ? value : null,
          available: !reason, ...(reason && { reason }), evidence });
      }
      const triple = points.slice(start);
      const none = !triple.some(p => p.available);
      for (const { id, position, value, reason } of triple) {
        if (reason === 'numeric-limit' && (none || value === null)) unsupported.push({ ...common, id, position, reason });
      }
    };
    fields.visit(op, (info, path, node, select) => {
      const { field, domain, thresholds } = info;
      const observed = observations(calls, info.measure, select);
      const source = schema => schema.source ?? (ir.structural?.hasNode(node)
        ? ir.structural.getNodeAttribute(node, 'source') : undefined) ?? op.source;
      const location = source(info.chain.find(constrained));
      const result = !observed.size && domain?.probe();
      const finite = !observed.size && info.finite && finiteStatus(info, index);
      if (!observed.size && (result?.status === 'impossible' || emptyRange(info) || finite === 'outside-type')) {
        diagnostics.push({ severity: 'error', code: 'BOUNDARY_EMPTY_DOMAIN', source: location,
          message: 'Ограничения исключают все значения ' + op.id + ' ' + path + ' (' + field.type + ')' });
      }
      const before = unsupported.length;
      for (const { schema, operator, threshold, measure } of thresholds) {
        add(path, info, { id: op.id + ':' + path + '@' + operator + '=' + numberId(threshold), source: source(schema) },
          { threshold, operator, measure }, observed, domain);
      }
      if ((result?.status === 'unknown' || finite === 'pattern-limit' || finite === 'type-limit') &&
          unsupported.length === before) {
        unsupported.push({ operation: op.id, path, type: field.type, source: location,
          measure: info.measure, operator: finite === 'type-limit' ? 'type' : 'pattern', reason: result?.reason ?? finite });
      }
    });
    for (const entry of entries) for (const comparison of entry.comparisons) {
      add(comparison.path, comparisonShape(comparison, index, rules), entry.rule, { ...comparison, entry });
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
