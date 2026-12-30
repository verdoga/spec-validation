import { predicatePosition } from './rule-predicate.mjs';
import type { FeasibilityConditionObservation, FeasibilityConditionObservations, FeasibilityOutcome } from './feasibility-model.mjs';
import type { Rule } from './model.mjs';

type Observation = Omit<FeasibilityConditionObservation, 'rule' | 'condition' | 'otherRule'> & {
  rule: Rule;
  expressionPath?: string;
  otherRule?: Rule;
};

export type ObserveCondition = (observation: Observation | { truncated: true }) => void;

const reference = ({ id, kind, source: { file, line, column } }: Rule) => ({ id, kind, source: { file, line, column } });

const maxEntries = 16;

export function conditionObservations() {
  const entries = new Map<string, FeasibilityConditionObservation>();
  let full = false;
  let remaining = 8_192, truncated: true | undefined;
  const observe: ObserveCondition = observation => {
    if ('truncated' in observation) { truncated = true; return; }
    if (full) return;
    const { rule, expressionPath, otherRule, ...detail } = observation;
    const position = expressionPath === undefined ? undefined : predicatePosition(rule.kind, rule.args);
    const entry: FeasibilityConditionObservation = { ...detail, rule: reference(rule),
      ...(position && { condition: { argument: position[0],
        ...(position[1] !== undefined && { member: position[1] }), expressionPath } }),
      ...(otherRule && { otherRule: reference(otherRule) }) };
    const key = JSON.stringify(entry);
    if (entries.has(key)) return;
    if (entries.size === maxEntries || key.length + 1 > remaining) {
      full = true;
      truncated = true;
      return;
    }
    remaining -= key.length + 1;
    entries.set(key, entry);
  };
  const finish = (): FeasibilityConditionObservations | undefined => {
    if (entries.size || truncated) return { entries: [...entries.values()], ...(truncated && { truncated }) };
  };
  return { observe, finish };
}

interface Pending {
  row: FeasibilityOutcome;
  entries: { value: FeasibilityConditionObservation; size: number }[];
  truncated?: true;
  dropped?: true;
}

export function conditionObservationOutput(limit: number) {
  const pending: Pending[] = [], withExtraEntries: Pending[] = [];
  // Резервируем место и для признака усечения, который может понадобиться при выводе.
  const overhead = ',"conditionObservations":{"entries":[],"truncated":true}'.length;
  let space = limit, truncated = false;

  function add(row: FeasibilityOutcome, detail?: FeasibilityConditionObservations) {
    if (!detail) return;
    const entries = detail.entries.map(value => ({ value, size: JSON.stringify(value).length }));
    const firstSize = overhead + (entries[0]?.size ?? 0);
    while (space < firstSize && withExtraEntries.length) {
      const last = withExtraEntries.at(-1)!;
      space += last.entries.pop()!.size + 1;
      last.dropped = true;
      truncated = true;
      if (last.entries.length === 1) withExtraEntries.pop();
    }
    if (firstSize > space) { truncated = true; return; }

    const item: Pending = { row, entries: entries.slice(0, 1), truncated: detail.truncated };
    space -= firstSize;
    pending.push(item);
    for (const entry of entries.slice(1)) {
      if (entry.size + 1 > space) {
        item.dropped = true;
        truncated = true;
        break;
      }
      item.entries.push(entry);
      space -= entry.size + 1;
    }
    if (item.entries.length > 1) withExtraEntries.push(item);
  }

  function finish(remaining: number) {
    // Сначала выделяем место первому наблюдению каждого исхода.
    for (const { row, entries, truncated: local, dropped } of pending) {
      const first = entries[0], size = overhead + (first?.size ?? 0);
      if (size > remaining) { truncated = true; continue; }
      remaining -= size;
      row.conditionObservations = { entries: first ? [first.value] : [],
        ...((local || dropped || entries.length > 1) && { truncated: true }) };
    }
    for (let i = 1; i < maxEntries; i++) {
      for (const { row, entries, truncated: local, dropped } of pending) {
        const detail = row.conditionObservations, entry = entries[i];
        if (!entry || detail?.entries.length !== i) continue;
        const size = entry.size + 1;
        if (size > remaining) { truncated = true; continue; }
        remaining -= size;
        detail.entries.push(entry.value);
        if (i + 1 === entries.length && !local && !dropped) delete detail.truncated;
      }
    }
    return truncated;
  }

  return { add, finish };
}
