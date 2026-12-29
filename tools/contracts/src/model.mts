import type { MultiDirectedGraph } from "graphology";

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

export interface Diagnostic {
  code: string;
  severity: "error" | "warning";
  message: string;
  source?: DiagnosticLocation;
  id?: string;
  dependsOn?: string[];
  path?: string;
  conditionLimit?: ConditionLimit;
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
}

export type ReportRule = (rule: Rule, code: string, message: string,
  severity?: Diagnostic["severity"], details?: Partial<Diagnostic>) => void;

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
  types: SpecType[];
  rules: Rule[];
  formalizationExceptions: FormalizationException[];
  diagnostics: Diagnostic[];
  // Из кэша загружаются только графы, необходимые запрошенному этапу.
  structural?: StructuralGraph;
}

export interface CompiledSpec extends Spec {
  structural: StructuralGraph;
}
