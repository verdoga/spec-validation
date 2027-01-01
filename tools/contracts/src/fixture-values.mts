import { isNumeric, type Numeric } from './exact.mjs';
import type { Spend } from './value-operators.mjs';

export type FixtureValue = null | boolean | string | Numeric | Opaque | FixtureValue[] | FixtureObject;
export interface FixtureObject {
  [key: string]: FixtureValue;
}

// Метаданные принадлежат только проверенной копии фикстуры. Одноимённые
// поля обычного JSON не могут подменить номинальный тип или идентичность.
const fixtures = new WeakMap<object, { type: string; explicit?: string; inferred?: boolean }>();
function metadata(value: unknown) {
  if (value !== null && (typeof value === 'object' || typeof value === 'function')) return fixtures.get(value);
}
export const fixtureType = (value: unknown) => metadata(value)?.type;
export const explicitType = (value: unknown) => metadata(value)?.explicit;
export const inferredType = (value: unknown) => metadata(value)?.inferred ? fixtureType(value) : undefined;

export function typedModel<T extends object>(value: T, type: string, explicit?: string, inferred?: boolean): T {
  fixtures.set(value, { type, explicit, inferred });
  return value;
}

class Opaque {
  readonly $opaque: string;
  constructor(type: string, token: string) {
    this.$opaque = token;
    fixtures.set(this, { type });
    Object.freeze(this);
  }
}
export const isOpaque = (value: unknown): value is Opaque => value instanceof Opaque;

// Данные уже равны либо разобраны из одного JSON. При проверке forEach
// вычисленная запись без номинального типа совместима с типизированной.
// У двух интерпретаций union может различаться только корневой тип ветви.
export function sameFixtureTypes(left: unknown, right: unknown, spend: Spend, { union = false } = {}) {
  function visit(a: unknown, b: unknown, depth: number): boolean | undefined {
    if (!spend() || depth > 64) return;
    if (a === b) return true;
    if (isNumeric(a) || isNumeric(b)) return isNumeric(a) && isNumeric(b);
    const type = fixtureType(a), other = fixtureType(b);
    if (isOpaque(a) || isOpaque(b)) return isOpaque(a) && isOpaque(b) && type === other;
    if (type !== other && (union ? depth > 0 : type && other)) return false;
    if (union && type !== other && (inferredType(a) || inferredType(b))) return false;
    if (union && explicitType(a) !== explicitType(b)) return false;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
    const first = a as Record<string, unknown>, second = b as Record<string, unknown>;
    for (const key of Object.keys(first)) {
      const compatible = visit(first[key], second[key], depth + 1);
      if (!compatible) return compatible;
    }
    return true;
  }
  return visit(left, right, 0);
}

export function opaqueValue(value: unknown, type: string) {
  if (isOpaque(value)) return fixtureType(value) === type ? value : undefined;
  if (value && typeof value === 'object' && !Array.isArray(value) &&
      Object.hasOwn(value, '$opaque') && Object.keys(value).length === 1 && '$opaque' in value &&
      typeof value.$opaque === 'string' && value.$opaque.length <= 2048 && value.$opaque.trim()) {
    return new Opaque(type, value.$opaque);
  }
}
