import { compareNumbers, isNumeric } from './exact.mjs';
import { and, bool, negate, or, read, unavailable, unknown, type Budget, type Truth } from './expression-values.mjs';
import { sameFixtureTypes } from './fixture-values.mjs';
import type { AncestorTable } from './ancestry.mjs';

interface PairSummary {
  ordered: boolean;
  known: boolean;
  max?: number;
}

interface Positions {
  indices: number[];
  pairs?: Map<Positions, PairSummary>;
}

export interface OrderCache {
  events?: Map<string, Positions>;
  remaining?: number;
}

export interface TemporalMeter extends Budget {
  positions?: Map<string, Positions>;
  orderCache?: OrderCache;
  charged?: Set<PairSummary>;
}

export interface EvaluationContext {
  event?: string;
  index?: number;
  time?: number;
  trace?: EvaluationContext[];
  complete?: boolean;
  [orderCache]?: OrderCache;
  assignable?: AncestorTable;
  metadata?: Record<string, unknown>;
  arg?: unknown;
  result?: unknown;
  state?: unknown;
  old?: unknown;
  new?: unknown;
  vars?: unknown;
  steps?: unknown;
  self?: unknown;
  parent?: unknown;
  history?: unknown;
  iteration?: unknown;
}

type Run = (expr: unknown, context: EvaluationContext, operand?: number) => unknown;

export function sameSnapshot(left: unknown, right: unknown, meter: Budget): Truth {
  const same = meter.equal(left, right);
  return same === true ? sameFixtureTypes(left, right, meter.spend) ?? unknown : same;
}

export function history(op: string, name: string, ctx: EvaluationContext, meter: Budget, get = read): unknown {
  if (op === 'old' || op === 'new') return get(ctx, op + '.' + name);
  const start = read(ctx, 'old.' + name), end = read(ctx, 'new.' + name);
  if (start === unknown || end === unknown) return unknown;
  const same = unavailable(start) || unavailable(end) ? start === end :
    name === 'data' || name.startsWith('data.') ? sameSnapshot(start, end, meter) : meter.equal(start, end);
  return op === 'changed' ? negate(same) : same;
}

export function state(op: string, member: string, ctx: EvaluationContext, get = read): Truth {
  const i = member.lastIndexOf('.'), name = member.slice(0, i), target = member.slice(i + 1);
  const matches = (slot: 'state' | 'old' | 'new'): Truth => {
    const value = get(ctx, slot + '.' + name);
    return unavailable(value) ? unknown : value === target || value === member;
  };
  if (op === 'inState') return matches('state');
  if (op === 'inStateAtEntry') return matches('old');
  const was = matches('old'), now = matches('new');
  return op === 'entered' ? and(negate(was), now) : and(was, negate(now));
}

export function temporal(op: string, a: unknown, ctx: EvaluationContext, run: Run, meter: Budget,
    access?: (value: unknown, key?: string) => void): Truth {
  access?.(ctx, 'trace');
  access?.(ctx, 'index');
  access?.(ctx, 'complete');
  const { trace, index = 0, complete = true } = ctx;
  if (Array.isArray(trace)) access?.(trace, 'length');
  if (!Array.isArray(trace) || !Number.isInteger(index) || index < 0 || index >= trace.length) return unknown;
  const at = (e: unknown, i: number, operand?: number): Truth => {
    access?.(trace, String(i));
    const context = trace[i];
    access?.(context);
    access?.(ctx, 'assignable');
    return bool(run(e, { ...context, trace, index: i, complete, assignable: ctx.assignable }, operand));
  };
  if (op === 'next') return index + 1 < trace.length ? at(a, index + 1) : complete ? false : unknown;
  // Сильный until. Учитываем истинность левой части на префиксе.
  let prefix: Truth = true, accepted: Truth = false;
  for (let i = index; i < trace.length; i++) {
    if (meter.exhausted()) return unknown;
    if (op === 'always') prefix = and(prefix, at(a, i));
    else if (op === 'eventually') accepted = or(accepted, at(a, i));
    else {
      if (!Array.isArray(a)) return unknown;
      accepted = or(accepted, and(prefix, at(a[1], i, 1)));
      if (accepted !== true) prefix = and(prefix, at(a[0], i, 0));
    }
    if (accepted === true) return true;
    if (prefix === false) return accepted;
  }
  if (!complete) return unknown;
  return op === 'always' ? prefix : accepted;
}

// Время и порядок фиксированы на протяжении одного simulate. Внешние вызовы
// evaluateCondition не делят кэш, ведь переданную трассу можно изменить.
export const orderCache = Symbol('orderCache');

function positions(trace: EvaluationContext[], meter: TemporalMeter) {
  if (meter.positions) return meter.positions;
  if (!meter.spend(trace.length)) return;
  const cache: OrderCache = meter.orderCache ??= {};
  if (!cache.events) {
    cache.events = new Map<string, Positions>();
    cache.remaining = trace.length;
    for (let i = 0; i < trace.length; i++) {
      const event = trace[i]?.event;
      if (typeof event !== 'string') continue;
      const found = cache.events.get(event);
      if (found) found.indices.push(i);
      else cache.events.set(event, { indices: [i] });
    }
  }
  return meter.positions = cache.events;
}

function elapsed(trace: EvaluationContext[], i: number, j: number) {
  const a = trace[i].time, b = trace[j].time;
  return typeof a === 'number' && typeof b === 'number' && Number.isFinite(a) && Number.isFinite(b) && a <= b && Number.isFinite(b - a) ? b - a : undefined;
}

function inTime(value: number | undefined, duration: unknown): Truth {
  if (value === undefined || !isNumeric(duration) || compareNumbers(duration, 0) === -1) return unknown;
  const diff = compareNumbers(value, duration);
  return diff === undefined ? unknown : diff <= 0;
}

// Одна сводка для всех порогов withinEach и проверок порядка одной пары.
// Число сохранённых сводок ограничено числом записей даже при вычисляемых именах.
function summary(left: Positions, right: Positions, trace: EvaluationContext[], meter: TemporalMeter) {
  const cached = left.pairs?.get(right);
  const n = Math.min(left.indices.length, right.indices.length);
  const charged = meter.charged ??= new Set<PairSummary>();
  if (cached && charged.has(cached)) return cached;
  if (!meter.spend(n)) return;
  if (cached) { charged.add(cached); return cached; }
  const pair: PairSummary = { ordered: true, known: true };
  for (let k = 0; k < n; k++) {
    const i = left.indices[k], j = right.indices[k];
    if (i >= j) { pair.ordered = false; break; }
    const duration = elapsed(trace, i, j);
    if (duration === undefined) pair.known = false;
    else pair.max = Math.max(pair.max ?? 0, duration);
  }
  const cache = meter.orderCache;
  if (cache?.remaining && cache.remaining > 0) {
    cache.remaining--;
    (left.pairs ??= new Map<Positions, PairSummary>()).set(right, pair);
    charged.add(pair);
  }
  return pair;
}

const occurrence = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;

export function order(op: string, [left, right, ...args]: unknown[],
    { trace, complete = true }: EvaluationContext, meter: TemporalMeter): Truth {
  if (!Array.isArray(trace) || typeof left !== 'string' || typeof right !== 'string') return unknown;
  const events = positions(trace, meter);
  if (!events) return unknown;
  const timed = op.startsWith('within'), reverse = op.startsWith('after');
  const duration = timed ? args.shift() : undefined;
  let a = events.get(left), b = events.get(right);
  if (op.endsWith('Each')) {
    if (reverse) [a, b] = [b, a];
    const x = a?.indices.length ?? 0, y = b?.indices.length ?? 0;
    // Уже увиденное завершение нельзя впоследствии предварить запуском.
    if (x < y || complete && (!x || x !== y)) return false;
    if (!y || !a || !b) return unknown;
    const pair = summary(a, b, trace, meter);
    if (!pair) return unknown;
    if (!pair.ordered) return false;
    const limit = timed ? inTime(pair.max, duration) : true;
    return and(limit, complete && (!timed || pair.known) ? true : unknown);
  }
  const [first = 1, second = first] = args;
  if (!occurrence(first) || !occurrence(second)) return unknown;
  const i = a?.indices[first - 1], j = b?.indices[second - 1];
  if (i === undefined || j === undefined) return complete ? false : unknown;
  if (reverse) return i > j;
  if (i >= j) return false;
  return timed ? inTime(elapsed(trace, i, j), duration) : true;
}
