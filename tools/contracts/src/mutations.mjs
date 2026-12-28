import { createSimulator } from './trace.mjs';
import { mutationKinds, plans } from './mutation-operators.mjs';
import { timingFailures } from './timing.mjs';

export { mutationKinds };

// Проверяем причину отказа. Ошибки синтаксиса, неизвестная привязка
// или отсутствие наблюдения не служат свидетельством обнаружения ошибки.
const observations = {
  transitionTarget: new Set(['STATE_MISMATCH', 'TRANSITION_FORBIDDEN', 'TRANSITION_AMBIGUOUS',
    ...timingFailures,
    'PRECONDITION_FAILED', 'POSTCONDITION_FAILED', 'INVARIANT_FAILED', 'CALL_FORBIDDEN',
    'CALL_COUNT', 'FLOW_ORIGIN', 'RESOURCE_REUSED', 'WAIT_REQUIRED', 'FINALLY_MISSING']),
  invertCondition: new Set(['PRECONDITION_FAILED', 'POSTCONDITION_FAILED', 'INVARIANT_FAILED',
    'TRANSITION_FORBIDDEN', 'CALL_FORBIDDEN', 'CALL_COUNT', 'FLOW_ORIGIN', 'RESOURCE_REUSED',
    'WAIT_REQUIRED', 'FINALLY_MISSING']),
  removeCall: new Set(['CALL_FORBIDDEN']),
  changeCount: new Set(['CALL_COUNT']),
  reverseOrder: new Set(['CALL_ORDER']),
  replaceSource: new Set(['FLOW_ORIGIN']),
};

function evidence(scenarios) {
  const index = new Map();
  for (const scenario of scenarios) {
    const metrics = scenario.status === 'passed' ? ['conditions', 'calls', 'counts', 'flows', 'transitions']
      : scenario.status === 'negative' ? ['conditions'] : [];
    for (const metric of metrics) {
      if (!index.has(metric)) index.set(metric, new Map());
      const group = index.get(metric);
      const observed = metric === 'counts' ? [...(scenario.hits?.calls ?? []), ...(scenario.emptyIterations ?? [])]
        : scenario.hits?.[metric] ?? [];
      for (const id of new Set(observed)) {
        if (!group.has(id)) group.set(id, []);
        group.get(id).push(scenario);
      }
    }
  }
  return index;
}

export function mutationOutcome({ kind, rule }, original, replay) {
  const { status, hits } = replay.scenario;
  if (status === original.status) {
    if (kind === 'replaceSource' && !hits.flows.includes(rule.id)) return 'alternative-unobserved';
    return 'survived';
  }
  if (status !== 'invalid') return 'inconclusive';
  const failure = replay.diagnostics[0];
  if (original.status === 'negative') {
    return failure?.code === 'VIOLATION_MISSING' ? 'detected' : 'inconclusive';
  }
  if (!observations[kind].has(failure?.code)) return 'inconclusive';
  // Смена состояния влияет и на более поздние правила. Для инверсии
  // охраны решение об отсутствии перехода может принимать группа правил.
  if (kind === 'transitionTarget' || failure.rule === rule.id ||
      (kind === 'invertCondition' && rule.kind === 'transition' &&
       failure.code === 'TRANSITION_FORBIDDEN')) return 'detected';
  return 'inconclusive';
}

// Для минимизации восстанавливаем наблюдения после первой детекции.
// Инвертируем только покрытые пары и сохраняем порядок правил внутри сценария.
export function individualPlans(ir, scenarios, kinds) {
  const index = evidence(scenarios), rows = new Map();
  for (const plan of plans(ir, [...kinds, 'transitionTarget'])) {
    if (plan.skip) continue;
    for (const scenario of index.get(plan.metric)?.get(plan.rule.id) ?? []) {
      if (!rows.has(scenario)) rows.set(scenario, { mutation: [], sensitivity: [] });
      const row = rows.get(scenario);
      if (kinds.includes(plan.kind)) row.mutation.push(plan);
      if (plan.kind === 'transitionTarget') row.sensitivity.push(plan);
    }
  }
  return rows;
}

function assess(plan, replayScenario, index, limits) {
  const { rule, kind, before, after, skip, metric } = plan;
  const item = { id: kind + ':' + rule.id, kind, rule: rule.id, source: rule.source, owner: rule.owner,
    before, after, scenarios: [] };
  if (skip) return { ...item, status: 'skipped', reason: skip };
  const candidates = index.get(metric)?.get(rule.id);
  if (!candidates?.length) return { ...item, status: 'untested', reason: 'uncovered' };
  let reason, survived = false;
  for (const scenario of candidates) {
    if (limits.replays >= limits.budget) {
      limits.truncated = true;
      return { ...item, status: 'untested', reason: 'budget' };
    }
    limits.replays++;
    const replay = replayScenario(scenario, plan);
    const outcome = mutationOutcome(plan, scenario, replay);
    const { code, source } = replay.diagnostics[0] ?? {};
    item.scenarios.push({ id: scenario.id, status: replay.scenario.status, outcome,
      ...(code && { code, source }) });
    if (outcome === 'detected') return { ...item, status: 'detected' };
    if (outcome === 'survived') survived = true;
    if (outcome === 'inconclusive') reason = outcome;
  }
  if (reason || !survived) return { ...item, status: 'untested', reason: reason ?? 'alternative-unobserved' };
  return { ...item, status: 'survived' };
}

function summarize(items) {
  const counts = { total: 0, detected: 0, survived: 0, untested: 0, skipped: 0, replays: 0 };
  for (const item of items) {
    counts[item.status]++;
    if (item.status !== 'skipped') counts.total++;
    counts.replays += item.scenarios.length;
  }
  const { total, detected, survived, untested } = counts;
  const evaluated = detected + survived > 0;
  return { ...counts, status: !evaluated ? 'not-evaluated' : untested ? 'partial' : 'evaluated',
    percent: evaluated ? 100 * detected / total : null };
}

/** Одно изменение за повтор. Принимает проверенную модель и результаты runScenarios. */
export function assessMutations(ir, scenarios = [], { budget = 1000, kinds = mutationKinds } = {}) {
  if (!Number.isSafeInteger(budget) || budget < 0) throw new RangeError('Некорректный лимит повторов');
  if (!Array.isArray(kinds) || !kinds.length || new Set(kinds).size !== kinds.length ||
      [...kinds].some(k => !mutationKinds.includes(k))) throw new TypeError('Некорректный список мутаций');
  const limits = { budget, replays: 0, truncated: false };
  const index = evidence(scenarios);
  const results = [];
  let simulator;
  const replay = (scenario, plan) => (simulator ??= createSimulator(ir)).run(scenario, undefined, undefined, plan);
  if (ir) for (const plan of plans(ir, kinds)) results.push(assess(plan, replay, index, limits));
  const byKind = Object.fromEntries(mutationKinds.filter(k => kinds.includes(k))
    .map(kind => [kind, summarize(results.filter(r => r.kind === kind))]));
  return { ...summarize(results), budget, truncated: limits.truncated, byKind, results };
}
