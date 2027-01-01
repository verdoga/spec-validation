import { types } from 'node:util';
import {
  compareNumbers, decimalForTruncation, isNumeric, numberSize, safeInteger, type DecimalTruncation, type Numeric,
} from './exact.mjs';
import { fixtureType, isOpaque, type FixtureValue } from './fixture-values.mjs';
import { nestedOrigin } from './trace-origin.mjs';
import { inherits } from './ancestry.mjs';
import { conditionDag } from './condition-dag.mjs';
import { currentLimits } from './compute-limits.mjs';
import { inspect } from './expression-check.mjs';
import { maxCollectionCells } from './collections.mjs';
import { exactOperatorCaps } from './exact.mjs';
import { stringOperatorCaps } from './string-ops.mjs';
import {
  atOccurrence, attach, dataAccess, evaluationMemo, maxJournalEntries, observationRecording, occurrenceObserver, plainArray, readDuringEvaluation,
  recordComparison, replay, scalar, watchEvaluationAccess,
  type EvaluationMemo, type Occurrence,
} from './expression-run-dag.mjs';
import {
  allowed, historyOps, operation, operands, orderOps, stateOps, temporalOps, type BoundBody, type ProjectedElement,
} from './expression-operators.mjs';
import {
  history, order, orderCache, state, temporal, type EvaluationContext, type TemporalMeter,
} from './expression-time.mjs';
import {
  and, bool, budget, missing, negate, or, own, primitive, read, unavailable, unknown, valueBudgetCaps, valueType,
  type Truth, type ValueBudgetLimit,
} from './expression-values.mjs';
import type { ConditionLimit } from './model.mjs';
import type { OperatorLimit } from './value-operators.mjs';

export interface EvaluationObserver {
  add(expr: object, left: Numeric, right: Numeric): void;
}

interface Meter extends TemporalMeter {
  observed?: EvaluationObserver;
  hitLimit?: (limit: EvaluationLimit) => void;
  limits?: EvaluationLimit[];
  memo?: EvaluationMemo;
  sequenceInput?: (value: unknown) => void;
  textWork?: true;
}

export type ObservationLimit = 'evaluation-observations' | 'evaluation-journal';
type EvaluationLimit = ValueBudgetLimit | OperatorLimit | 'text-work' | 'evaluation-depth' | 'evaluation-calls' | ObservationLimit;
export const conditionEvaluationCaps = { depth: 256, calls: 64, textInputItems: 512,
  textWork: 2_500_000, textObservations: 262_144, journalEntries: maxJournalEntries } as const;
export interface ConditionEvaluation {
  path?: string;
  limits?: EvaluationLimit[];
  conditionLimit?: ConditionLimit;
  observationLimit?: number;
  work?: number;
}

export function evaluationThreshold(reason: EvaluationLimit, evaluated: ConditionEvaluation) {
  if (reason === 'evaluation-observations') return evaluated.observationLimit;
  return {
    work: valueBudgetCaps.work, 'text-work': conditionEvaluationCaps.textWork,
    'value-depth': valueBudgetCaps.depth, 'value-string-length': valueBudgetCaps.string,
    'value-expanded-size': valueBudgetCaps.expandedSize, 'value-key-units': valueBudgetCaps.keyUnits,
    'evaluation-depth': conditionEvaluationCaps.depth, 'evaluation-calls': conditionEvaluationCaps.calls,
    'evaluation-journal': conditionEvaluationCaps.journalEntries,
    'string-units': stringOperatorCaps.units, 'string-items': stringOperatorCaps.items,
    'range-items': maxCollectionCells, 'cartesian-cells': maxCollectionCells,
    'exact-digits': exactOperatorCaps.digits, 'exact-scale': exactOperatorCaps.scale,
  }[reason];
}

interface Definition {
  name: string;
  params: string[];
  body: unknown;
}

type Source = { path: string; metadata: EvaluationContext['metadata'] } | { items: (Source | undefined)[] };
export interface SourceSlot {
  source?: Source;
}
interface Binding extends SourceSlot { value: unknown }
type Variables = Map<string, Binding>;
interface Environment {
  vars: Variables;
  functions: Map<string, Environment & Pick<Definition, 'params' | 'body'> & { path?: string }>;
}
interface Scope extends Environment {
  calls: number;
}

// После inspect узел содержит один ключ. Для специальных форм обращаемся
// только по этому ключу. Остальные операнды разбираются по таблице операторов.
interface ValidatedOperands extends Record<string, unknown> {
  path: string;
  if: [unknown, unknown, unknown];
  let: [string, unknown, unknown];
  define: [Definition, unknown];
  call: [string, ...unknown[]];
  and: unknown[];
  or: unknown[];
}

// У построенного массива есть источники элементов. Адрес исходного
// контейнера остаётся ссылкой на таблицу метаданных его записи.
function elementSource(source: Source | undefined, index: number): Source | undefined {
  if (!source) return;
  if ('items' in source) return Object.hasOwn(source.items, index) ? source.items[index] : undefined;
  return { path: source.path + '.' + index, metadata: source.metadata };
}

function projectSource(source: Source | undefined, path: string): Source | undefined {
  while (source) {
    if ('path' in source) return { path: source.path + '.' + path, metadata: source.metadata };
    const dot = path.indexOf('.');
    const key = dot === -1 ? path : path.slice(0, dot);
    const index = Number(key);
    if (!Number.isSafeInteger(index) || index < 0 || String(index) !== key) return;
    source = elementSource(source, index);
    if (dot === -1) return source;
    path = path.slice(dot + 1);
  }
}

function lookup(ctx: EvaluationContext, path: string, vars: Variables, meter: Meter, output?: SourceSlot) {
  const { memo, sequenceInput } = meter;
  const get = (value: unknown, name: string, root = true) => memo
    ? readDuringEvaluation(memo, value, name, root) : read(value, name, root);
  const dot = path.indexOf('.');
  const root = dot === -1 ? path : path.slice(0, dot);
  const binding = vars.get(root);
  if (!binding) {
    const value = get(ctx, path);
    sequenceInput?.(value);
    if (output) {
      if (memo) watchEvaluationAccess(memo, ctx, 'metadata');
      output.source = { path, metadata: ctx.metadata };
    }
    return value;
  }
  const value = dot === -1 ? binding.value : get(binding.value, path.slice(dot + 1), false);
  if (output) {
    output.source = dot === -1 ? binding.source : projectSource(binding.source, path.slice(dot + 1));
  }
  return value;
}

function externalMetadata(source: Source | undefined, nested = false, memo?: EvaluationMemo): unknown {
  if (!source || !('path' in source) || !source.metadata) return;
  const { metadata, path } = source;
  if (memo) watchEvaluationAccess(memo, metadata, path);
  if (own(metadata, path)) return metadata[path];
  if (nested && path.includes('.')) {
    // Поиск может обратиться к изменяемым записям и картам предков.
    memo?.invalidate();
    return nestedOrigin(metadata, path);
  }
}

function bindable({ value, source }: Binding, memo?: EvaluationMemo) {
  if (value !== unknown) return true;
  // Явная запись метаданных остаётся доступна через привязку без значения.
  const external = externalMetadata(source, true, memo);
  if (!external || typeof external !== 'object') return false;
  for (const key of ['type', 'instance', 'id', 'version', 'origin']) {
    if (memo) watchEvaluationAccess(memo, external, key);
    if (!own(external, key)) continue;
    const observed = external[key];
    if (key === 'type' ? typeof observed === 'string' : observed !== null && !unavailable(observed)) return true;
  }
  return false;
}

function withoutMetadata(source: Source | undefined): boolean {
  return !!source && 'path' in source && source.metadata === undefined;
}

function meta(source: Source | undefined, value: unknown, key: string, inlineOrigin = false): unknown {
  if (key === 'type' && fixtureType(value)) return fixtureType(value);
  if (key === 'instance' && isOpaque(value)) return value;
  const external = externalMetadata(source, key === 'type' || key === 'origin');
  if (key === 'origin' && !inlineOrigin) return own(external, key) ? external[key] : unknown;
  for (const obj of [external, value]) {
    if (own(obj, key)) return obj[key];
    if (key === 'instance' && own(obj, 'id')) return obj.id;
  }
  return unknown;
}

function instance(op: 'is' | 'isAssignable', type: unknown, right: unknown, value: unknown, ctx: EvaluationContext): Truth {
  if (typeof right !== 'string') return unknown;
  if (['number', 'string', 'boolean', 'null', 'array', 'object'].includes(right)) {
    return unavailable(value) ? unknown : valueType(value) === right;
  }
  if (typeof type !== 'string') return unknown;
  if (type === right) return true;
  if (op === 'is') return false;
  return inherits(ctx.assignable, type, right) ?? unknown;
}

function compare(expr: object, op: string, left: unknown, right: unknown, meter: Meter, occurrence?: Occurrence): Truth {
  if (!scalar(left) || !scalar(right)) meter.memo?.invalidate();
  const numbers = isNumeric(left) && isNumeric(right);
  if (!numbers && (op === 'eq' || op === 'ne')) {
    const same = meter.equal(left, right);
    return op === 'eq' ? same : negate(same);
  }
  let cmp: number | undefined;
  if (numbers) {
    if (!meter.spend(Math.floor((numberSize(left) + numberSize(right)) / 16))) return unknown;
    cmp = compareNumbers(left, right);
    if (cmp === undefined) return unknown;
    if (occurrence) recordComparison(occurrence, expr, left, right);
    else if (meter.observed) {
      meter.memo?.invalidate();
      meter.observed.add(expr, left, right);
    }
  } else {
    if (typeof left !== 'string' || typeof right !== 'string') return unknown;
    if (!meter.fits(left) || !meter.fits(right) || !meter.spend(Math.floor((left.length + right.length) / 64))) return unknown;
    cmp = left === right ? 0 : left < right ? -1 : 1;
  }
  switch (op) {
    case 'eq': return cmp === 0;
    case 'ne': return cmp !== 0;
    case 'lt': return cmp < 0;
    case 'le': return cmp <= 0;
    case 'gt': return cmp > 0;
    case 'ge': return cmp >= 0;
    default: return unknown;
  }
}

// Вычисление трёхзначной логики не зависит от пути диагностики. Маркер
// сохраняет действие узла над входящим путём, даже если путь не запрошен.
const inheritedPath = '\0';

function applyPath(trace: ConditionEvaluation | undefined, path: string | undefined) {
  if (!trace || path === inheritedPath) return;
  trace.path = path?.endsWith(inheritedPath) ? path.slice(0, -1) + (trace.path ?? '') : path;
}

interface DecimalProduct extends DecimalTruncation {
  product: unknown;
  decimal: unknown;
  operand: number;
  factor: number;
}

function dataProperty(value: unknown, key: string): unknown {
  if (!value || typeof value !== 'object' || types.isProxy(value)) return;
  const property = Object.getOwnPropertyDescriptor(value, key);
  if (property && 'value' in property) return property.value;
}

function numericLiteral(value: unknown) {
  return safeInteger(typeof value === 'number' ? value : dataProperty(value, 'literal'));
}

function decimalProduct(args: unknown[]): DecimalProduct | undefined {
  if (numericLiteral(dataProperty(args, '1')) !== 0) return;
  const product = dataProperty(args, '0');
  const factors = dataProperty(product, 'mul');
  if (!Array.isArray(factors)) return;
  for (const operand of [0, 1]) {
    const decimal = dataProperty(factors, String(operand));
    const factor = numericLiteral(dataProperty(factors, String(1 - operand)));
    if (factor === undefined || dataProperty(decimal, 'decimal') === undefined) continue;
    const text = String(factor);
    if (/^10*$/.test(text)) return { product, decimal, operand, factor, shift: text.length - 1, used: false };
  }
}

function compute(expr: unknown, ctx: EvaluationContext, scope: Scope, meter: Meter, depth: number,
    trace?: ConditionEvaluation, occurrence?: Occurrence, truncation?: DecimalProduct, output?: SourceSlot): unknown {
  if (output) output.source = undefined;
  if (!meter.spend()) return unknown;
  if (depth > conditionEvaluationCaps.depth) { meter.hitLimit?.('evaluation-depth'); return unknown; }
  const { memo } = meter;
  if (!memo) return computeNode(expr, ctx, scope, meter, depth, trace, occurrence, truncation, output);
  if (trace && !dataAccess(trace, 'path')) {
    memo.invalidate();
    return computeNode(expr, ctx, scope, meter, depth, trace, occurrence, truncation, output);
  }
  const depths = memo.node(expr, ctx, scope);
  if (!depths) return computeNode(expr, ctx, scope, meter, depth, trace, occurrence, truncation, output);
  const reused = depths.get(depth);
  // Обычный разбор может вернуть unknown без причины для длинной строки
  // с неверной записью. При усечении сначала проверяем предел длины.
  if (reused && (!output || reused.provenance) && (!truncation || reused.value !== unknown)) {
    applyPath(trace, reused.tracePath);
    if (occurrence && reused.journal) occurrence.journal = reused.journal;
    if (output) output.source = reused.provenance?.source;
    return reused.value;
  }
  const { generation, limits } = memo;
  const branch: ConditionEvaluation = { path: inheritedPath };
  const value = computeNode(expr, ctx, scope, meter, depth, branch, occurrence, truncation, output);
  applyPath(trace, branch.path);
  // Укороченное значение пригодно только для выбранного родительского trunc.
  if (!truncation?.used && generation === memo.generation && limits === memo.limits && !meter.limited() && scalar(value)) {
    const provenance = output && { source: output.source };
    depths.set(depth, { value, provenance, tracePath: branch.path, journal: occurrence?.journal });
  }
  return value;
}

function computeNode(expr: unknown, ctx: EvaluationContext, scope: Scope, meter: Meter, depth: number,
    trace?: ConditionEvaluation, occurrence?: Occurrence, truncation?: DecimalProduct, output?: SourceSlot): unknown {
  const { vars, functions, calls } = scope;
  const { memo } = meter;
  const run = (x: unknown, suffix: string, context = ctx, binding = scope, branch?: ConditionEvaluation, absolute = false,
      decimal?: DecimalProduct, provenance?: SourceSlot) => {
    const limitCount = meter.limits?.length ?? 0;
    const child = occurrence && atOccurrence(absolute ? suffix : occurrence.path + suffix, occurrence.recording);
    const result = compute(x, context, binding, meter, depth + 1, branch, child, decimal, provenance);
    if (occurrence && child) attach(occurrence, child, suffix, absolute);
    // Разрешившийся терм отменяет только свои наблюдения. Потраченная работа остаётся списанной.
    if (meter.limits && result !== unknown && result !== undefined) meter.limits.length = limitCount;
    return result;
  };
  const bind = (expr: unknown, suffix: string): Binding => {
    const binding: Binding = { value: undefined };
    binding.value = run(expr, suffix, ctx, scope, undefined, false, undefined, binding);
    return binding;
  };
  const checked = (x: unknown) => x === missing || meter.fits(x) ? x : unknown;
  if (primitive(expr)) return checked(expr);
  if (Array.isArray(expr)) {
    const values: unknown[] = [];
    const sources: (Source | undefined)[] | undefined = output && [];
    const provenance: SourceSlot | undefined = sources && {};
    let i = 0;
    for (const x of expr) {
      const value = run(x, `[${i}]`, ctx, scope, undefined, false, undefined, provenance);
      if (unavailable(value)) return unknown;
      if (!scalar(value)) memo?.invalidate();
      if (sources && provenance?.source) sources[i] = provenance.source;
      values.push(value);
      i++;
    }
    const value = checked(values);
    if (output && sources?.length && value !== unknown) output.source = { items: sources };
    return value;
  }
  const node = expr as ValidatedOperands;
  const [op] = Object.keys(node);
  if (op === 'literal') return checked(node[op]);
  if (op === 'path') return lookup(ctx, node[op], vars, meter, output);
  if (op === 'if') {
    const a = node[op], condition = bool(run(a[0], '.if[0]', ctx, scope, trace));
    if (condition === unknown) {
      if (trace) trace.path = '.if[0]' + (trace.path ?? '');
      return unknown;
    }
    const branch = condition ? 1 : 2;
    if (trace) trace.path = undefined;
    const value = run(a[branch], `.if[${branch}]`, ctx, scope, trace, false, undefined, output);
    if (trace) trace.path = `.if[${branch}]` + (trace.path ?? '');
    return value;
  }
  if (op === 'let') {
    const a = node[op], binding = bind(a[1], '.let[1]');
    if (!bindable(binding, memo)) return unknown;
    const nested = new Map(vars).set(a[0], binding);
    return run(a[2], '.let[2]', ctx, { ...scope, vars: nested }, undefined, false, undefined, output);
  }
  if (op === 'define') {
    const a = node[op], { name, params, body } = a[0], nested = new Map(functions);
    nested.set(name, { params, body, vars, functions: nested,
      path: occurrence && occurrence.path + '.define[0].body' });
    return run(a[1], '.define[1]', ctx, { ...scope, functions: nested }, undefined, false, undefined, output);
  }
  if (op === 'call') {
    if (calls >= conditionEvaluationCaps.calls) { meter.hitLimit?.('evaluation-calls'); return unknown; }
    const a = node[op], fn = functions.get(a[0])!, nested = new Map(fn.vars);
    for (const [i, name] of fn.params.entries()) {
      const binding = bind(a[i + 1], `.call[${i + 1}]`);
      if (!bindable(binding, memo)) return unknown;
      nested.set(name, binding);
    }
    return run(fn.body, fn.path ?? '', ctx, { vars: nested, functions: fn.functions, calls: calls + 1 }, undefined, true,
      undefined, output);
  }
  if (op === 'and' || op === 'or') {
    const all = op === 'and';
    let value: Truth = all, ambiguous = false;
    let unknownPath: string | undefined;
    const args = node[op];
    for (let i = 0; i < args.length; i++) {
      if (trace) trace.path = undefined;
      if (meter.exhausted()) return unknown;
      const answer = run(args[i], `.${op}[${i}]`, ctx, scope, trace);
      value = (all ? and : or)(value, answer);
      if (value === !all) {
        if (trace) trace.path = all ? `.and[${i}]` + (trace.path ?? '') : undefined;
        return value;
      }
      if (trace && bool(answer) === unknown && !ambiguous) {
        ambiguous = unknownPath !== undefined;
        unknownPath = ambiguous ? undefined : `.${op}[${i}]` + (trace.path ?? '');
      }
    }
    if (trace) trace.path = value === unknown ? unknownPath : undefined;
    return value;
  }
  const a = node[op];
  if (typeof a === 'string') {
    const get = memo && ((value: unknown, name: string) => readDuringEvaluation(memo, value, name));
    if (stateOps.has(op)) return state(op, a, ctx, get);
    if (historyOps.has(op)) {
      if (op === 'old' || op === 'new') return history(op, a, ctx, meter, get);
      memo?.invalidate();
      return history(op, a, ctx, meter);
    }
  }
  if (temporalOps.has(op)) {
    const at = (x: unknown, context: EvaluationContext, index?: number) =>
      run(x, index === undefined ? `.${op}` : `.${op}[${index}]`, context);
    return temporal(op, a, ctx, at, meter, memo && ((value, key) => watchEvaluationAccess(memo, value, key)));
  }
  const descriptor = operation(op)!;
  const { args, names, unary } = operands(op, a);
  const suffix = (i: number) => unary ? `.${op}` : `.${op}[${i}]`;
  const decimal = op === 'trunc' ? decimalProduct(args) : undefined;
  const product = op === 'mul' && truncation?.product === expr ? truncation : undefined;
  const runOperand = (i: number, provenance?: SourceSlot) => run(args[i], suffix(i), ctx, scope, undefined, false,
    product?.operand === i ? product : i === 0 ? decimal : undefined, provenance);
  const same = op.startsWith('same');
  const typeCheck = op === 'is' || op === 'isAssignable';
  const leftSource: SourceSlot | undefined = names || same || typeCheck || (output && op === 'at') ? {} : undefined;
  const left = runOperand(0, leftSource);
  if (op === 'not') return negate(left);
  if (op === 'exists' || op === 'absent') {
    if (left === unknown) return unknown;
    return op === 'exists' ? left !== missing : left === missing;
  }
  if (op === 'isNull') return unavailable(left) ? unknown : left === null;
  if (op === 'implies') {
    if (left === false) return true;
    const right = run(args[1], suffix(1), ctx, scope, left === true ? trace : undefined);
    if (trace && left === true) trace.path = '.implies[1]' + (trace.path ?? '');
    return or(negate(left), right);
  }

  if (descriptor.run) {
    const values: unknown[] = [left];
    const sources: (Source | undefined)[] | undefined = output &&
      (op === 'filter' || op === 'map' || op === 'flatMap') ? [] : undefined;
    const bodySource: SourceSlot | undefined = sources && op !== 'filter' ? {} : undefined;
    let itemSource: Source | undefined;
    const projected: ProjectedElement | undefined = sources && ((destination, nestedIndex) => {
      const source = op === 'filter' ? itemSource : nestedIndex === undefined ? bodySource?.source :
        elementSource(bodySource?.source, nestedIndex);
      if (source) sources[destination] = source;
    });
    for (let i = 0; i < args.length; i++) {
      const expected = descriptor.args[i];
      if (names && i === args.length - 1) {
        const body: BoundBody = (item, index, acc) => {
          if (unavailable(item)) return unknown;
          itemSource = elementSource(leftSource?.source, index);
          const nested = new Map(vars).set(names[0], { value: item, source: itemSource });
          if (names.length === 2) nested.set(names[1], { value: acc });
          const value = run(args[i], suffix((a as unknown[]).length - 1), ctx, { ...scope, vars: nested }, undefined,
            false, undefined, bodySource);
          if (!scalar(value)) memo?.invalidate();
          return unavailable(value) || !allowed(expected, valueType(value)) ? unknown : value;
        };
        values.push(body);
      } else {
        if (i) values.push(runOperand(i));
        if (memo && !scalar(values[i]) && !(op === 'count' && plainArray(values[i]))) memo.invalidate();
        if (unavailable(values[i]) || !allowed(expected, valueType(values[i]))) return unknown;
      }
    }
    // Операнды всё равно вычисляются в исходном порядке. Проверяем, что
    // чтение контекста не изменило литералы во время вычисления.
    if ((decimal?.used && values[1] !== 0) || (product?.used && values[1 - product.operand] !== product.factor)) {
      meter.hitLimit?.('exact-digits');
      return unknown;
    }
    let value: unknown;
    if (product?.used) {
      if (!meter.spend()) return unknown;
      value = values[product.operand];
    } else if (op === 'decimal' && truncation && truncation.decimal === expr && typeof left === 'string') {
      if (!meter.fits(left)) return unknown;
      value = decimalForTruncation(left, meter, truncation) ?? unknown;
    } else {
      value = descriptor.run(values, meter, projected);
    }
    if (!scalar(value)) memo?.invalidate();
    value = checked(value);
    if (output && !unavailable(value)) {
      if (sources?.length) output.source = { items: sources };
      if (op === 'at') output.source = elementSource(leftSource?.source, safeInteger(values[1])!);
    }
    return value;
  }

  const rightSource: SourceSlot | undefined = same ? {} : undefined;
  const right = runOperand(1, rightSource);
  if (op === 'xor') return bool(left) === unknown || bool(right) === unknown ? unknown : left !== right;
  if (typeCheck) {
    memo?.invalidate();
    return instance(op, meta(leftSource?.source, left, 'type'), right, left, ctx);
  }
  if (same) {
    memo?.invalidate();
    const key = op.slice(4).toLowerCase();
    const leftAddress = leftSource?.source, rightAddress = rightSource?.source;
    const inlineOrigin = key === 'origin' && withoutMetadata(leftAddress) && withoutMetadata(rightAddress);
    const l = meta(leftAddress, left, key, inlineOrigin), r = meta(rightAddress, right, key, inlineOrigin);
    return unavailable(l) || unavailable(r) || l === null || r === null ? unknown : meter.equal(l, r);
  }
  if (unavailable(left) || unavailable(right)) return unknown;
  if (orderOps.has(op)) {
    const values = args.slice(2).map((x, i) => run(x, suffix(i + 2)));
    memo?.invalidate();
    return order(op, [left, right, ...values], ctx, meter);
  }
  return compare(node, op, left, right, meter, occurrence);
}

function evaluate(expr: unknown, context: EvaluationContext, observed: EvaluationObserver | undefined,
    predicate: boolean, trace?: ConditionEvaluation): FixtureValue | typeof unknown {
  const { diagnostics: [error], usesSequences } = inspect(expr, undefined, predicate);
  if (error) {
    if (trace) {
      trace.path = error.conditionLimit?.path ?? error.path;
      trace.conditionLimit = error.conditionLimit;
    }
    throw new TypeError(error.code + ' ' + error.path + ' ' + error.message);
  }
  return evaluateChecked(expr, context, observed, predicate, trace, usesSequences);
}

function evaluateChecked(expr: unknown, context: EvaluationContext, observed: EvaluationObserver | undefined,
    predicate: boolean, trace?: ConditionEvaluation, usesSequences?: true, work?: number): FixtureValue | typeof unknown {
  const occurrenceSink = occurrenceObserver(observed);
  const dag = predicate ? conditionDag(expr) : undefined;
  const memo = dag && (!observed || occurrenceSink) && context && typeof context === 'object'
    ? evaluationMemo() : undefined;
  const baseObservations = dag ? Math.max(dag.expandedNodes, currentLimits()['condition-work'], valueBudgetCaps.work) : 0;
  const maxObservations = usesSequences ? Math.max(baseObservations, conditionEvaluationCaps.textObservations) : baseObservations;
  const occurrence = memo && atOccurrence('$', occurrenceSink && observationRecording(maxObservations));
  const hitLimit = trace || memo ? recordLimit : undefined;
  const meter: Meter = { ...budget(work === undefined ? undefined : Math.min(work, valueBudgetCaps.work), hitLimit),
    observed, orderCache: context?.[orderCache], hitLimit, memo };
  if (usesSequences && work === undefined) meter.sequenceInput = value => {
    if (!Array.isArray(value) || !plainArray(value) || value.length < conditionEvaluationCaps.textInputItems ||
        value.length > stringOperatorCaps.units) return;
    meter.textWork = true;
    meter.sequenceInput = undefined;
    meter.extendWork(conditionEvaluationCaps.textWork);
  };
  function recordLimit(limit: EvaluationLimit) {
    memo?.limit();
    if (!trace) return;
    if (meter.textWork && limit === 'work') limit = 'text-work';
    const limits = meter.limits ??= [];
    if (!limits.includes(limit)) limits.push(limit);
  }
  if (trace) {
    trace.path = undefined;
    if (Object.hasOwn(trace, 'conditionLimit')) delete trace.conditionLimit;
  }
  const result = compute(expr, context, { vars: new Map(), functions: new Map(), calls: 0 }, meter, 0, trace, occurrence);
  // Для каждого статического вхождения хватает объёма исходного DAG.
  // Дополнительные запуски тел функций и циклов остаются ограничены.
  const observationLimit = meter.textWork ? maxObservations : baseObservations;
  const observationExhausted = !!occurrence && occurrence.journal.count > observationLimit;
  const journalExhausted = occurrence && occurrence.recording?.full;
  if (observationExhausted) hitLimit?.('evaluation-observations');
  else if (journalExhausted) hitLimit?.('evaluation-journal');
  else if (occurrence && occurrenceSink) replay(occurrence, occurrenceSink);
  const value = predicate ? bool(result) : result;
  const fits = meter.fits(value), exhausted = meter.exhausted() || observationExhausted || journalExhausted;
  if (trace) {
    if (work !== undefined) trace.work = meter.used();
    if (meter.exhausted()) hitLimit?.('work');
    if (observationExhausted) trace.observationLimit = observationLimit;
    else if (Object.hasOwn(trace, 'observationLimit')) delete trace.observationLimit;
    trace.limits = (!fits || exhausted) && meter.limits?.length ? meter.limits : undefined;
    // Неопределённая истинность сама по себе не означает исчерпания бюджета.
    trace.path = !exhausted && (fits || value === unknown) ? '$' + (trace.path ?? '') : '$';
  }
  return fits && !exhausted ? value : unknown;
}

// Условие уже проверено analyzeCondition со схемой вызывающего контекста.
export function evaluateCheckedCondition(expr: unknown) {
  return evaluateChecked(expr, {}, undefined, true);
}

// Для повторных вычислений внутри одного анализа. У каждого вычисления
// своя область переменных и свой бюджет, общая только проверенная форма.
export function prepareCondition(expr: unknown) {
  const { diagnostics, paths, usesSequences } = inspect(expr, undefined, true);
  if (diagnostics.length) return;
  return { paths, test: (context: EvaluationContext, trace?: ConditionEvaluation, work?: number) =>
    evaluateChecked(expr, context, undefined, true, trace, usesSequences, work) };
}

export const evaluateExpression = (expr: unknown, context: EvaluationContext = {}, observed?: EvaluationObserver) =>
  evaluate(expr, context, observed, false);

/** В условии null означает неизвестную истинность. В выражении null остаётся значением. */
export function evaluateCondition(expr: unknown, context: EvaluationContext = {},
    observed?: EvaluationObserver, trace?: ConditionEvaluation): boolean | null {
  const result = evaluate(expr, context, observed, true, trace);
  return typeof result === 'boolean' ? result : null;
}
