import { createSimulator } from './trace.mjs';
import { transitionAlternatives } from './mutation-operators.mjs';
import { timingFailures } from './timing.mjs';

// Только такие расхождения с исходной успешной трассой свидетельствуют
// о том, что изменённое состояние повлияло на проверяемое поведение.
const observable = new Set([
  ...timingFailures,
  'STATE_MISMATCH', 'TRANSITION_FORBIDDEN', 'TRANSITION_AMBIGUOUS',
  'PRECONDITION_FAILED', 'POSTCONDITION_FAILED', 'INVARIANT_FAILED',
  'CALL_FORBIDDEN', 'CALL_COUNT',
]);

export function sensitivityOutcome(replay) {
  if (replay.scenario.status === 'passed') return 'survived';
  return replay.scenario.status === 'invalid' && observable.has(replay.diagnostics[0]?.code)
    ? 'detected' : 'inconclusive';
}

/**
 * Одна контролируемая подмена целевого состояния на правило.
 * Знаменатель включает даже непокрытые правила. Полный IR не клонируется:
 * симулятор читает остальные записи, а изменяемая заменяется копией.
 */
export function assessSensitivity(ir, scenarios = [], { budget = 1000 } = {}) {
  if (!Number.isSafeInteger(budget) || budget < 0) throw new RangeError('Некорректный лимит повторов');
  const results = [];
  let detected = 0, survived = 0, untested = 0, replays = 0, truncated = false;
  const evidence = new Map(), alternatives = ir && transitionAlternatives(ir);
  let simulator;
  for (const scenario of scenarios ?? []) {
    if (scenario.status !== 'passed') continue;
    for (const id of new Set(scenario.hits?.transitions)) {
      if (!evidence.has(id)) evidence.set(id, []);
      evidence.get(id).push(scenario);
    }
  }

  for (const rule of ir?.rules ?? []) {
    if (rule.kind !== 'transition') continue;
    const [from, to] = rule.args;
    const { alternate, valid } = alternatives(rule.args);
    const item = { rule: rule.id, source: rule.source, from, to, alternate, scenarios: [] };
    const candidates = evidence.get(rule.id) ?? [];
    if (!candidates.length) item.reason = 'uncovered';
    else if (!alternate || !valid) item.reason = 'no-alternative';
    else {
      const replacement = { ...rule, args: [from, alternate, ...rule.args.slice(2)] };
      const change = { rule, replacement };
      for (const scenario of candidates) {
        if (replays >= budget) {
          item.reason = 'budget';
          truncated = true;
          break;
        }
        replays++;
        simulator ??= createSimulator(ir);
        const replay = simulator.run(scenario, undefined, undefined, change);
        const code = replay.diagnostics[0]?.code;
        item.scenarios.push({ id: scenario.id, status: replay.scenario.status, code });
        const outcome = sensitivityOutcome(replay);
        if (outcome === 'detected') {
          delete item.reason;
          item.status = 'detected';
          break;
        }
        if (outcome === 'inconclusive') item.reason = outcome;
      }
    }
    if (item.status === 'detected') detected++;
    else if (item.reason) { untested++; item.status = 'untested'; }
    else { survived++; item.status = 'survived'; }
    results.push(item);
  }
  const total = results.length;
  const status = !total || !replays ? 'not-evaluated' : untested ? 'partial' : 'evaluated';
  return { status, total, detected, survived, untested, replays, budget, truncated,
    percent: total && replays ? 100 * detected / total : null, results };
}
