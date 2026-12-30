import { inspect } from './expression-check.mjs';
import { evaluateExpression } from './conditions.mjs';
import { unavailable } from './expression-values.mjs';
import { orderOps, temporalOps } from './expression-operators.mjs';

import type { MultiDirectedGraph } from 'graphology';
import type { ExpressionOptions } from './expression-model.mjs';
import type { ReportRule, Rule, SourceLocation } from './model.mjs';

type TimingField = 'scheduledFrom' | 'duration' | 'retries';
export type TimingValue = Partial<Record<TimingField, number>>;
export interface TimingStep {
  alias: string;
  value: TimingValue;
  source?: SourceLocation;
}

export interface Measurement {
  rule: Rule;
  value: number;
  limit: number;
}

export interface TimingCall<Step = { alias: string }> {
  step: Step;
  context: { time?: number };
  rules: Rule[];
  timing?: TimingStep;
  timingRules?: Rule[];
  measurements?: Measurement[];
}
type Stop<Step> = (code: string, message: string, step: Step, rule?: Rule, details?: {value: number; limit: number}) => never;
type Edge = (from: string, kind: string, to: string, attrs?: {rule: string; limit: number; value: number}) => void;

const fields = new Map<string, TimingField>([['scheduled', 'scheduledFrom'], ['timeout', 'duration'], ['retry', 'retries']]);
export const timingPolicy = (kind: string) => fields.has(kind);
const failure: Record<string, string> = { scheduled: 'SCHEDULE_MISMATCH', timeout: 'TIMEOUT_EXCEEDED', retry: 'RETRY_EXCEEDED' };
export const timingFailures = Object.values(failure);
const valid = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n > 0 && n <= 2147483647;
const requirement = (kind: string) => '@' + kind + ' требует целого числа от 1 до 2147483647';

// При отсутствии путей остаётся возможна зависимость от порядка событий.
function needsTrace(expr: unknown) {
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

export function checkTiming(rule: Rule, options: ExpressionOptions, report: ReportRule): string[] {
  const [expr] = rule.args;
  const { type, paths, diagnostics } = inspect(expr, options);
  for (const { code, path, message, conditionLimit } of diagnostics) {
    if (conditionLimit) report(rule, code, message, 'error', { path, conditionLimit, expressionPath: conditionLimit.path });
    else report(rule, code, path + ' ' + message, 'error', { expressionPath: path });
  }
  if (!diagnostics.length) {
    if (type !== 'number' && type !== 'dynamic') {
      report(rule, 'condition.type', requirement(rule.kind), 'error', { expressionPath: '$' });
    }
    else {
      const value = evaluateExpression(expr);
      if (unavailable(value) ? !paths.length && !needsTrace(expr) : !valid(value)) {
        report(rule, 'rule.argument', requirement(rule.kind), 'error', { expressionPath: '$' });
      }
    }
  }
  return paths;
}

const timingFields = new Set<string>(fields.values());

export function validTiming(value: unknown): value is TimingValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length > 0 && keys.every(key => {
    if (!timingFields.has(key)) return false;
    const n = (value as Record<string, unknown>)[key];
    return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
  });
}

export function observeTiming<T extends TimingStep>(call: Pick<TimingCall, 'timing' | 'rules'> | undefined,
    step: T, stop: Stop<T>) {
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

export function verifyTiming<T>(call: TimingCall<T>, ctx: { time?: number },
    hit: (metric: 'conditions', rule: string) => void, stop: Stop<T>) {
  const { step, timing } = call;
  const checks: Measurement[] = [];
  for (const rule of call.timingRules!) {
    const { kind, args: [expr] } = rule;
    if (!timing && typeof expr === 'number') continue;
    let limit: unknown;
    try { limit = evaluateExpression(expr, ctx); }
    catch (e) { stop('INVALID_CONDITION', e instanceof Error ? e.message : String(e), step, rule); }
    const incomplete: (field: string) => never = field => stop('CONDITION_UNKNOWN', 'Нет данных для @' + kind + ' — ' + field, step, rule);
    if (unavailable(limit)) incomplete('выражение');
    if (!valid(limit)) stop('INVALID_TIMING_LIMIT', requirement(kind), step, rule);
    const field = fields.get(kind)!;
    let value = timing?.value[field];
    if (value === undefined) incomplete(field);
    if (kind === 'scheduled') {
      if (ctx.time === undefined || !Number.isSafeInteger(ctx.time)) incomplete('time');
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

export function timingEdges(call: TimingCall, confirmed: boolean, edge: Edge, key: (alias: string) => string,
    graph: MultiDirectedGraph) {
  if (!call.timing) return;
  const id = key(call.step.alias), node = id + '/timing';
  const { source, value } = call.timing;
  graph.addNode(node, { kind: 'timing', source, ...value, time: call.context.time });
  if (!confirmed) edge(id, 'observation', node);
  else for (const { rule, limit, value } of call.measurements!) {
    edge(id, rule.kind, node, { rule: rule.id, limit, value });
  }
}
