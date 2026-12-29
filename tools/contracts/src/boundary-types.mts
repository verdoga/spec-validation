import type { Numeric } from './exact.mjs';
import type { Constraints, Rule, SourceLocation, SpecType, ValueBound } from './model.mjs';
import type { Trace } from './scenario-model.mjs';
import type { stringDomain } from './string-domain.mjs';

export type Measure = 'value' | 'items' | 'length';
export type Bound = ValueBound | 'minLength' | 'maxLength' | 'minItems' | 'maxItems';

export interface BoundaryInput { path: string; measure: Measure }

// Путь в отчёте сохраняет имя из условия. Поиск в том же проходе получает
// адреса аргументов, из которых брались значения локальных переменных.
export const boundaryInputs = new WeakMap<BoundaryInput, BoundaryInput[]>();

/** Параметр, свойство модели или тип промежуточного результата выражения. */
export interface Field extends Constraints {
  type: string;
  name?: string;
  owner?: string;
  source?: SourceLocation;
  kind?: 'Array';
  base?: never;
  id?: never;
}

export interface Shape {
  field: Field;
  chain: [Field, ...SpecType[]];
  base?: string;
  measure?: Measure;
  finite?: (string | number)[];
  sizes?: { allowed: Set<number>; uncertain: Map<number, 'type-limit' | 'pattern-limit'> };
  invariants?: Rule[];
}

export interface Threshold {
  operator: Bound;
  threshold: Numeric;
  measure: Measure;
  schema: Field | SpecType;
}

export interface PreparedField extends Shape {
  thresholds: Threshold[];
  domain?: ReturnType<typeof stringDomain>;
  emptyArray: boolean;
  union?: Field;
}

export type SelectValues = (call: Trace) => Iterable<unknown>;
