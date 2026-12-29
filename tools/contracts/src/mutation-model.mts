import type { Diagnostic, SourceLocation } from './model.mjs';
import type { MutationKind, Skip } from './mutation-operators.mjs';
import type { SimulationStatus } from './scenario-model.mjs';

/** Результат отдельного повтора не всегда даёт определённую оценку подмены. */
export interface ReplayObservation {
  id: string;
  status: SimulationStatus;
  code?: string;
}

export interface ReplaySummary {
  status: 'not-evaluated' | 'partial' | 'evaluated';
  total: number;
  detected: number;
  survived: number;
  untested: number;
  replays: number;
  percent: number | null;
}
interface ReplayLimits {
  budget: number;
  truncated: boolean;
  reason?: 'no-applicable-rules' | 'budget' | 'no-observations';
}

export interface SensitivityResult {
  rule: string;
  source: SourceLocation;
  from: string;
  to: string;
  alternate?: string;
  scenarios: ReplayObservation[];
  status: 'detected' | 'survived' | 'untested';
  reason?: 'uncovered' | 'no-alternative' | 'budget' | 'inconclusive';
}
export interface SensitivityReport extends ReplaySummary, ReplayLimits {
  results: SensitivityResult[];
}

export type MutationOutcome = 'detected' | 'survived' | 'inconclusive' | 'alternative-unobserved';
interface MutationObservation extends ReplayObservation {
  outcome: MutationOutcome;
  source?: Diagnostic['source'];
}
export interface Mutation {
  id: string;
  kind: MutationKind;
  rule: string;
  source: SourceLocation;
  owner: string;
  before: unknown;
  after: unknown;
  scenarios: MutationObservation[];
}
export type MutationResult = Mutation & (
  | { status: 'detected' | 'survived'; reason?: never }
  | { status: 'skipped'; reason: Skip }
  | { status: 'untested'; reason: 'uncovered' | 'budget' | 'inconclusive' | 'alternative-unobserved' }
);
export interface MutationSummary extends ReplaySummary { skipped: number }
export interface MutationReport extends MutationSummary, ReplayLimits {
  byKind: Partial<Record<MutationKind, MutationSummary>>;
  results: MutationResult[];
}
