import type { MultiDirectedGraph } from 'graphology';
import type { AncestorTable } from './ancestry.mjs';
import type { Hits, Metric } from './coverage.mjs';
import type { Numeric } from './exact.mjs';
import type { EvaluationObserver } from './expression-run.mjs';
import type { FieldBinding } from './field-bindings.mjs';
import type { EvaluationContext } from './expression-time.mjs';
import type { FixtureValue } from './fixture-values.mjs';
import type { FixtureSource } from './named-fixtures.mjs';
import type { Diagnostic, Operation, Parameter, Rule, SourceLocation } from './model.mjs';
import type { TimingCall, TimingStep, TimingValue } from './timing.mjs';
import type { Binding } from './trace-types.mjs';
import type { Origin } from './trace-origin.mjs';
import type { CheckValue } from './value-invariants.mjs';

/** Через API можно передать шаги без файла и без отдельного Then. */
interface Located { source?: SourceLocation }
interface Observation { value?: unknown; ref?: string }
interface StructuredObservation extends Observation { bindings?: FieldBinding[] }
export interface Argument extends StructuredObservation { name: string }
export interface ExpectedResult extends Located, StructuredObservation {
  // Для операции с единственным исходом тип можно вывести из сигнатуры.
  type?: string;
  action?: 'result';
  alias?: string;
}
export interface ResultStep extends ExpectedResult { action: 'result'; alias: string; type: string }
export interface CallStep extends Located {
  action: 'call';
  alias: string;
  op: string;
  parameters: Argument[];
  receiver?: Observation;
  expected?: ExpectedResult;
  parent?: string;
  site?: string;
}
export interface GivenStep extends Located { action: 'given'; alias: string; type: string; value: unknown; fixture?: FixtureSource }
export interface SnapshotStep extends Located, Observation { action: 'snapshot'; initial: boolean; alias: string }
export interface StateStep extends Located, Observation { action: 'state'; initial: boolean; state: string }
export interface StateFlowOpenStep extends Located { action: 'stateFlowOpen'; alias: string; field: string }
export type Step = CallStep | ResultStep | GivenStep | SnapshotStep | StateStep
  | StateFlowOpenStep
  | (TimingStep & { action: 'timing' })
  | (Located & { action: 'time'; time: number })
  | (Located & { action: 'violation'; code: string });

export type SimulationStatus = 'passed' | 'negative' | 'invalid' | 'unknown';
export interface Rejection extends Located {
  code: string;
  operation: string;
  alias: string;
  rule?: string;
  protocol?: string;
  state?: string;
  rules?: string[];
}
export interface Scenario extends Located {
  id: string;
  name?: string;
  steps: Step[];
  status?: 'parsed' | SimulationStatus;
  hits?: Hits;
  rejection?: Rejection;
  emptyIterations?: string[];
}
export interface ParsedScenario extends Scenario {
  name: string;
  source: SourceLocation;
  steps: (Step & { source: SourceLocation })[];
  status: 'parsed' | 'invalid';
}
export interface EvaluatedScenario extends Scenario {
  status: SimulationStatus;
  hits: Hits;
}

type ScenarioNode = Located & (
  | { kind: 'scenario'; name?: string; status: SimulationStatus }
  | { kind: 'given' | 'snapshot'; type: string }
  | { kind: 'invocation'; operation: string; outcome?: string; outcomeValue?: boolean; status: SimulationStatus;
      callIndex?: number; returnAt?: number; outcomeOrder?: number; receiver?: FixtureValue }
  | { kind: 'state' | 'operation' }
  | ({ kind: 'timing'; time?: number } & TimingValue)
);
interface EdgeAttributes extends Located {
  site?: string;
  iteration?: number;
  planIndex?: number;
  instance?: number;
  rule?: string;
  rules?: string[];
  argument?: string;
  field?: string;
  targetField?: string;
  parameter?: string;
  reference?: string;
  slot?: string;
  result?: string;
  returnCount?: number;
  limit?: number;
  value?: number;
}
export type ScenarioGraph = MultiDirectedGraph<ScenarioNode, EdgeAttributes & { kind: string }>;
export type AddEdge = (from: string, kind: string, to: string, attrs?: EdgeAttributes) => void;
export type NodeKey = (alias: string) => string;
export interface ScenarioResult<G extends ScenarioGraph | undefined = ScenarioGraph> {
  graph: G;
  diagnostics: Diagnostic[];
  scenario: EvaluatedScenario;
}

/** Наблюдения для повторного анализа. Нереализованный переход не даёт снимка после вызова. */
type Snapshot = Record<string, unknown>;
export interface Trace extends Located {
  operation: string;
  alias: string;
  parent?: string;
  site?: string;
  arg: Record<string, unknown>;
  receiver?: FixtureValue;
  type?: string;
  result?: unknown;
  old: Snapshot;
  new?: Snapshot;
  transitions: Record<string, string>;
  observedRules: string[];
  comparisons: ReadonlyMap<string, ReadonlyMap<object, readonly [ReadonlySet<Numeric>, ReadonlySet<Numeric>]>>;
}

/** Служебные структуры ниже живут только в симуляторе. */
export interface Signature {
  fields: Map<string, Parameter>;
  required: Parameter[];
  outcomes: Set<string>;
  resources?: Map<string, Parameter | null>;
}
export interface TransitionGroup { first: Rule; states: Map<string, Rule[]> }
export interface Replay { rule: Rule; replacement: Rule }
export type Stop = (code: string, message: string, step: Step | ExpectedResult, rule?: Rule,
  details?: Partial<Diagnostic>) => never;
export type Hit = (metric: Metric, id: string) => void;
export type TestRule = (rule: Rule, call: Call) => boolean;
export type VerifyValue = CheckValue<Step | ExpectedResult>;
export type Unavailable = (name: string, parent?: string, position?: number) => boolean;
export type Values = Map<string, Binding & { position: number }>;
export interface Metadata {
  [path: string]: Origin;
  [arg: `arg.${string}`]: Origin & { type: string };
}
export interface Entry {
  arg: Record<string, unknown>;
  result: unknown;
  type?: string;
}
export interface Site {
  rule: Rule;
  history: Entry[];
  all: Call[];
  outcomes: Map<string | undefined, Call[]>;
  booleanOutcomes?: Map<boolean, { calls: Call[]; availableAt: number }>;
  unknownBooleanOutcome?: Call;
  positions?: number[];
  returnCount?: number;
  lastAvailableOutcomes?: Map<string, Call | undefined>;
  availableAt?: number;
}
export interface CallContext extends EvaluationContext {
  event: string;
  index: number;
  time?: number;
  arg: Record<string, unknown>;
  result: unknown;
  metadata: Metadata;
  assignable: AncestorTable;
  vars: Record<string, unknown>;
  steps: Record<string, unknown>;
  history: Record<string, unknown>;
  iteration?: { index: number };
  old?: Snapshot;
  new?: Snapshot;
  state?: Snapshot;
}
export interface Comparisons extends Map<object, [Set<Numeric>, Set<Numeric>]>, EvaluationObserver {}
export interface Call extends TimingCall<CallStep> {
  op: Operation;
  signature: Signature;
  type?: string;
  result: unknown;
  parent?: Call;
  context: CallContext;
  callRule?: string;
  planIndex?: number;
  protocols: Map<string, string>;
  transitions?: Map<string, TransitionGroup>;
  flowRules: Map<string, string[]>;
  flowResults?: Map<string, string>;
  sites?: Map<string, Site>;
  aliases?: Map<string, Call>;
  byOperation?: Map<string, Call>;
  entry?: Entry;
  references?: Map<string, string>;
  returnAt?: number;
  confirmedAt?: number;
  outcomeOrder?: number;
  returns?: Map<string, { rules: string[]; count?: number }>;
  comparisons?: Map<string, Comparisons>;
  receiver?: { value: FixtureValue; key: string; type: string };
  keys?: Map<string, string | undefined>;
  instances?: Map<string, number>;
  snapshot?: {
    old: FixtureValue;
    next: FixtureValue;
    rule: Rule;
    pair: { old: SnapshotStep; new: SnapshotStep };
    previous?: { alias: string; side: 'old' | 'new' };
  };
}
