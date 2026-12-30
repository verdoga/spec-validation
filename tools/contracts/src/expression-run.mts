import { compareNumbers, isNumeric, numberSize, type Numeric } from './exact.mjs';
import { fixtureType, isOpaque, type FixtureValue } from './fixture-values.mjs';
import { inherits } from './ancestry.mjs';
import { inspect } from './expression-check.mjs';
import {
  allowed, historyOps, operation, operands, orderOps, stateOps, temporalOps, type BoundBody,
} from './expression-operators.mjs';
import {
  history, order, orderCache, state, temporal, type EvaluationContext, type TemporalMeter,
} from './expression-time.mjs';
import {
  and, bool, budget, missing, negate, or, own, primitive, read, unavailable, unknown, valueType, type Truth, type ValueBudgetLimit,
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
}

type EvaluationLimit = ValueBudgetLimit | OperatorLimit | 'evaluation-depth' | 'evaluation-calls';
export const conditionEvaluationCaps = { depth: 256, calls: 64 } as const;
export interface ConditionEvaluation {
  path?: string;
  limits?: EvaluationLimit[];
  conditionLimit?: ConditionLimit;
}

interface Definition {
  name: string;
  params: string[];
  body: unknown;
}

interface Source {
  path: string;
  metadata: Record<string, unknown>;
}
type Variables = Map<string, { value: unknown; source?: Source }>;
interface Environment {
  vars: Variables;
  functions: Map<string, Environment & Pick<Definition, 'params' | 'body'>>;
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

// Путь и таблица метаданных принадлежат записи, где прочитано значение.
// У связанной переменной без источника его нет и после смены записи.
function address(ctx: EvaluationContext, vars: Variables, expr: unknown): Source | undefined {
  if (!own(expr, 'path') || typeof expr.path !== 'string') return;
  const [name] = expr.path.split('.');
  const binding = vars.get(name);
  if (!binding) return ctx.metadata && { path: expr.path, metadata: ctx.metadata };
  const { source } = binding;
  if (source) return { path: source.path + expr.path.slice(name.length), metadata: source.metadata };
}

function lookup(ctx: EvaluationContext, path: string, vars: Variables) {
  const [root] = path.split('.');
  const binding = vars.get(root);
  if (!binding) return read(ctx, path);
  const { value } = binding;
  return path === root ? value : read(value, path.slice(root.length + 1), false);
}

function meta(ctx: EvaluationContext, vars: Variables, expr: unknown, value: unknown, key: string): unknown {
  if (key === 'type' && fixtureType(value)) return fixtureType(value);
  if (key === 'instance' && isOpaque(value)) return value;
  const source = address(ctx, vars, expr);
  const external = source && own(source.metadata, source.path) ? source.metadata[source.path] : undefined;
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

function compare(expr: object, op: string, left: unknown, right: unknown, meter: Meter): Truth {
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
    meter.observed?.add(expr, left, right);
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

function compute(expr: unknown, ctx: EvaluationContext, scope: Scope, meter: Meter, depth: number,
    trace?: ConditionEvaluation): unknown {
  if (!meter.spend()) return unknown;
  if (depth > conditionEvaluationCaps.depth) { meter.hitLimit?.('evaluation-depth'); return unknown; }
  const { vars, functions, calls } = scope;
  const run = (x: unknown, context = ctx, binding = scope, branch?: ConditionEvaluation) => {
    const limitCount = meter.limits?.length ?? 0;
    const result = compute(x, context, binding, meter, depth + 1, branch);
    // Разрешившийся терм отменяет только свои наблюдения. Потраченная работа остаётся списанной.
    if (meter.limits && result !== unknown && result !== undefined) meter.limits.length = limitCount;
    return result;
  };
  const checked = (x: unknown) => x === missing || meter.fits(x) ? x : unknown;
  if (primitive(expr)) return checked(expr);
  if (Array.isArray(expr)) {
    const values: unknown[] = [];
    for (const x of expr) {
      const value = run(x);
      if (unavailable(value)) return unknown;
      values.push(value);
    }
    return checked(values);
  }
  const node = expr as ValidatedOperands;
  const [op] = Object.keys(node);
  if (op === 'literal') return checked(node[op]);
  if (op === 'path') return lookup(ctx, node[op], vars);
  if (op === 'if') {
    const a = node[op], condition = bool(run(a[0], ctx, scope, trace));
    if (condition === unknown) {
      if (trace) trace.path = '.if[0]' + (trace.path ?? '');
      return unknown;
    }
    const branch = condition ? 1 : 2;
    if (trace) trace.path = undefined;
    const value = run(a[branch], ctx, scope, trace);
    if (trace) trace.path = `.if[${branch}]` + (trace.path ?? '');
    return value;
  }
  if (op === 'let') {
    const a = node[op], value = run(a[1]);
    if (value === unknown) return unknown;
    const nested = new Map(vars).set(a[0], { value, source: address(ctx, vars, a[1]) });
    return run(a[2], ctx, { ...scope, vars: nested });
  }
  if (op === 'define') {
    const a = node[op], { name, params, body } = a[0], nested = new Map(functions);
    nested.set(name, { params, body, vars, functions: nested });
    return run(a[1], ctx, { ...scope, functions: nested });
  }
  if (op === 'call') {
    if (calls >= conditionEvaluationCaps.calls) { meter.hitLimit?.('evaluation-calls'); return unknown; }
    const a = node[op], fn = functions.get(a[0])!, nested = new Map(fn.vars);
    for (const [i, name] of fn.params.entries()) {
      const value = run(a[i + 1]);
      if (value === unknown) return unknown;
      nested.set(name, { value, source: address(ctx, vars, a[i + 1]) });
    }
    return run(fn.body, ctx, { vars: nested, functions: fn.functions, calls: calls + 1 });
  }
  if (op === 'and' || op === 'or') {
    const all = op === 'and';
    let value: Truth = all, ambiguous = false;
    let unknownPath: string | undefined;
    const args = node[op];
    for (let i = 0; i < args.length; i++) {
      if (trace) trace.path = undefined;
      if (meter.exhausted()) return unknown;
      const answer = run(args[i], ctx, scope, trace);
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
    if (historyOps.has(op)) return history(op, a, ctx, meter);
    if (stateOps.has(op)) return state(op, a, ctx);
  }
  if (temporalOps.has(op)) return temporal(op, a, ctx, run, meter);
  const descriptor = operation(op)!;
  const { args, names } = operands(op, a);
  const left = run(args[0]);
  if (op === 'not') return negate(left);
  if (op === 'exists' || op === 'absent') {
    if (left === unknown) return unknown;
    return op === 'exists' ? left !== missing : left === missing;
  }
  if (op === 'isNull') return unavailable(left) ? unknown : left === null;
  if (op === 'implies') {
    if (left === false) return true;
    const right = run(args[1], ctx, scope, left === true ? trace : undefined);
    if (trace && left === true) trace.path = '.implies[1]' + (trace.path ?? '');
    return or(negate(left), right);
  }

  if (descriptor.run) {
    const values: unknown[] = [left];
    for (let i = 0; i < args.length; i++) {
      const expected = descriptor.args[i];
      if (names && i === args.length - 1) {
        const list = address(ctx, vars, args[0]);
        let index = 0;
        const body: BoundBody = (item, acc) => {
          if (unavailable(item)) return unknown;
          const source = list && { path: list.path + '.' + index++, metadata: list.metadata };
          const nested = new Map(vars).set(names[0], { value: item, source });
          if (names.length === 2) nested.set(names[1], { value: acc });
          const value = run(args[i], ctx, { ...scope, vars: nested });
          return unavailable(value) || !allowed(expected, valueType(value)) ? unknown : value;
        };
        values.push(body);
      } else {
        if (i) values.push(run(args[i]));
        if (unavailable(values[i]) || !allowed(expected, valueType(values[i]))) return unknown;
      }
    }
    return checked(descriptor.run(values, meter));
  }

  const right = run(args[1]);
  if (op === 'xor') return bool(left) === unknown || bool(right) === unknown ? unknown : left !== right;
  if (op === 'is' || op === 'isAssignable') {
    return instance(op, meta(ctx, vars, args[0], left, 'type'), right, left, ctx);
  }
  if (op.startsWith('same')) {
    const key = op.slice(4).toLowerCase();
    const l = meta(ctx, vars, args[0], left, key), r = meta(ctx, vars, args[1], right, key);
    return unavailable(l) || unavailable(r) || l === null || r === null ? unknown : meter.equal(l, r);
  }
  if (unavailable(left) || unavailable(right)) return unknown;
  if (orderOps.has(op)) {
    return order(op, [left, right, ...args.slice(2).map(x => run(x))], ctx, meter);
  }
  return compare(node, op, left, right, meter);
}

function evaluate(expr: unknown, context: EvaluationContext, observed: EvaluationObserver | undefined,
    predicate: boolean, trace?: ConditionEvaluation): FixtureValue | typeof unknown {
  const [error] = inspect(expr, undefined, predicate).diagnostics;
  if (error) {
    if (trace) {
      trace.path = error.conditionLimit?.path ?? error.path;
      trace.conditionLimit = error.conditionLimit;
    }
    throw new TypeError(error.code + ' ' + error.path + ' ' + error.message);
  }
  return evaluateChecked(expr, context, observed, predicate, trace);
}

function evaluateChecked(expr: unknown, context: EvaluationContext, observed: EvaluationObserver | undefined,
    predicate: boolean, trace?: ConditionEvaluation): FixtureValue | typeof unknown {
  const hitLimit = trace ? recordLimit : undefined;
  const meter: Meter = { ...budget(undefined, hitLimit), observed, orderCache: context?.[orderCache], hitLimit };
  function recordLimit(limit: EvaluationLimit) {
    const limits = meter.limits ??= [];
    if (!limits.includes(limit)) limits.push(limit);
  }
  if (trace) trace.path = undefined;
  const result = compute(expr, context, { vars: new Map(), functions: new Map(), calls: 0 }, meter, 0, trace);
  const value = predicate ? bool(result) : result;
  const fits = meter.fits(value), exhausted = meter.exhausted();
  if (trace) {
    if (exhausted) hitLimit?.('work');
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
  const { diagnostics, paths } = inspect(expr, undefined, true);
  if (diagnostics.length) return;
  return { paths, test: (context: EvaluationContext, trace?: ConditionEvaluation) =>
    evaluateChecked(expr, context, undefined, true, trace) };
}

export const evaluateExpression = (expr: unknown, context: EvaluationContext = {}, observed?: EvaluationObserver) =>
  evaluate(expr, context, observed, false);

/** В условии null означает неизвестную истинность. В выражении null остаётся значением. */
export function evaluateCondition(expr: unknown, context: EvaluationContext = {},
    observed?: EvaluationObserver, trace?: ConditionEvaluation): boolean | null {
  const result = evaluate(expr, context, observed, true, trace);
  return typeof result === 'boolean' ? result : null;
}
