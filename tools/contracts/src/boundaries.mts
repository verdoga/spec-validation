import { predicate } from './coverage.mjs';
import { evaluateCondition } from './conditions.mjs';
import { inspect } from './expression-check.mjs';
import { comparedAt, createSimulator } from './trace.mjs';
import { conditionDag } from './condition-dag.mjs';
import { observeOccurrences } from './expression-run-dag.mjs';
import type { ConditionEvaluation, EvaluationObserver, ObservationLimit } from './expression-run.mjs';
import { arrayType, integerRange, typeIndex, type TypeIndex } from './trace-types.mjs';
import { boundaryExpressions, countCondition, integral, type Analysis, type Comparison } from './boundary-expressions.mjs';
import { boundaryFields } from './boundary-fields.mjs';
import type { BoundaryGrowth } from './boundary-growth.mjs';
import { boundaryInputs } from './boundary-types.mjs';
import { BoundaryRecords, missingBoundaries } from './boundary-records.mjs';
import type { Bound, Field, Measure, PreparedField, SelectValues, Shape, Threshold } from './boundary-types.mjs';
import type { Constraints, Diagnostic, Operation, Rule, SourceLocation, Spec, SpecType } from './model.mjs';
import type { Scenario, Trace } from './scenario-model.mjs';
import { stringDomain } from './string-domain.mjs';
import { adjacentInteger, compareNumbers, isNumeric, numberKey, parseInteger, type Numeric } from './exact.mjs';
import { progressGroup } from './validation-progress.mjs';

interface Call { scenario: string; call: Trace }
interface Evidence { scenario: string; alias: string; source?: SourceLocation }

export interface BoundaryPoint {
  operation: string;
  path: string;
  type?: string;
  measure: Measure;
  rule: string;
  source?: SourceLocation;
  operator: Bound | Comparison['operator'];
  threshold: Numeric;
  id: string;
  position: 'below' | 'at' | 'above';
  value: Numeric | null;
  available: boolean;
  reason?: string;
  evidence: Evidence[];
}

interface Unsupported extends Partial<Omit<BoundaryPoint, 'operator' | 'available' | 'evidence'>> {
  operation: string;
  operator?: BoundaryPoint['operator'] | 'pattern' | 'type';
  reason: string;
}

export interface BoundaryReport {
  status: 'not-evaluated' | 'partial' | 'evaluated';
  reason?: 'limit' | 'unsupported' | 'no-available-points' | 'no-boundaries' | 'no-scenarios' | 'invalid-scenarios';
  total: number;
  covered: number;
  percent: number | null;
  points: BoundaryPoint[];
  missing: string[];
  unsupported: Unsupported[];
  diagnostics: Diagnostic[];
  growth: BoundaryGrowth;
}

type ComparisonShape = Shape | (Pick<Shape, 'base' | 'field' | 'measure'> & { alternatives: Shape[] });

interface Entry {
  rule: Rule;
  condition: unknown;
  position: number;
  paths: string[];
  comparisons: Comparison[];
  count?: { path: string; projection: ReturnType<typeof countCondition> };
}

interface ReachabilityTarget {
  comparison: Comparison;
  point: BoundaryPoint;
  value: Numeric | undefined;
  limited?: ObservationLimit;
}

type Candidate = { value: Numeric | undefined; reason: string | undefined };
const positions = ['below', 'at', 'above'] as const;

type Probe = (Comparison & { entry: Entry }) | (Omit<Threshold, 'schema'> & {
  original: Threshold;
  observed: ReadonlyMap<string, Evidence[]>;
  domain?: PreparedField['domain'];
});

const measures = {
  minValue: 'value', minValueExclusive: 'value', maxValue: 'value', maxValueExclusive: 'value',
  minItems: 'items', maxItems: 'items', minLength: 'length', maxLength: 'length',
} as const satisfies Record<Bound, Measure>;
const operators = Object.keys(measures) as Bound[];
const numberType = /^(?:u?int\d+|integer|safeint|float\d*|decimal\d*|numeric)$/;
const numberId = (n: Numeric) => typeof n === 'number' ? n : n.$integer ?? String(n);

function thresholdOf(schema: Constraints, key: Bound) {
  const bounds: Partial<Record<Bound, string>> | undefined = schema.exactBounds;
  const exact = bounds?.[key];
  return exact === undefined ? schema[key] : parseInteger(exact);
}

// Вне безопасного диапазона numeric также принимает точные целые. У
// float и decimal остаётся только шкала JSON-чисел, в том числе в union.
function integerNeighbors(shape: ComparisonShape, value: Numeric) {
  if (shape.measure !== 'value' || integral.test(shape.base ?? '')) return true;
  if (shape.base !== 'numeric') return false;
  if ('alternatives' in shape && !shape.alternatives.some(s => s.base === 'numeric' || integral.test(s.base ?? ''))) {
    return false;
  }
  return compareNumbers(value, Number.MAX_SAFE_INTEGER) !== -1 ||
    compareNumbers(value, Number.MIN_SAFE_INTEGER) !== 1;
}

// Для дробных порогов целого аргумента сам порог недоступен.
function neighbor(value: Numeric, direction: number, discrete: boolean): Numeric | undefined {
  if (!direction) return value;
  if (discrete) {
    if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) >= Number.MAX_SAFE_INTEGER) {
      return adjacentInteger(value, direction);
    }
    return direction < 0 ? Math.ceil(value) - 1 : Math.floor(value) + 1;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return floatNeighbor(value, direction);
}

function floatNeighbor(value: number, direction: number) {
  if (value === 0) return direction * Number.MIN_VALUE;
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  view.setBigUint64(0, view.getBigUint64(0) + BigInt(Math.sign(value) * direction));
  return view.getFloat64(0);
}

function shape(types: Map<string, SpecType>, field: Field): Shape {
  const chain: Shape['chain'] = [field], visited = new Set<SpecType>();
  for (let t = types.get(field.type); t && !visited.has(t); t = t.base ? types.get(t.base) : undefined) {
    visited.add(t);
    chain.push(t);
  }
  const literal = /^(?:"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)$/i;
  const finite: Shape['finite'] = literal.test(field.type) ? [JSON.parse(field.type)] :
    chain[1]?.kind === 'Enum' ? chain[1].values : undefined;
  if (finite?.length && finite.every(v => typeof v === 'string')) return { field, chain, finite, measure: 'length' };
  if (finite?.length && finite.every(v => typeof v === 'number')) {
    return { field, chain, finite, measure: 'value', base: finite.every(Number.isInteger) ? 'integer' : 'numeric' };
  }
  const base = [field.type, ...chain.slice(1).map(t => t.id), chain.at(-1)?.base].find(id => id && numberType.test(id));
  const measure = base ? 'value' : arrayType(field.type) || chain.some(t => t.kind === 'Array' || t.kind === 'Tuple') ? 'items'
    : field.type === 'string' || chain.some(t => t.id === 'string' || t.base === 'string') ? 'length' : undefined;
  return { field, chain, base, measure };
}

// Для перечисления проверяем каждый элемент один раз. Неопределённый
// @pattern не даёт ни свидетеля, ни доказательства пустоты множества.
function finiteStatus(info: Shape, index: TypeIndex, size?: number) {
  if (!info.sizes) {
    const allowed = new Set<number>(), uncertain = new Map<number, 'type-limit' | 'pattern-limit'>();
    for (const value of info.finite ?? []) {
      const match = index.normalize(value, info.field.type, info.field);
      if (match.error && !match.reason) continue;
      let measure: number;
      if (typeof value === 'string') {
        measure = 0;
        for (const _ of value) measure++;
      } else measure = value;
      if (match.reason) uncertain.set(measure, match.reason);
      else allowed.add(measure);
    }
    info.sizes = { allowed, uncertain };
  }
  const { allowed, uncertain } = info.sizes;
  if (size === undefined ? allowed.size : allowed.has(size)) return;
  return (size === undefined ? uncertain.values().next().value : uncertain.get(size)) ?? 'outside-type';
}

function unavailable(shape: ComparisonShape, n: Numeric | undefined, index: TypeIndex): string | undefined {
  if ('alternatives' in shape) {
    let reason = 'outside-type';
    for (const option of shape.alternatives) {
      const error = unavailable(option, n, index);
      if (!error) return;
      if (error !== 'outside-type') reason = error;
    }
    return reason;
  }
  const { field, chain, measure, finite } = shape;
  const range = shape.base && integerRange(shape.base, true);
  if (range && (compareNumbers(n, range[0]) === -1 || compareNumbers(n, range[1]) === 1)) return 'outside-type';
  if (!isNumeric(n) || (Number.isInteger(n) && !Number.isSafeInteger(n))) return 'numeric-limit';
  if (measure === 'value') {
    const match = index.normalize(n, field.type, field);
    if (match.error) return match.reason ?? 'outside-type';
    for (const rule of shape.invariants ?? []) {
      const metadata = { self: { type: rule.subject!.type } };
      if (evaluateCondition(rule.args[0], { self: n, metadata, assignable: index.assignable }) === false) {
        return 'invariant';
      }
    }
    return;
  }
  if (typeof n === 'number' ? !Number.isInteger(n) || n < 0 : !n.$integer || n.n < 0n) return 'outside-type';
  if (chain[1]?.kind === 'Tuple' && n !== chain[1].elements.length) return 'outside-type';
  if (finite) return typeof n === 'number' ? finiteStatus(shape, index, n) : 'outside-type';
  const [min, max]: [Bound, Bound] = measure === 'items' ? ['minItems', 'maxItems'] : ['minLength', 'maxLength'];
  if (chain.some(t => t[min] !== undefined && compareNumbers(n, t[min]) === -1 ||
      t[max] !== undefined && compareNumbers(n, t[max]) === 1)) return 'outside-type';
  if (typeof n !== 'number' || n > 0xffffffff) return 'size-limit';
}

/** Достаточный признак, что объявленный порог даёт точку в известном домене. */
export function hasAvailableBoundary(index: TypeIndex, field: Field, comparison?: {value: number; measure: Measure}): boolean {
  const info = shape(index.types, field);
  const {measure, chain} = info;
  if (!measure || measure === 'length' && chain.some(schema => schema.pattern !== undefined)) return false;
  function available(value: Numeric) {
    if (Number.isInteger(value) && !Number.isSafeInteger(value)) return false;
    const discrete = integerNeighbors(info, value);
    return [-1, 0, 1].some(direction => !unavailable(info, neighbor(value, direction, discrete), index));
  }
  if (comparison) return comparison.measure === measure && available(comparison.value);
  return chain.some(schema => operators.some(key => {
    const value = thresholdOf(schema, key);
    return measures[key] === measure && value !== undefined && available(value);
  }));
}

// Для каждой точки нужны только предпосылки, которым достаточно значения
// одного пути. Номер правила сохраняет порядок отказов и короткого замыкания.
function conditions(rules: Rule[], analyze: (rule: Rule, condition: unknown) => Analysis | undefined) {
  const entries: Entry[] = [], required = new Map<string, Entry[]>(), constants: Entry[] = [];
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
      const group = required.get(paths[0]);
      if (group) group.push(entry);
      else required.set(paths[0], [entry]);
    }
  }

  function syntheticProbe(entry: Entry, reference: NonNullable<Comparison['reference']>, value: Numeric | undefined) {
    const { path, measure } = reference;
    const { rule, position } = entry;
    let synthetic: Record<string, unknown> | undefined;
    function context() {
      if (synthetic) return synthetic;
      const parts = path.split('.');
      const leaf = parts.pop()!;
      return synthetic = parts.reduceRight<Record<string, unknown>>((child, key) => ({ [key]: child }), { [leaf]: value });
    }
    function evaluate(other: Entry, observed?: EvaluationObserver, trace?: ConditionEvaluation) {
      if (measure === 'items' && other.paths.length) {
        if (other.count?.path !== path) other.count = { path, projection: countCondition(other.condition, path) };
        const { projection } = other.count;
        if (!projection) return null;
        return evaluateCondition(projection.expr, context(), observed, trace);
      }
      return evaluateCondition(other.condition, context(), observed, trace);
    }
    const first = rule.kind === 'requires' || rule.kind === 'invariant';
    let rejected = Infinity, limited: ObservationLimit | undefined;
    for (const group of [constants, required.get(path) ?? []]) for (const other of group) {
      if (other.position >= rejected || first && other.position >= position) break;
      const trace: ConditionEvaluation | undefined = conditionDag(other.condition) && {};
      if (evaluate(other, undefined, trace) === false) rejected = other.position;
      if (trace?.limits?.includes('evaluation-observations')) limited = 'evaluation-observations';
    }
    return { rejected, limited, evaluate };
  }

  function unreachable(entry: Entry, comparison: Comparison, value: Numeric | undefined):
      { reason?: 'precondition' | 'short-circuit'; limited?: ObservationLimit } | undefined {
    const { reference, expr } = comparison;
    if (!reference) return;
    const { rejected, limited, evaluate } = syntheticProbe(entry, reference, value);
    if (rejected < entry.position) return { reason: 'precondition' };
    if (entry.condition !== expr && entry.paths.every(p => p === reference.path)) {
      const observed = new Set<object>();
      const outcome = evaluate(entry, observed);
      const target = reference.measure === 'items' ? entry.count?.projection?.copies.get(expr) : expr;
      if (outcome !== null && target && !observed.has(target)) return { reason: 'short-circuit' };
    }
    return rejected < Infinity ? { reason: 'precondition' } : { limited };
  }

  function groupReachability(entry: Entry, targets: ReachabilityTarget[]) {
    const groups = new Map<string, {
      reference: NonNullable<Comparison['reference']>;
      value: Numeric | undefined;
      targets: ReachabilityTarget[];
    }>();
    for (const target of targets) {
      const { comparison: { reference }, value } = target;
      if (!reference) continue;
      const valueKey = typeof value === 'object' ? numberKey(value) : Object.is(value, -0) ? '-0' : value;
      const key = JSON.stringify([reference.path, reference.measure, valueKey]);
      const group = groups.get(key);
      if (group) group.targets.push(target);
      else groups.set(key, { reference, value, targets: [target] });
    }
    for (const { reference, value, targets } of groups.values()) {
      const before = syntheticProbe(entry, reference, value);
      const unseen = new Set<string>();
      let outcome: boolean | null = null;
      const trace: ConditionEvaluation = {};
      if (before.rejected >= entry.position && entry.paths.every(p => p === reference.path)) {
        for (const { comparison } of targets) {
          if (entry.condition !== comparison.expr) unseen.add(comparison.expressionPath);
        }
        if (unseen.size) {
          // Запоминаем только позиции, нужные для этой пробы. Отмеченные
          // сравнения удаляем, а сами точки остаются в порядке отчёта.
          const observer = observeOccurrences({ add() {} }, p => unseen.delete(p));
          outcome = before.evaluate(entry, observer, trace);
        }
      }
      const limited = before.limited ?? trace.limits?.find(reason => reason === 'evaluation-observations' || reason === 'evaluation-journal');
      for (const target of targets) {
        const reason = before.rejected >= entry.position && outcome !== null && unseen.has(target.comparison.expressionPath)
          ? 'short-circuit' : before.rejected < Infinity ? 'precondition' : undefined;
        if (reason) {
          target.point.reason = reason;
          target.point.available = false;
        } else if (limited) target.limited = limited;
      }
    }
  }

  return { entries, unreachable, groupReachability };
}

const noObservations: ReadonlyMap<string, Evidence[]> = new Map();

function observations(calls: Call[], measure: Measure | undefined, select?: SelectValues) {
  if (!select || !calls.length) return noObservations;
  const values = new Map<string, Evidence[]>();
  for (const { scenario, call } of calls) {
    const seen = new Set<string>();
    for (const raw of select(call)) {
      const actual = measure === 'value' ? raw
        : measure === 'items' && Array.isArray(raw) ? raw.length
        : measure === 'length' && typeof raw === 'string' ? [...raw].length : undefined;
      if (!isNumeric(actual)) continue;
      const key = numberKey(actual);
      if (key === undefined || seen.has(key)) continue;
      seen.add(key);
      const evidence = { scenario, alias: call.alias, source: call.source };
      const group = values.get(key);
      if (group) group.push(evidence);
      else values.set(key, [evidence]);
    }
  }
  return values;
}

const keys = [...operators, 'pattern'] as const;
const constrained = (t: Constraints) => t.exactBounds !== undefined || keys.some(k => t[k] !== undefined);

function emptyIntegers(chain: Shape['chain'], base: string) {
  const [min, max] = integerRange(base, true) ?? [];
  let low = min === undefined ? undefined : BigInt(numberId(min));
  let high = max === undefined ? undefined : BigInt(numberId(max));
  for (const schema of chain) {
    for (const name of ['minValue', 'minValueExclusive', 'maxValue', 'maxValueExclusive'] as const) {
      const value = thresholdOf(schema, name);
      if (value === undefined || Number.isInteger(value) && !Number.isSafeInteger(value)) continue;
      const lower = name.startsWith('min'), strict = name.endsWith('Exclusive');
      const round = lower === strict ? Math.floor : Math.ceil;
      let n = BigInt(typeof value === 'number' ? round(value) : value.$integer!);
      if (strict) n += lower ? 1n : -1n;
      if (lower && (low === undefined || n > low)) low = n;
      if (!lower && (high === undefined || n < high)) high = n;
    }
  }
  return low !== undefined && high !== undefined && low > high;
}

function emptyRange({ measure, chain, base }: Shape) {
  if (base && integral.test(base)) return emptyIntegers(chain, base);
  const [min, max]: [Bound, Bound] = measure === 'length' ? ['minLength', 'maxLength'] :
    measure === 'items' ? ['minItems', 'maxItems'] : ['minValue', 'maxValue'];
  let low = measure === 'value' ? -Infinity : 0, high = Infinity;
  for (const t of chain) {
    if (t[min] !== undefined) low = Math.max(low, t[min]);
    if (t[max] !== undefined) high = Math.min(high, t[max]);
    if (t.minValueExclusive !== undefined) low = Math.max(low, floatNeighbor(t.minValueExclusive, 1));
    if (t.maxValueExclusive !== undefined) high = Math.min(high, floatNeighbor(t.maxValueExclusive, -1));
  }
  return low > high;
}

function comparisonShape(comparison: Comparison, index: TypeIndex, rules: Map<string, Rule[]>): ComparisonShape | undefined {
  const { alternatives, reference, measure } = comparison;
  if (!alternatives.length) return;
  if (reference?.measure === 'value' && /^(?:old|new)\.data\./.test(reference.path)) for (const info of alternatives) {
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
  const base = alternatives.every(x => integral.test(x.base ?? '')) ? 'integer' : 'numeric';
  return { alternatives, measure, base, field: { type: names.size === 1 ? [...names][0] : measure === 'items' ? 'array' : base } };
}

export function analyzeBoundaries(ir: Spec, scenarios: readonly Scenario[] = [], options: {
  strong?: boolean;
  supportOperations?: readonly Operation[];
  replaySpec?: Spec;
} = {}): BoundaryReport {
  progressGroup('подготовка границ')?.(0);
  const {strong = false, supportOperations = [], replaySpec} = options;
  const pointRecords = new BoundaryRecords<BoundaryPoint>(true), unsupportedRecords = new BoundaryRecords<Unsupported>();
  const diagnostics: Diagnostic[] = [];
  let total = 0, covered = 0;
  function recordPoint(point: BoundaryPoint) {
    pointRecords.push(point);
    if (!point.available) return;
    total++;
    if (point.evidence.length) covered++;
  }
  const accepted = scenarios.filter(s => s.status === 'passed' || s.status === 'negative');
  const byOperation = new Map<string, Call[]>(), rules = new Map<string, Rule[]>();
  // Вызываемая операция нужна для типа пути steps/history. Граничные
  // точки по её собственным условиям остаются за пределами анализа.
  const operations = new Map<string, Operation>();
  for (const op of supportOperations) operations.set(op.id, op);
  for (const op of ir.operations) operations.set(op.id, op);
  const simulator = accepted.length ? createSimulator(replaySpec ?? ir) : undefined;
  const index = (replaySpec ? undefined : simulator?.index) ?? typeIndex(ir), { types } = index;
  const scenariosProgress = progressGroup('повтор сценариев для границ', 'сценариев', accepted.length);
  let scenariosProcessed = 0;
  for (const scenario of accepted) {
    scenariosProgress?.(scenariosProcessed++);
    for (const call of simulator!.calls(scenario, diagnostics)) {
      const row = { scenario: scenario.id, call };
      const group = byOperation.get(call.operation);
      if (group) group.push(row);
      else byOperation.set(call.operation, [row]);
    }
  }
  // Прямой вызов API может миновать analyzeSpec. Ошибка формы или
  // оператора оставляет непроверенными целые поддеревья, включая циклы.
  // Также проверяем инварианты полей, используемые при анализе снимков.
  function checked<T extends Pick<Analysis, 'diagnostics'>>(rule: Rule, result: T): T | undefined {
    const { diagnostics: issues } = result;
    if (!issues.length) return result;
    const row = { operation: rule.owner, rule: rule.id, source: rule.source };
    unsupportedRecords.push({ ...row, reason: issues[0].code });
    for (const issue of issues) diagnostics.push({ ...row, ...issue });
  }
  const rulesProgress = progressGroup('индексация правил для границ', 'правил', ir.rules.length);
  let rulesProcessed = 0;
  for (const rule of ir.rules) {
    rulesProgress?.(rulesProcessed++, operations.has(rule.owner) ? rule.owner : undefined, rule.subject?.name, rule.id);
    if (!operations.has(rule.owner)) {
      const condition = predicate(rule);
      if (condition !== undefined && !checked(rule, inspect(condition, undefined, true))) continue;
    }
    const group = rules.get(rule.owner);
    if (group) group.push(rule);
    else rules.set(rule.owner, [rule]);
  }
  function narrow(field: Field, type: string): Field {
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
  const domains = new Map<string, ReturnType<typeof stringDomain>>();
  function prepare(field: Field): PreparedField | undefined {
    const info = shape(types, field);
    if (!info.chain.some(constrained)) return;
    const thresholds: Threshold[] = [], seen = new Set<string>();
    for (const schema of info.chain) {
      for (const operator of operators) {
        const threshold = thresholdOf(schema, operator);
        if (!isNumeric(threshold)) continue;
        const key = operator + numberId(threshold);
        if (seen.has(key)) continue;
        seen.add(key);
        thresholds.push({ schema, operator, threshold, measure: measures[operator] });
      }
    }
    let domain;
    if (!info.finite && info.measure === 'length' && info.chain.some(t => t.pattern !== undefined)) {
      const key = JSON.stringify(info.chain.map(t => [t.minLength, t.maxLength, t.pattern]));
      domain = domains.get(key);
      if (!domain) {
        domain = stringDomain(info.chain);
        domains.set(key, domain);
      }
      // Совместимый формат без порогов не порождает точек. Противоречия и
      // неопределённые форматы проверяем по каждому пути с его наблюдениями.
      if (!thresholds.length && domain.probe().status === 'witness') return;
    }
    const emptyArray = info.measure === 'items' && info.chain.some(t => t.maxItems === 0);
    return { ...info, thresholds, domain, emptyArray };
  }
  // Пустой сам по себе скаляр остаётся ошибкой и внутри объединения.
  // Ограничения общего поля противоречат типу лишь при исключении всех
  // вариантов. Для вложенных объединений проверяем листья по одному разу.
  const emptyUnions = new WeakMap<Field, boolean>();
  function impossible(info: PreparedField | undefined) {
    return !!info && (emptyRange(info) || info.domain?.probe().status === 'impossible' ||
      !!info.finite && finiteStatus(info, index) === 'outside-type');
  }
  function conflict(info: PreparedField) {
    if (!impossible(info)) return;
    const { union, field } = info;
    if (!union) return info.chain.find(constrained);
    const declaration = info.chain.find((t, i) => i > 0 && constrained(t));
    if (declaration && impossible(prepare({ type: field.type }))) return declaration;
    if (!emptyUnions.has(union)) {
      const variants = index.variants(union.type);
      emptyUnions.set(union, variants.every(type => impossible(prepare(narrow(union, type)))));
    }
    if (emptyUnions.get(union)) return field;
  }
  const structuralSource = (node: string): SourceLocation | undefined => ir.structural?.hasNode(node)
    ? ir.structural.getNodeAttribute(node, 'source') : undefined;
  progressGroup('планирование вложенных полей')?.(0);
  const fields = boundaryFields(types, ir.operations, { constrained, prepare, narrow, source: structuralSource, index, strong });
  const candidates = new WeakMap<Threshold, Candidate[]>();
  const fieldChecks = new WeakMap<PreparedField, ReturnType<typeof checkField>>();
  function checkField(info: PreparedField) {
    return {
      domain: info.domain?.probe(),
      finite: info.finite ? finiteStatus(info, index) : undefined,
      empty: conflict(info),
    };
  }
  function nearby(shape: ComparisonShape, threshold: Numeric, measure: Measure): Candidate[] {
    const discrete = integerNeighbors(shape, threshold);
    return positions.map((_, i) => {
      const value = neighbor(threshold, i - 1, discrete);
      const unrepresentable = typeof value === 'object' && value.$rational && measure === 'value' &&
        !integral.test(shape.base ?? '');
      return { value, reason: unrepresentable ? 'numeric-limit' : unavailable(shape, value, index) };
    });
  }
  function nearField(shape: ComparisonShape, comparison: Threshold) {
    let result = candidates.get(comparison);
    if (!result) {
      result = nearby(shape, comparison.threshold, comparison.measure);
      candidates.set(comparison, result);
    }
    return result;
  }
  const operationsProgress = progressGroup('проверка границ', 'операций', ir.operations.length);
  let operationsProcessed = 0;
  for (const op of ir.operations) {
    let items = 0;
    operationsProgress?.(operationsProcessed, op.id, undefined, undefined, items);
    const local = rules.get(op.id) ?? [], calls = byOperation.get(op.id) ?? [];
    const analyze = local.length ? boundaryExpressions(op, rules, operations, index, field => shape(types, field)) : undefined;
    const { entries, unreachable, groupReachability } = conditions(local, (rule, condition) => {
      operationsProgress?.(operationsProcessed, op.id, undefined, rule.id, items);
      return analyze && checked(rule, analyze(condition));
    });
    function add(path: string, shape: ComparisonShape | undefined, condition: { id: string; source?: SourceLocation },
        comparison: Probe, deferred?: { points: BoundaryPoint[]; targets: ReachabilityTarget[] }) {
      const { operator, threshold, measure } = comparison;
      const expression = 'expr' in comparison ? comparison : undefined;
      const pointer = expression?.pointer ?? '';
      const rule = condition.id;
      const common = { operation: op.id, path, type: shape?.field.type, measure,
        rule, source: condition.source, operator, threshold };
      if (threshold === undefined || Number.isInteger(threshold) && !Number.isSafeInteger(threshold)) {
        unsupportedRecords.push({ ...common, reason: 'numeric-limit' });
        return;
      }
      if (!shape || !measure || shape.measure !== measure || expression?.shifted) {
        unsupportedRecords.push({ ...common, reason: expression?.shifted ? 'temporal-context' : 'unsupported-domain' });
        return;
      }
      const domain = 'domain' in comparison ? comparison.domain : undefined;
      const observed = 'observed' in comparison ? comparison.observed : observations(calls, 'value',
        call => comparedAt(call.comparisons, rule, comparison.expr,
          conditionDag(comparison.entry.condition) ? comparison.expressionPath : undefined)?.[comparison.side] ?? []);
      const bounds = 'original' in comparison ? nearField(shape, comparison.original) : nearby(shape, threshold, measure);
      for (const [i, position] of positions.entries()) {
        const { value, reason: unavailable } = bounds[i];
        let reason = unavailable;
        const id = rule + pointer + ':' + position;
        if (reason === 'numeric-limit' || reason === 'pattern-limit' || reason === 'type-limit' || reason === 'size-limit') {
          unsupportedRecords.push({ ...common, id, position, value, reason });
        }
        const key = reason || !observed.size ? undefined : numberKey(value);
        const evidence = key === undefined ? [] : observed.get(key) ?? [];
        const probe = expression && !reason && !evidence.length && expression;
        if (probe && !deferred) {
          const outcome = unreachable(probe.entry, probe, value);
          reason = outcome?.reason;
          if (outcome?.limited) unsupportedRecords.push({ ...common, id, position, value, reason: outcome.limited });
        }
        // Фактическое типизированное значение уже доказывает допустимость длины.
        if (domain && !reason && !evidence.length && typeof value === 'number') {
          const result = domain.probe(value);
          if (result.status === 'impossible') reason = 'outside-pattern';
          if (result.status === 'unknown') {
            reason = result.reason;
            unsupportedRecords.push({ ...common, id, position, value, reason });
          }
        }
        const point = { ...common, threshold, id, position, value: isNumeric(value) ? value : null,
          available: !reason, ...(reason && { reason }), evidence };
        if (expression?.sources) boundaryInputs.set(point, expression.sources);
        if (deferred) {
          deferred.points.push(point);
          if (probe) deferred.targets.push({ comparison: probe, point, value });
        } else recordPoint(point);
      }
    }
    fields.visit(op, (info, path, node, select) => {
      operationsProgress?.(operationsProcessed, op.id, path, undefined, items++);
      const { field, domain, thresholds } = info;
      const observed = observations(calls, info.measure, select);
      const source = (schema?: Field | SpecType) => schema?.source ?? structuralSource(node) ?? op.source;
      let checks: ReturnType<typeof checkField> | undefined;
      if (!observed.size) {
        checks = fieldChecks.get(info);
        if (!checks) fieldChecks.set(info, checks = checkField(info));
      }
      if (checks?.empty) {
        diagnostics.push({ severity: 'error', code: 'BOUNDARY_EMPTY_DOMAIN', source: source(checks.empty),
          message: 'Ограничения исключают все значения ' + op.id + ' ' + path + ' (' + field.type + ')' });
      }
      const before = unsupportedRecords.length;
      for (const original of thresholds) {
        const { schema, operator, threshold, measure } = original;
        add(path, info, { id: op.id + ':' + path + '@' + operator + '=' + numberId(threshold), source: source(schema) },
          { original, threshold, operator, measure, observed, domain });
      }
      const reason = checks?.domain?.reason ?? checks?.finite;
      if (reason && reason !== 'outside-type' && unsupportedRecords.length === before) {
        unsupportedRecords.push({ operation: op.id, path, type: field.type, source: source(info.chain.find(constrained)),
          measure: info.measure, operator: checks?.finite === 'type-limit' ? 'type' : 'pattern', reason });
      }
    }, calls.length > 0, operationsProgress && (path => operationsProgress(operationsProcessed, op.id, path, undefined, items)));
    for (const entry of entries) {
      const deferred = conditionDag(entry.condition) ? { points: [] as BoundaryPoint[], targets: [] as ReachabilityTarget[] }
        : undefined;
      for (const comparison of entry.comparisons) {
        operationsProgress?.(operationsProcessed, op.id, comparison.path, entry.rule.id, items++);
        add(comparison.path, comparisonShape(comparison, index, rules), entry.rule, { ...comparison, entry }, deferred);
      }
      if (deferred) {
        groupReachability(entry, deferred.targets);
        for (const point of deferred.points) recordPoint(point);
        for (const { point, limited } of deferred.targets) {
          if (!limited) continue;
          const { evidence, available, ...details } = point;
          unsupportedRecords.push({ ...details, reason: limited });
        }
      }
    }
    operationsProcessed++;
  }
  progressGroup('сведение границ', 'операций', ir.operations.length)?.(operationsProcessed);
  const points = pointRecords.finish(), unsupported = unsupportedRecords.finish();
  const missing = missingBoundaries(points, total - covered);
  const percent = accepted.length && total ? 100 * covered / total : null;
  const limit = fields.limit();
  const reason = limit ? 'limit' : !total ? (unsupported.length ? 'unsupported'
    : points.length ? 'no-available-points' : 'no-boundaries') : !accepted.length ? 'no-scenarios'
    : accepted.length !== scenarios.length ? 'invalid-scenarios' : unsupported.length ? 'unsupported' : undefined;
  if (limit) diagnostics.push({ severity: 'warning', code: 'BOUNDARIES_LIMIT', source: limit.source,
    message: 'Исчерпан лимит обхода вложенных полей для граничных значений — ' + limit.message });
  return { status: percent === null ? 'not-evaluated' : reason ? 'partial' : 'evaluated',
    ...(reason && { reason }), total, covered, percent, points, missing, unsupported, diagnostics, growth: fields.growth() };
}
