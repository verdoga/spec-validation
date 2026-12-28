import { compareNumbers, isNumeric } from './exact.mjs';
import { and, bool, negate, or, read, unavailable, unknown } from './expression-values.mjs';

import { sameFixtureTypes } from './fixture-values.mjs';

export function sameSnapshot(left, right, meter) {
  const same = meter.equal(left, right);
  return same === true ? sameFixtureTypes(left, right, meter.spend) ?? unknown : same;
}

export function history(op, name, ctx, meter) {
  if (op === 'old' || op === 'new') return read(ctx, op + '.' + name);
  const start = read(ctx, 'old.' + name), end = read(ctx, 'new.' + name);
  if (start === unknown || end === unknown) return unknown;
  const same = unavailable(start) || unavailable(end) ? start === end :
    name === 'data' || name.startsWith('data.') ? sameSnapshot(start, end, meter) : meter.equal(start, end);
  return op === 'changed' ? negate(same) : same;
}

export function state(op, member, ctx) {
  const i = member.lastIndexOf('.'), name = member.slice(0, i), target = member.slice(i + 1);
  const matches = slot => {
    const value = read(ctx, slot + '.' + name);
    return unavailable(value) ? unknown : value === target || value === member;
  };
  if (op === 'inState') return matches('state');
  const was = matches('old'), now = matches('new');
  return op === 'entered' ? and(negate(was), now) : and(was, negate(now));
}

export function temporal(op, a, ctx, run, meter) {
  const { trace, index = 0, complete = true } = ctx;
  if (!Array.isArray(trace) || !Number.isInteger(index) || index < 0 || index >= trace.length) return unknown;
  const at = (e, i) => bool(run(e, { ...trace[i], trace, index: i, complete, assignable: ctx.assignable }));
  if (op === 'next') return index + 1 < trace.length ? at(a, index + 1) : complete ? false : unknown;
  // Сильный until. Учитываем истинность левой части на префиксе.
  let prefix = true, accepted = false;
  for (let i = index; i < trace.length; i++) {
    if (meter.exhausted()) return unknown;
    if (op === 'always') prefix = and(prefix, at(a, i));
    else if (op === 'eventually') accepted = or(accepted, at(a, i));
    else {
      accepted = or(accepted, and(prefix, at(a[1], i)));
      if (accepted !== true) prefix = and(prefix, at(a[0], i));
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

function positions(trace, meter) {
  if (meter.positions) return meter.positions;
  if (!meter.spend(trace.length)) return;
  const cache = meter.orderCache ??= {};
  if (!cache.events) {
    cache.events = new Map();
    cache.remaining = trace.length;
    for (let i = 0; i < trace.length; i++) {
      const event = trace[i]?.event;
      if (typeof event !== 'string') continue;
      if (!cache.events.has(event)) cache.events.set(event, { indices: [] });
      cache.events.get(event).indices.push(i);
    }
  }
  return meter.positions = cache.events;
}

function elapsed(trace, i, j) {
  const a = trace[i].time, b = trace[j].time;
  return Number.isFinite(a) && Number.isFinite(b) && a <= b && Number.isFinite(b - a) ? b - a : undefined;
}

function inTime(value, duration) {
  if (value === undefined || !isNumeric(duration) || compareNumbers(duration, 0) === -1) return unknown;
  const diff = compareNumbers(value, duration);
  return diff === undefined ? unknown : diff <= 0;
}

// Одна сводка для всех порогов withinEach и проверок порядка одной пары.
// Число сохранённых сводок ограничено числом записей даже при вычисляемых именах.
function summary(left, right, trace, meter) {
  const cached = left.pairs?.get(right);
  const n = Math.min(left.indices.length, right.indices.length);
  const charged = meter.charged ??= new Set();
  if (cached && charged.has(cached)) return cached;
  if (!meter.spend(n)) return;
  if (cached) { charged.add(cached); return cached; }
  const pair = { ordered: true, known: true };
  for (let k = 0; k < n; k++) {
    const i = left.indices[k], j = right.indices[k];
    if (i >= j) { pair.ordered = false; break; }
    const duration = elapsed(trace, i, j);
    if (duration === undefined) pair.known = false;
    else pair.max = Math.max(pair.max ?? 0, duration);
  }
  if (meter.orderCache.remaining > 0) {
    meter.orderCache.remaining--;
    (left.pairs ??= new Map()).set(right, pair);
    charged.add(pair);
  }
  return pair;
}

export function order(op, [left, right, ...args], { trace, complete = true }, meter) {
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
    if (!y) return unknown;
    const pair = summary(a, b, trace, meter);
    if (!pair) return unknown;
    if (!pair.ordered) return false;
    const limit = timed ? inTime(pair.max, duration) : true;
    return and(limit, complete && (!timed || pair.known) ? true : unknown);
  }
  const [first = 1, second = first] = args;
  if (![first, second].every(n => Number.isSafeInteger(n) && n > 0)) return unknown;
  const i = a?.indices[first - 1], j = b?.indices[second - 1];
  if (i === undefined || j === undefined) return complete ? false : unknown;
  if (reverse) return i > j;
  if (i >= j) return false;
  return timed ? inTime(elapsed(trace, i, j), duration) : true;
}
