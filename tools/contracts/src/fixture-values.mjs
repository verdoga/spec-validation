import { isNumeric } from './exact.mjs';

// Метаданные принадлежат только проверенной копии фикстуры. Одноимённые
// поля обычного JSON не могут подменить номинальный тип или идентичность.
const fixtures = new WeakMap();
export const fixtureType = value => fixtures.get(value)?.type;
export const explicitType = value => fixtures.get(value)?.explicit;

export function typedModel(value, type, explicit) {
  fixtures.set(value, { type, explicit });
  return value;
}

class Opaque {
  constructor(type, token) {
    this.$opaque = token;
    fixtures.set(this, { type });
    Object.freeze(this);
  }
}
export const isOpaque = value => value instanceof Opaque;

// Данные уже равны либо разобраны из одного JSON. При проверке forEach
// вычисленная запись без номинального типа совместима с типизированной.
// У двух интерпретаций union может различаться только корневой тип ветви.
export function sameFixtureTypes(left, right, spend, { union = false } = {}) {
  function visit(a, b, depth) {
    if (!spend() || depth > 64) return;
    if (a === b) return true;
    if (isNumeric(a) || isNumeric(b)) return isNumeric(a) && isNumeric(b);
    const type = fixtureType(a), other = fixtureType(b);
    if (isOpaque(a) || isOpaque(b)) return isOpaque(a) && isOpaque(b) && type === other;
    if (type !== other && (union ? depth > 0 : type && other)) return false;
    if (union && explicitType(a) !== explicitType(b)) return false;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
    for (const key of Object.keys(a)) {
      const compatible = visit(a[key], b[key], depth + 1);
      if (!compatible) return compatible;
    }
    return true;
  }
  return visit(left, right, 0);
}

export function opaqueValue(value, type) {
  if (isOpaque(value)) return fixtureType(value) === type ? value : undefined;
  if (value && typeof value === 'object' && !Array.isArray(value) &&
      Object.hasOwn(value, '$opaque') && Object.keys(value).length === 1 &&
      typeof value.$opaque === 'string' && value.$opaque.length <= 2048 && value.$opaque.trim()) {
    return new Opaque(type, value.$opaque);
  }
}
