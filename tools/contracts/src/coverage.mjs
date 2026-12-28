import { timingPolicy } from './timing.mjs';

export const metrics = [
  'operations', 'outcomes', 'transitions', 'states', 'calls', 'flows', 'conditions', 'branches',
];

export function predicate(rule) {
  const { kind, args } = rule;
  if (['requires', 'ensures', 'invariant'].includes(kind)) return args[0];
  const i = { call: 2, transition: 3, flow: 4, derive: 5, inputFlow: 3, returnFlow: 3 }[kind];
  if (i !== undefined) return args[i + 1] ?? args[i]?.when;
  if (['reads', 'writes', 'creates', 'invalidates', 'consumes', 'acquires', 'releases', 'exclusive',
    'atomic', 'emits', 'handles', 'trigger', 'authorizedBy', 'forbids', 'finally', 'waitsFor',
    'compensates'].includes(kind)) return args[1];
}

export const hasBranches = rule => !['ensures', 'invariant'].includes(rule.kind);
export const outcomeId = (operation, type) => operation + ' -> ' + type;
export const branchId = (rule, value) => rule.id + ' = ' + value;

function obligations(ir, scenarios) {
  const byMetric = Object.fromEntries(metrics.map(name => [name, new Set()]));
  const timed = new Set();
  for (const { steps = [] } of scenarios) {
    const aliases = new Map();
    for (const step of steps) {
      if (step.action === 'call') aliases.set(step.alias, ir.operationAliases?.[step.op] ?? step.op);
      if (step.action === 'timing') timed.add(aliases.get(step.alias));
    }
  }
  for (const op of ir.operations) {
    byMetric.operations.add(op.id);
    for (const type of op.returns) byMetric.outcomes.add(outcomeId(op.id, type));
  }
  let protocols;
  for (const rule of ir.rules) {
    if (rule.kind === 'protocol') {
      protocols ??= new Map(ir.types.map(t => [t.id, t]));
      const protocol = protocols.get(rule.owner);
      for (const state of protocol?.members ?? []) byMetric.states.add(state);
    }
    const metric = { call: 'calls', transition: 'transitions', flow: 'flows', derive: 'flows', inputFlow: 'flows', returnFlow: 'flows' }[rule.kind];
    if (metric) byMetric[metric].add(rule.id);
    if (timingPolicy(rule.kind) && (typeof rule.args[0] !== 'number' || timed.has(rule.owner))) {
      byMetric.conditions.add(rule.id);
    }
    if (predicate(rule) !== undefined) {
      byMetric.conditions.add(rule.id);
      if (hasBranches(rule)) {
        for (const value of [true, false]) byMetric.branches.add(branchId(rule, value));
      }
    }
  }
  return byMetric;
}

export function measure(ir, scenarios, thresholds, diagnostics, requested = true) {
  const fail = (code, message) => diagnostics.push({ code, message, severity: 'error' });
  for (const [name, limit] of Object.entries(thresholds)) {
    if (!metrics.includes(name) || !Number.isFinite(limit) || limit < 0 || limit > 100) {
      fail('THRESHOLD_INVALID', 'Недопустимый порог ' + name + '=' + limit);
    }
  }
  if (!ir || !requested || !scenarios.length) {
    if (Object.keys(thresholds).length) fail('COVERAGE_MISSING', 'Порог требует TypeSpec и сценариев');
    return { status: 'not-evaluated' };
  }

  const coverage = { status: 'evaluated' };
  const goals = obligations(ir, scenarios);
  for (const name of metrics) {
    const evidence = new Map(), missing = [];
    for (const s of scenarios) {
      if (s.status !== 'passed' && s.status !== 'negative') continue;
      for (const id of s.hits?.[name] ?? []) {
        if (!goals[name].has(id)) continue;
        if (!evidence.has(id)) evidence.set(id, new Set());
        evidence.get(id).add(s.id);
      }
    }
    for (const id of goals[name]) if (!evidence.has(id)) missing.push(id);
    const total = goals[name].size, covered = evidence.size;
    const percent = total ? (100 * covered) / total : null;
    coverage[name] = { total, covered, percent, missing,
      evidence: Object.fromEntries([...evidence].map(([key, ids]) => [key, [...ids]])) };
    if (Object.hasOwn(thresholds, name)) {
      if (!total) fail('COVERAGE_EMPTY', 'Нет требований для порога ' + name);
      else if (percent < thresholds[name]) {
        fail('COVERAGE_LOW', name + ' ' + covered + '/' + total + ' меньше ' + thresholds[name] + '%');
      }
    }
  }
  return coverage;
}
