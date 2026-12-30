import type { DataFlowReport } from './dataflow.mjs';
import type { Diagnostic, Spec } from './model.mjs';
import type { ResourceReport } from './resources.mjs';
import type { Scenario, ScenarioGraph } from './scenario-model.mjs';
import type { TransitionOutcome } from './transition-outcomes.mjs';

export interface CompletenessOptions {
  scenarios?: readonly Scenario[];
  graph?: ScenarioGraph;
  dataflow?: DataFlowReport;
  resources?: ResourceReport;
  diagnostics?: readonly Diagnostic[];
  transitionOutcomes?: readonly TransitionOutcome[];
  skip?: readonly string[];
  specOnly?: boolean;
  checkError?: boolean;
  replaySpec?: Spec;
}

export type CompletenessStatus = 'evaluated' | 'not-evaluated' | 'partial';
export type CompletenessGraph = 'structural' | 'data' | 'behavior';
export interface CompletenessMetric {
  status: CompletenessStatus;
  reason?: string;
  total: number;
  checked: number;
  missing: number;
  unchecked?: number;
  percent: number | null;
}

export interface CompletenessSection<K extends string = string> extends CompletenessMetric {
  categories: Record<K, CompletenessMetric>;
  mode: 'detailed' | 'compact';
  examplesTruncated?: true;
}

export interface CompletenessReport {
  status: CompletenessStatus;
  reason?: string;
  structural: CompletenessSection<'parameters' | 'results' | 'fields'>;
  data: CompletenessSection<'inputs' | 'results' | 'transfers'> & { missingIndex?: DataFlowReport['missingIndex'] };
  behavior: CompletenessSection<'operations' | 'states' | 'outcomes' | 'resources'>;
  gaps: CompletenessGap[];
  gapCount: number;
  examplesTruncated?: true;
}

export interface CompletenessGap {
  graph: CompletenessGraph;
  check: string;
  owner: string;
  source?: Diagnostic['source'];
  reason: string;
  message: string;
  rule?: string;
  blocker?: string;
  type?: string;
  parameter?: string;
  field?: string;
  outcome?: string;
  state?: string;
  operation?: string;
  site?: string;
  resource?: string;
  scenario?: string;
  from?: string;
  to?: string;
  argument?: string;
  alias?: string;
}

export function metric(total = 0, checked = 0, empty = 'empty', partial?: string, unchecked = 0): CompletenessMetric {
  return { total, checked, missing: total - checked - unchecked, ...(unchecked && { unchecked }),
    percent: total && !partial ? 100 * checked / total : null,
    ...(partial ? { status: 'partial', reason: partial }
      : total ? { status: 'evaluated' } : { status: 'not-evaluated', reason: empty }) };
}

export function section<K extends string>(categories: Record<K, CompletenessMetric>,
    rows: CompletenessMetric[], empty = 'empty', compact = false): CompletenessSection<K> {
  let total = 0, checked = 0, unchecked = 0, partial: string | undefined;
  for (const row of rows) {
    total += row.total;
    checked += row.checked;
    unchecked += row.unchecked ?? 0;
    if (row.status === 'partial') partial ??= row.reason;
  }
  return { ...metric(total, checked, empty, partial, unchecked), categories,
    mode: compact ? 'compact' : 'detailed', ...(compact && { examplesTruncated: true }) };
}

// Ограничиваем только выдачу. Счётчики не зависят от размера списка.
export function details(gaps: CompletenessGap[]) {
  const start = gaps.length;
  let remaining = 8 * 1024 * 1024, rows = 10_000;
  return {
    limited: false,
    add(gap: CompletenessGap) {
      if (this.limited) return;
      if (--rows < 0 || (remaining -= JSON.stringify(gap).length) < 0) {
        this.limited = true;
        gaps.length = Math.min(gaps.length, start + 32);
      } else gaps.push(gap);
    },
  };
}
