import { simulate } from './trace.mjs';

// Только такие расхождения с исходной успешной трассой свидетельствуют
// о том, что изменённое состояние повлияло на проверяемое поведение.
const observable = new Set([
  'STATE_MISMATCH', 'TRANSITION_FORBIDDEN', 'TRANSITION_AMBIGUOUS',
  'PRECONDITION_FAILED', 'POSTCONDITION_FAILED', 'INVARIANT_FAILED',
  'CALL_FORBIDDEN', 'CALL_COUNT',
]);

/**
 * Одна контролируемая подмена целевого состояния на правило.
 * Знаменатель включает даже непокрытые правила. Полный IR не клонируется:
 * симулятор читает остальные записи, а изменяемая заменяется копией.
 */
export function assessSensitivity(ir, scenarios = [], { budget = 1000 } = {}) {
  if (!Number.isSafeInteger(budget) || budget < 0) throw new RangeError('Некорректный лимит повторов');
  const results = [];
  let detected = 0, survived = 0, untested = 0, replays = 0, truncated = false;
  const evidence = new Map(), types = new Map((ir?.types ?? []).map(t => [t.id, t]));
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
    const protocol = from.slice(0, from.lastIndexOf('.'));
    const members = types.get(protocol)?.members ?? [];
    const alternate = from !== to ? from : members.find(m => m !== to);
    const item = { rule: rule.id, source: rule.source, from, to, alternate, scenarios: [] };
    const candidates = evidence.get(rule.id) ?? [];
    if (!candidates.length) item.reason = 'uncovered';
    else if (!alternate || !members.includes(alternate) || !members.includes(to)) item.reason = 'no-alternative';
    else {
      const replacement = { ...rule, args: [from, alternate, ...rule.args.slice(2)] };
      const mutated = { ...ir, rules: ir.rules.map(r => r === rule ? replacement : r) };
      for (const scenario of candidates) {
        if (replays >= budget) {
          item.reason = 'budget';
          truncated = true;
          break;
        }
        replays++;
        const replay = simulate(mutated, scenario);
        const code = replay.diagnostics[0]?.code;
        item.scenarios.push({ id: scenario.id, status: replay.scenario.status, code });
        if (replay.scenario.status === 'invalid' && observable.has(code)) {
          delete item.reason;
          item.status = 'detected';
          break;
        }
        if (replay.scenario.status !== 'passed') item.reason = 'inconclusive';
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
