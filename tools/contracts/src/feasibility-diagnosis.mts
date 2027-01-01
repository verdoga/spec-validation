import type { ComputeLimits } from './compute-limits.mjs';
import { maxCollectionCells } from './collections.mjs';
import { exactOperatorCaps } from './exact.mjs';
import { activeDepthLimit, functionParameterLimit } from './expression-check.mjs';
import { conditionEvaluationCaps, type ConditionEvaluation } from './expression-run.mjs';
import { valueBudgetCaps } from './expression-values.mjs';
import { basicSampleCaps } from './exploration-values.mjs';
import type { FeasibilityOutcome, FeasibilityReason } from './feasibility-model.mjs';
import type { ConditionLimit } from './model.mjs';
import { proofCaps } from './outcome-conditions.mjs';
import { stringProbeLength } from './string-domain.mjs';
import { stringOperatorCaps } from './string-ops.mjs';
import { normalizationCaps } from './trace-types.mjs';

export const feasibilityCaps = {
  globalWork: 4_000_000, rules: 256, parameters: 64, protocols: 12, states: 64, outcomes: 96,
  operationSearch: 12_000, outcomeSearch: 2200, attempts: 192,
  hintPaths: 96, hintValues: 24, argumentSamples: 24, transfers: 16,
  fixtureWork: 1024, fixtureDepth: 20, fixtureSize: 16_384, fixtureItems: 32,
  fixtureString: 1024, fixturePattern: 512, fixtureScalarChain: 48, candidateWork: 24_000,
  transferWork: 64, transferString: 1024,
} as const;

const caps = feasibilityCaps;
type LimitSetting = number | keyof ComputeLimits | readonly [keyof ComputeLimits, number] | null;
const limitSettings = {
  'global-work': caps.globalWork,
  'operation-work': 'outcome-work',
  'operation-rules': caps.rules,
  'operation-parameters': caps.parameters,
  'operation-protocols': caps.protocols,
  'operation-outcomes': caps.outcomes,
  'protocol-states': caps.states,
  'operation-search-work': ['outcome-work', caps.operationSearch],
  'outcome-search-work': ['outcome-work', caps.outcomeSearch],
  'candidate-combinations': caps.attempts,
  'proof-depth': proofCaps.depth,
  'proof-type-index-work': proofCaps.nestedTypeIndexWork,
  'condition-nodes': 'condition-nodes',
  'condition-work': 'condition-work',
  'condition-depth': 'condition-depth',
  'condition-active-depth': activeDepthLimit,
  'condition-function-parameters': functionParameterLimit,
  'condition-evaluation-work': valueBudgetCaps.work,
  'condition-evaluation-text-work': conditionEvaluationCaps.textWork,
  'condition-evaluation-depth': conditionEvaluationCaps.depth,
  'condition-evaluation-calls': conditionEvaluationCaps.calls,
  'condition-evaluation-observations': null,
  'condition-evaluation-journal': conditionEvaluationCaps.journalEntries,
  'condition-evaluation-string-units': stringOperatorCaps.units,
  'condition-evaluation-string-items': stringOperatorCaps.items,
  'condition-evaluation-range-items': maxCollectionCells,
  'condition-evaluation-cartesian-cells': maxCollectionCells,
  'condition-evaluation-exact-digits': exactOperatorCaps.digits,
  'condition-evaluation-exact-scale': exactOperatorCaps.scale,
  'value-depth': valueBudgetCaps.depth,
  'value-string-length': valueBudgetCaps.string,
  'value-expanded-size': valueBudgetCaps.expandedSize,
  'value-key-units': valueBudgetCaps.keyUnits,
  'candidate-value-work': caps.candidateWork,
  'context-value-work': valueBudgetCaps.work,
  'normalization-work': normalizationCaps.work,
  'normalization-depth': normalizationCaps.depth,
  'pattern-test': null,
  'pattern-search': null,
  'sample-hint-paths': caps.hintPaths,
  'sample-hint-values': caps.hintValues,
  'sample-arguments': caps.argumentSamples,
  'sample-transfers': caps.transfers,
  'fixture-work': caps.fixtureWork,
  'fixture-depth': caps.fixtureDepth,
  'fixture-size': caps.fixtureSize,
  'fixture-items': caps.fixtureItems,
  'fixture-string': caps.fixtureString,
  'fixture-pattern': caps.fixturePattern,
  'fixture-scalar-chain': caps.fixtureScalarChain,
  'expanded-sample-field-work': basicSampleCaps.work,
  'expanded-sample-depth': basicSampleCaps.depth,
  'expanded-sample-size': basicSampleCaps.size,
  'expanded-sample-string': stringProbeLength,
  'expanded-sample-values': basicSampleCaps.values,
  'expanded-sample-combinations': basicSampleCaps.combinations,
  'transfer-field-work': caps.transferWork,
  'transfer-string': caps.transferString,
} as const satisfies Record<string, LimitSetting>;

export type FeasibilityLimitCode = keyof typeof limitSettings;

export function feasibilityLimitThreshold(code: FeasibilityLimitCode, compute: ComputeLimits) {
  const setting: LimitSetting = limitSettings[code];
  return typeof setting === 'number' ? setting : typeof setting === 'string' ? compute[setting]
    : setting ? Math.min(compute[setting[0]], setting[1]) : undefined;
}

export type FeasibilityLimitPhase = 'prepare' | 'outcome' | 'postcondition-proof' | 'outcome-proof' | 'state-proof' |
  'state' | 'sample-hints' | 'sample-arguments' | 'sample-result' | 'sample-snapshot-before' | 'sample-snapshot-after' |
  'search' | 'transfer' | 'argument' | 'receiver' | 'result' | 'snapshot-before' | 'snapshot-after' | 'before' | 'guard' | 'after' | 'obligation';
export type FeasibilityLimit = { code: FeasibilityLimitCode; phase: FeasibilityLimitPhase };
export type ReportLimit = (code: FeasibilityLimitCode, phase: FeasibilityLimitPhase, observationThreshold?: number) => void;
export type FeasibilityDiagnosisCategory = 'resource-limit' | 'incomplete-context' | 'invalid-contract' |
  'potential-conflict' | 'no-example';
export interface FeasibilityDiagnosis {
  category: FeasibilityDiagnosisCategory;
  limits?: FeasibilityLimit[];
  rejectedCandidates?: number;
}

export interface FeasibilityUnknownSummary {
  counts: Record<FeasibilityDiagnosisCategory, number>;
  limits: (FeasibilityLimit & { outcomes: number; threshold?: number; option?: keyof ComputeLimits })[];
}

const key = ({ phase, code }: FeasibilityLimit) => phase + ':' + code;
const observationCode = 'condition-evaluation-observations';
const observationThresholds = new WeakMap<FeasibilityLimit, Set<number>>();

export function conditionCheckLimit({ kind, threshold }: ConditionLimit): FeasibilityLimitCode | undefined {
  if (kind === 'nodes') return 'condition-nodes';
  if (kind === 'work') return 'condition-work';
  if (kind === 'depth') return threshold === limitSettings['condition-active-depth'] ? 'condition-active-depth' : 'condition-depth';
  if (kind === 'parameters') return 'condition-function-parameters';
}

export function* evaluationLimits(evaluation: ConditionEvaluation): Iterable<FeasibilityLimitCode> {
  if (evaluation.conditionLimit) {
    const code = conditionCheckLimit(evaluation.conditionLimit);
    if (code) yield code;
  }
  for (const limit of evaluation.limits ?? []) {
    if (limit === 'evaluation-depth' || limit === 'evaluation-calls' || limit === 'evaluation-observations' || limit === 'evaluation-journal') {
      yield `condition-${limit}`;
    }
    else if (limit === 'value-depth' || limit === 'value-string-length' || limit === 'value-expanded-size' || limit === 'value-key-units') yield limit;
    else yield `condition-evaluation-${limit}`;
  }
}

export function feasibilityDiagnosis() {
  const limits = new Map<string, FeasibilityLimit>();
  let rejected = 0, incomplete = false, invalid = false;
  const limit: ReportLimit = (code, phase, observationThreshold) => {
    const id = phase + ':' + code;
    let entry = limits.get(id);
    if (!entry) limits.set(id, entry = { code, phase });
    // Сведения о пороге нужны сводке. Запись отдельного исхода остаётся парой код–фаза.
    if (code === observationCode && observationThreshold !== undefined) {
      let thresholds = observationThresholds.get(entry);
      if (!thresholds) observationThresholds.set(entry, thresholds = new Set());
      thresholds.add(observationThreshold);
    }
  };
  function finish(reason: FeasibilityReason): FeasibilityDiagnosis {
    const category: FeasibilityDiagnosisCategory = limits.size ? 'resource-limit'
      : invalid || reason === 'invalid-condition' || reason === 'invalid-model' || reason === 'conflicting-outcome' ? 'invalid-contract'
      : incomplete || reason === 'condition-unknown' || reason === 'additional-obligations' || reason === 'missing-transition'
        ? 'incomplete-context'
      : rejected ? 'potential-conflict' : 'no-example';
    return { category, ...(limits.size && { limits: [...limits.values()] }),
      ...(rejected && { rejectedCandidates: rejected }) };
  }
  return { limit, finish, reject: () => { rejected++; },
    incomplete: () => { incomplete = true; }, invalid: () => { invalid = true; } };
}

export function feasibilityDiagnosisOutput(compute: ComputeLimits) {
  const counts: FeasibilityUnknownSummary['counts'] =
    { 'resource-limit': 0, 'incomplete-context': 0, 'invalid-contract': 0, 'potential-conflict': 0, 'no-example': 0 };
  const totals = new Map<string, FeasibilityUnknownSummary['limits'][number]>();
  const pending: { row: FeasibilityOutcome; diagnosis: FeasibilityDiagnosis }[] = [];
  function count(diagnosis: FeasibilityDiagnosis) {
    counts[diagnosis.category]++;
    for (const limit of diagnosis.limits ?? []) {
      const observed = observationThresholds.get(limit);
      if (observed) {
        for (const threshold of observed) {
          const option = compute['condition-work'] === threshold ? 'condition-work' : undefined;
          add(limit, threshold, option, key(limit) + ':' + threshold);
        }
        continue;
      }
      const setting: LimitSetting = limitSettings[limit.code];
      const threshold = feasibilityLimitThreshold(limit.code, compute);
      const option = typeof setting === 'string' ? setting : setting && typeof setting !== 'number' && compute[setting[0]] < setting[1]
        ? setting[0] : undefined;
      add(limit, threshold, option);
    }
  }
  function add(limit: FeasibilityLimit, threshold?: number, option?: keyof ComputeLimits, id = key(limit)) {
    const existing = totals.get(id);
    if (existing) existing.outcomes++;
    else totals.set(id, { ...limit, outcomes: 1, ...(threshold !== undefined && { threshold }), ...(option && { option }) });
  }
  function finish(remaining: number) {
    const summary = { counts, limits: [...totals.values()] };
    remaining = Math.max(0, remaining - JSON.stringify(summary).length - 64);
    let truncated = false;
    for (const { row, diagnosis } of pending) {
      const size = JSON.stringify(diagnosis).length + ',"diagnosis":'.length;
      if (size > remaining) { truncated = true; continue; }
      remaining -= size;
      row.diagnosis = diagnosis;
    }
    return { summary, remaining, truncated };
  }
  return { count, keep: (row: FeasibilityOutcome, diagnosis: FeasibilityDiagnosis) => pending.push({ row, diagnosis }), finish };
}
