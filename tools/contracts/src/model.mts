import type { MultiDirectedGraph } from "graphology";
import type { FixtureSource } from "./named-fixtures.mjs";

/** Путь относительно корня проекта. Строки и столбцы нумеруются с единицы. */
interface DiagnosticLocation {
  file: string;
  line: number;
  // Gherkin может сообщить конец файла без номера столбца.
  column?: number;
}

export interface SourceLocation extends DiagnosticLocation {
  column: number;
}

export interface ConditionOrigin {
  definition: SourceLocation;
  use: SourceLocation;
  references: SourceLocation[];
  expressionPath: string;
}

export interface ConditionPath {
  path: string;
  selector: string;
  context?: string;
}

/** Узел исходного дерева. Числа ссылаются на общую таблицу Spec.conditionSources. */
export interface ConditionSource {
  source: SourceLocation;
  children?: [key: string | null, node: number][];
  target?: number;
  parameter?: number;
  bindings?: [parameter: number, expression: number, atCaller: boolean][];
}

export interface UncheckedPath {
  id: string;
  status: "unchecked";
  path: string;
  selector?: string;
  dependsOn: string[];
}

export interface ConditionLimit {
  kind: "nodes" | "depth" | "work" | "parameters" | "boundary-work" | "boundary-depth";
  threshold: number;
  observed: number;
  path: string;
}

export interface TransitionBranch {
  target: string;
  rule: string;
  source?: SourceLocation;
}

/** Результат сравнения двух охран из одного состояния для одного исхода. */
export type TransitionOverlap = {
  operation: string;
  from: string;
  outcome: string;
  branches: [TransitionBranch, TransitionBranch];
} & ({ status: "confirmed"; reason: "common-input" } |
  { status: "unknown"; reason: "enumeration-unavailable" });

/** Полный подсчёт исходов без перехода, включая отсутствующие в примерах. */
export interface TransitionMissing {
  total: number;
  allowed: number;
  unknown: number;
  limited: number;
}

export interface Diagnostic {
  code: string;
  severity: "error" | "warning";
  message: string;
  source?: DiagnosticLocation;
  id?: string;
  dependsOn?: string[];
  path?: string;
  fixture?: FixtureSource;
  conditionLimit?: ConditionLimit;
  conditionOrigin?: ConditionOrigin;
  conditionPath?: ConditionPath;
  owner?: string;
  rule?: string;
  otherRule?: string;
  rules?: string[];
  operation?: string;
  scenario?: string;
  protocol?: string;
  state?: string;
  reason?: string;
  value?: unknown;
  limit?: number;
  checked?: number;
  witness?: { path: string; value: unknown } | { arg: Record<string, unknown> };
  transitionOverlap?: TransitionOverlap;
  transitionMissing?: TransitionMissing;
  counterexample?: number;
  uncheckedPaths?: UncheckedPath[];
  stage?: string;
  phase?: string;
  timeoutSeconds?: number;
}

export type ValueBound = "minValue" | "maxValue" | "minValueExclusive" | "maxValueExclusive";

/** Большие целые храним строками отдельно от границ, представимых в JSON. */
export interface Constraints extends Partial<Record<ValueBound, number>> {
  exactBounds?: Partial<Record<ValueBound, string>>;
  minItems?: number;
  maxItems?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
}

/** Общая форма параметра операции и свойства модели. */
export interface Parameter extends Constraints {
  name: string;
  type: string;
  optional: boolean;
  inherited?: boolean;
}

export interface Operation {
  id: string;
  parameters: Parameter[];
  returns: string[];
  source?: SourceLocation;
}

/** Связи между типами задаются идентификаторами, в том числе при рекурсии. */
export interface TypeDescription extends Constraints {
  id: string;
  source?: SourceLocation;
  base?: string;
  template?: boolean;
  anonymous?: boolean;
  error?: boolean;
  intersections?: string[];
  properties?: Parameter[];
  element?: string;
  elements?: string[];
  variants?: string[];
  members?: string[];
  values?: (string | number)[];
}

export type SpecType = TypeDescription & (
  | { kind: "Scalar" | "Interface" }
  | { kind: "Model"; properties: Parameter[] }
  | { kind: "Record"; properties: Parameter[]; element: string }
  | { kind: "Array"; element: string }
  | { kind: "Tuple"; elements: string[] }
  | { kind: "Union"; variants: string[] }
  | { kind: "Enum"; members: string[]; values: (string | number)[] }
);

export type RuleSubject =
  | { kind: "Model"; type: string; model?: never; name?: never }
  | { kind: "ModelProperty"; type: string; model: string; name: string };

export interface Rule {
  id: string;
  owner: string;
  kind: string;
  // Позиции зависят от сигнатуры декоратора в lib/main.tsp. Здесь уже
  // разрешены ссылки, но произвольные условия ещё предстоит проверить.
  args: any[];
  source: SourceLocation;
  subject?: RuleSubject;
  conditionSource?: { root: number; member?: string };
}

export type ReportRule = (rule: Rule, code: string, message: string,
  severity?: Diagnostic["severity"], details?: Partial<Diagnostic> & { expressionPath?: string }) => void;

export interface FormalizationException {
  owner: string;
  reason: string;
  source: SourceLocation;
}

export type StructuralNode = Partial<TypeDescription & Parameter & Operation> & {
  kind: string;
  value?: string | number;
};
export type StructuralGraph = MultiDirectedGraph<StructuralNode, { kind: string }>;

export interface Spec {
  operations: Operation[];
  operationAliases: Record<string, string>;
  /** Полные имена конкретных alias TypeSpec и идентификаторы их типов. */
  typeAliases?: Record<string, string>;
  types: SpecType[];
  rules: Rule[];
  formalizationExceptions: FormalizationException[];
  diagnostics: Diagnostic[];
  conditionSources?: ConditionSource[];
  // Из кэша загружаются только графы, необходимые запрошенному этапу.
  structural?: StructuralGraph;
}

export interface CompiledSpec extends Spec {
  structural: StructuralGraph;
}
