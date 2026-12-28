import { inspect } from './expression-check.mjs';
import { evaluateExpression } from './conditions.mjs';
import { unavailable } from './expression-values.mjs';
import { orderOps, temporalOps } from './expression-operators.mjs';

const fields = new Map([['scheduled', 'scheduledFrom'], ['timeout', 'duration'], ['retry', 'retries']]);
export const timingPolicy = kind => fields.has(kind);
const failure = { scheduled: 'SCHEDULE_MISMATCH', timeout: 'TIMEOUT_EXCEEDED', retry: 'RETRY_EXCEEDED' };
export const timingFailures = Object.values(failure);
const valid = n => Number.isInteger(n) && n > 0 && n <= 2147483647;
const requirement = kind => '@' + kind + ' требует целого числа от 1 до 2147483647';

// При отсутствии путей остаётся возможна зависимость от порядка событий.
function needsTrace(expr) {
  const pending = [expr];
  while (pending.length) {
    const node = pending.pop();
    if (!node || typeof node !== 'object' || Object.hasOwn(node, 'literal')) continue;
    for (const [k, v] of Object.entries(node)) {
      if (temporalOps.has(k) || orderOps.has(k)) return true;
      pending.push(v);
    }
  }
  return false;
}

export function checkTiming(rule, options, report) {
  const [expr] = rule.args;
  const { type, paths, diagnostics } = inspect(expr, options);
  for (const d of diagnostics) report(rule, d.code, d.path + ' ' + d.message);
  if (!diagnostics.length) {
    if (type !== 'number' && type !== 'dynamic') report(rule, 'condition.type', requirement(rule.kind));
    else {
      const value = evaluateExpression(expr);
      if (unavailable(value) ? !paths.length && !needsTrace(expr) : !valid(value)) {
        report(rule, 'rule.argument', requirement(rule.kind));
      }
    }
  }
  return paths;
}

export function validTiming(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length > 0 && keys.every(k => [...fields.values()].includes(k) &&
    Number.isSafeInteger(value[k]) && value[k] >= 0);
}

export function observeTiming(call, step, stop) {
  if (!call) stop('UNKNOWN_CALL', 'Не найден вызов ' + step.alias, step);
  if (call.timing) stop('DUPLICATE_TIMING', 'Повтор наблюдения ' + step.alias, step);
  if (!validTiming(step.value)) stop('INVALID_TIMING', 'Недопустимые наблюдения ' + step.alias, step);
  for (const field of Object.keys(step.value)) {
    if (!call.rules.some(r => fields.get(r.kind) === field)) {
      stop('UNRELATED_TIMING', 'Для ' + field + ' нет правила у ' + step.alias, step);
    }
  }
  call.timing = step;
}

export function verifyTiming(call, ctx, hit, stop) {
  const { step, timing } = call;
  const checks = [];
  for (const rule of call.timingRules) {
    const { kind, args: [expr] } = rule;
    if (!timing && typeof expr === 'number') continue;
    let limit;
    try { limit = evaluateExpression(expr, ctx); }
    catch (e) { stop('INVALID_CONDITION', e.message, step, rule); }
    const incomplete = field => stop('CONDITION_UNKNOWN', 'Нет данных для @' + kind + ' — ' + field, step, rule);
    if (unavailable(limit)) incomplete('выражение');
    if (!valid(limit)) stop('INVALID_TIMING_LIMIT', requirement(kind), step, rule);
    const field = fields.get(kind);
    let value = timing?.value[field];
    if (value === undefined) incomplete(field);
    if (kind === 'scheduled') {
      if (!Number.isSafeInteger(ctx.time)) incomplete('time');
      value = ctx.time - value;
    }
    checks.push({ rule, value, limit });
  }
  // Отказ по одному пределу не может скрыть пропущенные измерения других.
  for (const { rule, value, limit } of checks) {
    const { kind } = rule;
    hit('conditions', rule.id);
    if (kind === 'scheduled' ? value !== limit : value > limit) {
      stop(failure[kind], '@' + kind + ' — получено ' + value + ', задано ' + limit, step, rule, { value, limit });
    }
  }
  if (timing) call.measurements = checks;
}

export function timingEdges(call, confirmed, edge, key, graph) {
  if (!call.timing) return;
  const id = key(call.step.alias), node = id + '/timing';
  const { source, value } = call.timing;
  graph.addNode(node, { kind: 'timing', source, ...value, time: call.context.time });
  if (!confirmed) edge(id, 'observation', node);
  else for (const { rule, limit, value } of call.measurements) {
    edge(id, rule.kind, node, { rule: rule.id, limit, value });
  }
}
