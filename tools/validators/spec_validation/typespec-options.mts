// Настройки после проверки схемы и чтения связанных JSON-файлов.
export interface TypeSpecOptions {
  entries?: string[];
  allSources?: boolean;
  dependencies?: DependencyRule[];
  models?: ModelRule[];
  patterns?: Patterns;
  examples?: { name: string; data: Examples }[];
}

export interface DependencyRule {
  entry: string;
  allow: string[];
  require?: string[];
}

export interface ModelRule {
  select: { name?: string; base?: string; error?: boolean; has?: string; except?: string[] };
  base?: string;
  error?: boolean;
  fields?: Record<string, string>;
  inherited?: string[];
  idField?: string;
  instantiate?: { type: string; extends?: string }[];
}

export interface Patterns {
  coverAll?: boolean;
  scalars: Record<string, ScalarRule>;
}

export interface ScalarRule {
  accept?: string[];
  reject?: string[];
  pattern?: string;
  minLength?: number;
  field?: string;
  forbid?: string[];
}

export interface Examples {
  declarations?: string[];
  expressions?: { type: string; error?: string }[];
  cases?: ExampleCase[];
}

export interface ExampleCase {
  type: string;
  each?: string;
  accept?: string[];
  reject?: Record<string, RejectedValue[]>;
}

export type RejectedValue = string | { from: number; replace: string; with: string };
