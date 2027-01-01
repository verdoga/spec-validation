import type { BoundaryPoint } from './boundaries.mjs';
import type { Diagnostic, Operation, Rule, SourceLocation } from './model.mjs';
import type { Trace } from './scenario-model.mjs';

export type Arguments = Record<string, unknown>;
export type Observations = Map<string, Pick<Trace, 'arg' | 'result' | 'receiver'>[]>;
export type Hints = Map<string, Set<unknown>>;
export interface SampleBoundaries {
  points?: readonly Pick<BoundaryPoint, 'operation' | 'path' | 'measure' | 'value' | 'available'>[];
}
export type SampleLimitCode = 'values' | 'value-size' | 'value-depth' | 'no-values' | 'combinations' | 'condition-unknown';
export type SearchLimit = SampleLimitCode | 'depth' | 'budget';
export interface SampleLimit {
  limit: SampleLimitCode;
  operation: string;
  path?: string;
  type?: string;
  source?: SourceLocation;
  reason?: string;
  size?: number;
  rule?: string;
  paths?: string[];
}
export interface Outcome {
  type: string;
  value?: unknown;
}
export interface Action {
  op: Operation;
  owned: Rule[];
  protocols: string[];
  starts: Set<string>;
  expanded?: Set<string>;
  samples?: { args: Arguments[]; receivers: unknown[]; outcomes: Outcome[] };
  unknown?: Diagnostic;
  confirmed?: boolean;
}
export interface Failure {
  outcome: Outcome;
  diagnostic?: Diagnostic;
  origin?: SourceLocation;
  old?: Trace['old'];
}

export type States = Record<string, string>;
export interface WitnessStep {
  operation: string;
  source?: SourceLocation;
  arguments: Arguments;
  receiver?: unknown;
  outcome?: string;
  result?: unknown;
  transitions?: { rule: string; source: SourceLocation; from: string; to: string }[];
  alias?: string;
  parent?: string;
  site?: string;
  links?: { parameter: string; reference: string; targetField?: string }[];
  failed?: string;
  state?: string;
}

/** Префиксы общие для всех продолжений и контрпримеров одного пути. */
export type Path = { length: 0 } | { length: number; previous: Path; step: WitnessStep };
export interface Witness {
  path: Path;
  scenario?: string;
}
