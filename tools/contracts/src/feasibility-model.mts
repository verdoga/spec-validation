import type { Diagnostic, SourceLocation } from './model.mjs';
import type { FeasibilityDiagnosis, FeasibilityUnknownSummary } from './feasibility-diagnosis.mjs';

export interface FeasibilityRule {
  id: string;
  source: SourceLocation;
}

export interface FeasibilityConditionObservation {
  phase: 'prepare' | 'state' | 'argument' | 'receiver' | 'result' | 'snapshot-before' | 'snapshot-after' |
    'before' | 'guard' | 'after' | 'obligation';
  verdict: 'false' | 'unknown' | 'invalid' | 'overlapping-guards' | 'missing-transition' |
    'scope-unavailable' | 'obligation-required' | 'snapshot-changed';
  rule: FeasibilityRule & { kind: string };
  condition?: { argument: number; member?: string; expressionPath?: string };
  alternative?: string;
  protocol?: string;
  from?: string;
  to?: string;
  otherRule?: FeasibilityRule & { kind: string };
}

export interface FeasibilityConditionObservations {
  entries: FeasibilityConditionObservation[];
  truncated?: true;
}

export interface FeasibilityState {
  protocol: string;
  state: string;
  reason: 'declared-forbidden' | 'conditions-exclude-outcome' | 'conflicting-outcome';
  rules: FeasibilityRule[];
}

export interface FeasibilityWitness {
  arg: Record<string, unknown>;
  receiver?: unknown;
  result: { type: string; value?: unknown };
  states?: Record<string, string>;
  afterStates?: Record<string, string>;
  guards?: FeasibilityRule[];
  snapshot?: { type: string; old: unknown; new: unknown };
}

export type FeasibilityReason = 'witness' | 'postcondition-excludes-outcome' | 'conditions-exclude-outcome' |
  'all-states-exclude-outcome' | 'no-witness' | 'missing-transition' | 'conflicting-outcome' |
  'invalid-condition' | 'invalid-model' | 'condition-unknown' | 'additional-obligations' | 'no-values' | 'limit';

export interface FeasibilityOutcome {
  operation: string;
  outcome: string;
  error: boolean;
  status: 'possible' | 'impossible' | 'unknown';
  reason: FeasibilityReason;
  rules?: FeasibilityRule[];
  states?: FeasibilityState[];
  witness?: FeasibilityWitness;
  conditionObservations?: FeasibilityConditionObservations;
  diagnosis?: FeasibilityDiagnosis;
}

export interface FeasibilityReport {
  status: 'evaluated' | 'partial' | 'not-evaluated';
  reason?: 'empty' | 'limit' | 'unresolved-outcomes';
  total: number;
  possible: number;
  impossible: number;
  unknown: number;
  results: FeasibilityOutcome[];
  diagnostics: Diagnostic[];
  examplesTruncated?: true;
  conditionObservationsTruncated?: true;
  unknownSummary?: FeasibilityUnknownSummary;
  diagnosesTruncated?: true;
}
