import { timingPolicy } from './timing.mjs';
import type { Diagnostic, Rule, Spec, SpecType } from './model.mjs';
import type { Scenario } from './scenario-model.mjs';

export const metrics = [
  'operations', 'outcomes', 'transitions', 'states', 'calls', 'flows', 'conditions', 'branches',
] as const;

export type Metric = typeof metrics[number];
export type Thresholds = Partial<Record<Metric, number>>;
export type Hits = Record<Metric, string[]>;
export interface MetricCoverage {
  total: number;
  covered: number;
  percent: number | null;
  missing: string[];
  evidence: Record<string, string[]>;
}
export type Coverage = { status: 'not-evaluated' } | ({ status: 'evaluated' } & Record<Metric, MetricCoverage>);

export function byMetric<T>(create: (name: Metric) => T): Record<Metric, T> {
  // Каждая метрика из единого списка получает собственный набор значений.
  return Object.fromEntries(metrics.map(name => [name, create(name)])) as Record<Metric, T>;
}

const optionPositions = new Map([
  ['call', 2], ['transition', 3], ['flow', 4], ['derive', 5], ['inputFlow', 3], ['returnFlow', 3],
]);
const ruleMetrics = new Map<string, Metric>([
  ['call', 'calls'], ['transition', 'transitions'], ['flow', 'flows'], ['derive', 'flows'],
  ['inputFlow', 'flows'], ['returnFlow', 'flows'],
]);
const conditional = new Set([
  'reads', 'writes', 'creates', 'invalidates', 'consumes', 'acquires', 'releases', 'exclusive',
  'atomic', 'emits', 'handles', 'trigger', 'authorizedBy', 'forbids', 'finally', 'waitsFor', 'compensates',
]);

export function predicate({ kind, args }: Rule): unknown {
  if (['requires', 'ensures', 'invariant'].includes(kind)) return args[0];
  const i = optionPositions.get(kind);
  if (i !== undefined) return args[i + 1] === undefined ? args[i]?.when : args[i + 1];
  if (conditional.has(kind)) return args[1];
}

export const hasBranches = (rule: Rule) => !['ensures', 'invariant'].includes(rule.kind);
export const outcomeId = (operation: string, type: string) => operation + ' -> ' + type;
export const branchId = (rule: Rule, value: boolean) => rule.id + ' = ' + value;

function obligations(ir: Spec, scenarios: readonly Scenario[]) {
  const goals = byMetric(() => new Set<string>());
  const timed = new Set<string>();
  for (const { steps = [] } of scenarios) {
    const aliases = new Map<string, string>();
    for (const step of steps) {
      if (step.action === 'call') aliases.set(step.alias, ir.operationAliases?.[step.op] ?? step.op);
      if (step.action === 'timing') {
        const op = aliases.get(step.alias);
        if (op !== undefined) timed.add(op);
      }
    }
  }
  for (const op of ir.operations) {
    goals.operations.add(op.id);
    for (const type of op.returns) goals.outcomes.add(outcomeId(op.id, type));
  }
  let protocols: Map<string, SpecType> | undefined;
  for (const rule of ir.rules) {
    if (rule.kind === 'protocol') {
      protocols ??= new Map(ir.types.map(t => [t.id, t]));
      const protocol = protocols.get(rule.owner);
      for (const state of protocol?.members ?? []) goals.states.add(state);
    }
    const metric = ruleMetrics.get(rule.kind);
    if (metric) goals[metric].add(rule.id);
    if (timingPolicy(rule.kind) && (typeof rule.args[0] !== 'number' || timed.has(rule.owner))) {
      goals.conditions.add(rule.id);
    }
    if (predicate(rule) !== undefined) {
      goals.conditions.add(rule.id);
      if (hasBranches(rule)) {
        for (const value of [true, false]) goals.branches.add(branchId(rule, value));
      }
    }
  }
  return goals;
}

export function measure(ir: Spec | null | undefined, scenarios: readonly Scenario[], thresholds: Thresholds,
    diagnostics: Diagnostic[], requested = true): Coverage {
  const fail = (code: string, message: string) => diagnostics.push({ code, message, severity: 'error' });
  for (const [name, limit] of Object.entries(thresholds)) {
    if (!metrics.some(metric => metric === name) || !Number.isFinite(limit) || limit < 0 || limit > 100) {
      fail('THRESHOLD_INVALID', 'Недопустимый порог ' + name + '=' + limit);
    }
  }
  if (!ir || !requested || !scenarios.length) {
    if (Object.keys(thresholds).length) fail('COVERAGE_MISSING', 'Порог требует TypeSpec и сценариев');
    return { status: 'not-evaluated' };
  }

  const goals = obligations(ir, scenarios);
  const coverage = byMetric(name => {
    const evidence = new Map<string, Set<string>>(), missing: string[] = [];
    for (const s of scenarios) {
      if (s.status !== 'passed' && s.status !== 'negative') continue;
      for (const id of s.hits?.[name] ?? []) {
        if (!goals[name].has(id)) continue;
        if (!evidence.has(id)) evidence.set(id, new Set());
        evidence.get(id)!.add(s.id);
      }
    }
    for (const id of goals[name]) if (!evidence.has(id)) missing.push(id);
    const total = goals[name].size, covered = evidence.size;
    const percent = total ? (100 * covered) / total : null;
    if (Object.hasOwn(thresholds, name)) {
      if (percent === null) fail('COVERAGE_EMPTY', 'Нет требований для порога ' + name);
      else if (percent < thresholds[name]!) {
        fail('COVERAGE_LOW', name + ' ' + covered + '/' + total + ' меньше ' + thresholds[name] + '%');
      }
    }
    return { total, covered, percent, missing,
      evidence: Object.fromEntries([...evidence].map(([key, ids]) => [key, [...ids]])) };
  });
  return { status: 'evaluated', ...coverage };
}
