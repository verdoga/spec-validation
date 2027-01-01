import type { Diagnostic } from './model.mjs';
import type { FixtureValue } from './fixture-values.mjs';

/** Путь остаётся адресом в диагностике. Селектор может содержать *
 *  вместо конкретного индекса при проверке всех элементов коллекции. */
export type PathMode = 'probe' | 'record' | 'kinds' | undefined;
export interface PathGuard {
  tail?: number;
  kinds?: string[];
  field?: string;
  equal?: boolean;
  value?: string;
  values?: ReadonlySet<string>;
  models?: Set<string>;
  joined?: boolean;
  discriminator?: boolean;
  present?: true;
  absent?: { parts: readonly string[]; start: number };
}

export interface TypeBranches {
  path: string;
  yes: string[];
  no: string[];
  excluded: string[];
}

export interface EqualityTest {
  selector?: string;
  binding?: object;
  variable?: ExpressionInfo;
  field?: string;
  value: string;
  access?: PresencePath;
}

export interface PresencePath {
  selector: string;
  binding?: object;
  // Число шагов вверх по пути, которые относятся к той же исходной схеме.
  schemaDepth?: number;
}

export type PresenceFact = PresencePath & { absent?: true };

export interface MembershipTest {
  access: PresencePath;
  values: ReadonlySet<string>;
}

export type PresenceTest = { op: 'exists' | 'absent'; field: PresencePath } |
  { op: 'not' | 'and' | 'or'; parts: PresenceTest[] };

/** Охрана относительно элемента, прошедшего filter. */
export interface ElementGuard {
  path: string;
  guard: PathGuard;
}

/** Сведения, вычисленные статически для выражения или его подвыражения. */
export interface ExpressionInfo {
  type: string;
  constant?: unknown;
  // Значение вычислителя, если ответ определён. certain исключает неизвестность.
  fixed?: { value: FixtureValue; certain: boolean };
  path?: string;
  inactivePath?: boolean;
  selector?: string;
  event?: string;
  outcome?: string;
  guards?: PathGuard[];
  elementGuards?: ElementGuard[];
  binding?: object;
  kinds?: string[];
  checked?: string[];
  excluded?: string[];
  unchecked?: boolean;
  noArray?: boolean;
  joined?: boolean;
  closed?: boolean;
  items?: ExpressionInfo[];
  element?: ExpressionInfo;
  fields?: Map<string, ExpressionInfo>;
  sources?: Set<ExpressionInfo>;
  // Общее описание известных ветвей массива для проверки совместимости forEach.
  sourceShape?: ExpressionInfo;
  branches?: TypeBranches;
  test?: EqualityTest;
  trueEqualities?: EqualityTest[];
  membership?: MembershipTest;
  presencePath?: PresencePath;
  presenceTest?: PresenceTest;
  choice?: { test: EqualityTest; yes: ExpressionInfo; no: ExpressionInfo };
}

export type SkipPath = (path: string, selector: string) => boolean;
export type ResolvePath = (path: string, mode?: PathMode, selector?: string, outcome?: string,
  guards?: PathGuard[], event?: string, expressionPath?: string) => string | string[] | boolean | undefined;
export type ExpressionFailure = (message: string, code?: string) => ExpressionInfo;

export interface ExpressionOptions {
  valueOnly?: boolean;
  variantPath?: boolean;
  discriminatorPaths?: boolean;
  skipPath?: SkipPath;
  resolvePath?: ResolvePath;
  resolvePresence?: ResolvePath;
  initialPresence?: readonly PresencePath[];
  additionalPresence?(test: unknown, yes: boolean): PresencePath[];
  validState?(name: string, event: string | undefined, temporal: boolean, op: string,
    expressionPath: string): boolean | undefined;
  validEvent?(name: string): boolean;
  validType?(name: string): boolean;
  refineFilter?(item: ExpressionInfo, variable: string, predicate: unknown, fail: ExpressionFailure): ExpressionInfo;
}

export interface Inspection {
  type: string;
  info: ExpressionInfo;
  diagnostics: (Diagnostic & { path: string })[];
  paths: string[];
  usesSequences?: true;
}

export interface OperationVisit {
  op: string;
  expr: object;
  path: string;
  args: unknown[];
  inputs: ExpressionInfo[];
  info: ExpressionInfo;
  branches?: TypeBranches;
  accumulator?: ExpressionInfo;
  shifted: boolean;
}

/** Анализ границ получает только достижимые специализации выражений. */
export interface Visitor {
  atPath?(path: string): void;
  bind(info: ExpressionInfo, source: ExpressionInfo, parts: string[]): ExpressionInfo;
  repeated(seed: ExpressionInfo): ExpressionInfo;
  accumulator(seed: ExpressionInfo): ExpressionInfo;
  advance(source: ExpressionInfo, next: ExpressionInfo): boolean;
  operation(visit: OperationVisit): ExpressionInfo;
}
