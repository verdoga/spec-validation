import type { Diagnostic, Rule, SourceLocation } from './model.mjs';
import type { ReturnIndex } from './parent-flow.mjs';

/** Направление ребра в отчёте всегда от изменённого элемента к пользователю. */
export interface Dependency {
  source: string;
  target: string;
  graph: 'structural' | 'behavior' | 'data';
  kind: string;
  rule?: string;
  reverse?: boolean;
}

export interface Invocation {
  scenario: string;
  alias: string;
  source?: SourceLocation;
  status: 'passed' | 'negative';
  rejected?: boolean;
  outcome?: string;
  outcomeValue?: boolean;
}

export interface Transfer {
  scenario: string;
  from: string;
  to: string;
  source?: SourceLocation;
  parameter?: string;
  field?: string;
  targetField?: string;
  argument?: string;
  result?: string;
}

export interface ImpactFlow {
  fromSite: string;
  toSite: string;
  producer: string;
  consumer: string;
  kind: 'flow' | 'derive' | 'inputFlow' | 'returnFlow';
  rule: string;
  owner: string;
  source?: SourceLocation;
  origin: string;
  target: string;
  result?: string;
  field?: string;
  targetField?: string;
  via?: string;
  each?: boolean;
  index?: ReturnIndex;
  observations: Transfer[];
}

export interface Chain {
  rule: string;
  producer: string;
  origin: string;
  sites: [string, string];
  via?: string;
  parameter: string;
  targetField?: string;
  consumer: string;
  caller: string;
  observations: string[];
  variants?: { origin: string; result: string; observations: string[] }[];
}

export interface ImpactDetail {
  target: string;
  operations: string[];
  direct: string[];
  indirect: string[];
  paths: { operation: string; steps: Dependency[] }[];
  rules: string[];
  conditions: string[];
  flows: string[];
  chains: Chain[];
  transitions: string[];
  scenarios: string[];
  directScenarios: string[];
}

/** В компактной строке сохраняем длину каждого списка подробной строки. */
export type ImpactCounts = Record<Exclude<keyof ImpactDetail, 'target'>, number>;
export interface CompactRow {
  target: string;
  key?: string;
  counts: ImpactCounts;
}
export interface ImpactRule extends Omit<Rule, 'args' | 'subject'> {
  condition?: unknown;
  from?: string;
  to?: string;
  outcome?: string;
  resultGroup?: string;
  on?: string | boolean;
  evidence: string[];
}
export interface ImpactData {
  operations: string[];
  rules: ImpactRule[];
  invocations: Record<string, Invocation[]>;
  flows: ImpactFlow[];
  dependencies: Dependency[];
}

export type ImpactReport = Omit<ImpactData, 'dependencies'> & {
  status: 'not-evaluated' | 'partial' | 'evaluated';
  reason?: 'unknown-target' | 'no-targets';
  total: number;
  processed: number;
  truncated: false;
  scenarios: string[];
  diagnostics: Diagnostic[];
} & (
  | { mode: 'compact'; results: CompactRow[]; dependencies: Dependency[] }
  | { mode: 'detailed'; results: ImpactDetail[] }
);
