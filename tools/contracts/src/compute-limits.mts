import { AsyncLocalStorage } from 'node:async_hooks';
import type { ConditionLimit } from './model.mjs';
import { InputError } from './skip-plan.mjs';

export interface ComputeLimits {
  'condition-nodes': number;
  'condition-work': number;
  'condition-depth': number;
  'outcome-work': number;
}

export const defaultLimits: ComputeLimits = Object.freeze({
  'condition-nodes': 2048,
  'condition-work': 100000,
  'condition-depth': 64,
  'outcome-work': 50000,
});

export const maxLimits: ComputeLimits = Object.freeze({
  'condition-nodes': 16384,
  'condition-work': 1000000,
  'condition-depth': 128,
  'outcome-work': 1000000,
});

function isLimitName(key: PropertyKey): key is keyof ComputeLimits {
  return Object.hasOwn(maxLimits, key);
}

/** Частичный объект лимитов. У каждого значения допустимы целые числа от 1 до maxLimits. */
export function normalizeLimits(limits?: unknown): ComputeLimits {
  if (limits === undefined || limits === defaultLimits) return defaultLimits;
  if (limits === null || typeof limits !== 'object') throw new TypeError('Ожидался объект лимитов вычислений');
  const prototype: unknown = Object.getPrototypeOf(limits);
  if (prototype !== Object.prototype && prototype !== null) throw new TypeError('Ожидался объект лимитов вычислений');
  const result = { ...defaultLimits };
  for (const key of Reflect.ownKeys(limits)) {
    if (!isLimitName(key)) throw new TypeError('Неизвестный лимит вычислений ' + String(key));
    const value: unknown = Object.getOwnPropertyDescriptor(limits, key)?.value;
    const max = maxLimits[key];
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > max) {
      throw new TypeError('Лимит ' + key + ' должен быть целым числом от 1 до ' + max);
    }
    result[key] = value;
  }
  return Object.freeze(result);
}

export function parseComputeLimits(values?: readonly string[]): Partial<ComputeLimits> | undefined {
  if (values === undefined) return;
  const limits: Partial<ComputeLimits> = {};
  for (const value of values) {
    const pair = /^([a-z-]+)=([0-9]+)$/.exec(value);
    if (!pair || pair[0] !== value || Object.hasOwn(limits, pair[1])) {
      throw new InputError('Неверный или повторный параметр --limit ' + value);
    }
    const [, name, integer] = pair;
    if (!isLimitName(name)) throw new InputError('Неизвестный лимит вычислений ' + name);
    limits[name] = Number(integer);
  }
  try { normalizeLimits(limits); }
  catch (error) { throw new InputError((error as Error).message, {cause:error}); }
  return limits;
}

interface UsageExample {
  used: number;
  limited: boolean;
}

interface RuleUsage extends UsageExample {
  rule: string;
}

interface OutcomeUsage extends UsageExample {
  operation: string;
  state: string;
  outcome: string;
}

interface CounterUsage<T> {
  /** Сумма по обходам. Для глубины складываются максимумы отдельных обходов. */
  total: number;
  max: number;
  /** Число обходов, при которых достигнут лимит данного счётчика. */
  hits: number;
  /** Наибольшее наблюдение на цель, до восьми целей. */
  expensive: T[];
}

export interface ComputeUsage {
  'condition-nodes': CounterUsage<RuleUsage>;
  'condition-work': CounterUsage<RuleUsage>;
  'condition-depth': CounterUsage<RuleUsage>;
  'outcome-work': CounterUsage<OutcomeUsage>;
}

interface Context {
  limits?: ComputeLimits;
  usage?: ComputeUsage;
  rule?: string;
}

const compute = new AsyncLocalStorage<Context>();
const exampleLimit = 8;
const counter = <T,>(): CounterUsage<T> => ({ total: 0, max: 0, hits: 0, expensive: [] });

export function currentLimits(): ComputeLimits {
  return compute.getStore()?.limits ?? defaultLimits;
}

export function withComputeLimits<T>(limits: ComputeLimits, fn: () => T): T {
  return compute.run({ ...compute.getStore(), limits: normalizeLimits(limits) }, fn);
}

export function measureComputation<T>(fn: () => T): { value: T; usage: ComputeUsage } {
  const usage: ComputeUsage = {
    'condition-nodes': counter(),
    'condition-work': counter(),
    'condition-depth': counter(),
    'outcome-work': counter(),
  };
  return { value: compute.run({ ...compute.getStore(), usage }, fn), usage };
}

export function withRule<T>(ruleId: string, fn: () => T): T {
  return compute.run({ ...compute.getStore(), rule: ruleId }, fn);
}

function addUsage(usage: CounterUsage<UsageExample>, used: number, limited: boolean) {
  usage.total += used;
  usage.max = Math.max(usage.max, used);
  if (limited) usage.hits++;
}

function compare(left: UsageExample, right: UsageExample) {
  return right.used - left.used || Number(right.limited) - Number(left.limited);
}

function keepExample<T extends UsageExample>(examples: T[], entry: T, sameTarget: (item: T) => boolean) {
  if (examples.length === exampleLimit && compare(entry, examples[exampleLimit - 1]) >= 0) return;
  const previous = examples.findIndex(sameTarget);
  if (previous >= 0) {
    if (compare(entry, examples[previous]) >= 0) return;
    examples.splice(previous, 1);
  }
  const index = examples.findIndex(item => compare(entry, item) < 0);
  if (index === -1) examples.push(entry);
  else examples.splice(index, 0, entry);
  if (examples.length > exampleLimit) examples.pop();
}

function addRule(usage: CounterUsage<RuleUsage>, rule: string | undefined, used: number, limited: boolean) {
  addUsage(usage, used, limited);
  if (rule !== undefined) keepExample(usage.expensive, { rule, used, limited }, entry => entry.rule === rule);
}

/** Один вызов на завершённый обход выражения. Без замера статистика не создаётся. */
export function conditionMeasurement() {
  const context = compute.getStore();
  if (!context?.usage) return;
  const { usage, rule } = context;
  return (nodes: number, work: number, depth: number, diagnostics: readonly { conditionLimit?: ConditionLimit }[]) => {
    addRule(usage['condition-nodes'], rule, nodes, diagnostics.some(d => d.conditionLimit?.kind === 'nodes'));
    addRule(usage['condition-work'], rule, work, diagnostics.some(d => d.conditionLimit?.kind === 'work'));
    addRule(usage['condition-depth'], rule, depth, diagnostics.some(d => d.conditionLimit?.kind === 'depth'));
  };
}

export function recordOutcome(entry: OutcomeUsage): void {
  const usage = compute.getStore()?.usage?.['outcome-work'];
  if (!usage) return;
  const { operation, state, outcome, used, limited } = entry;
  addUsage(usage, used, limited);
  keepExample(usage.expensive, { operation, state, outcome, used, limited },
    item => item.operation === operation && item.state === state && item.outcome === outcome);
}
