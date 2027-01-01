import { isDeepStrictEqual as equal } from 'node:util';
import { patternTest, type PatternTest } from './pattern-test.mjs';
import { ancestorTable, inherits } from './ancestry.mjs';
import { compareNumbers, isNumeric, parseInteger, parseIntegerObject, type Numeric } from './exact.mjs';
import { explicitType, fixtureType, isOpaque, opaqueValue, sameFixtureTypes, typedModel,
  type FixtureObject, type FixtureValue } from './fixture-values.mjs';
import { projectOrigin, type Origin } from './trace-origin.mjs';
import type { Constraints, Parameter, Spec, SpecType } from './model.mjs';

type Decoded = { value: FixtureValue; ambiguity?: string; error?: never; reason?: never; resource?: never };
type Rejected = { error: string; reason?: 'type-limit' | 'pattern-limit'; resource?: 'normalization-work' | 'normalization-depth' |
  'pattern-test'; value?: never; ambiguity?: never };
type Check = Decoded | Rejected;
export type NormalizationMemo = Map<string, Map<unknown, Check>>;
export type Normalized = Omit<Decoded, 'ambiguity'> | Rejected;
export type TypeIndex = ReturnType<typeof typeIndex>;
export type ResultValueKind = 'number' | 'string' | 'boolean' | 'null' | 'array' | 'object' | 'opaque';
export const normalizationCaps = { work: 500_000, depth: 64 } as const;

export interface Binding extends Origin {
  type: string;
  origin: string;
  value?: unknown;
  alternatives?: string[];
  error?: never;
}
export type Projection = Binding | { error: string; type?: never; origin?: never; value?: never; alternatives?: never };
interface FlowOptions {
  parent?: boolean;
  each?: boolean;
  optional?: boolean;
}

const bounds: Record<string, [Numeric, Numeric] | undefined> = {
  int8: [-128, 127], uint8: [0, 255], int16: [-32768, 32767], uint16: [0, 65535],
  int32: [-2147483648, 2147483647], uint32: [0, 4294967295],
  int64: [parseInteger('-9223372036854775808')!, parseInteger('9223372036854775807')!],
  uint64: [0, parseInteger('18446744073709551615')!],
  safeint: [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
};

// Ограниченный перебор на Number не оперирует точными объектами.
export function integerRange(name: string, exact?: false): [number, number] | undefined;
export function integerRange(name: string, exact: boolean): [Numeric, Numeric] | undefined;
export function integerRange(name: string, exact = false): [Numeric, Numeric] | undefined {
  if (exact) return bounds[name];
  if (name === 'uint64') return [0, Infinity];
  if (name !== 'int64') return bounds[name];
}
const numerics = new Set(['float', 'float32', 'float64', 'numeric', 'decimal', 'decimal128']);
const integer = new Set([...Object.keys(bounds), 'integer', 'safeint']);
const dates = new Set(['plainDate', 'plainTime', 'utcDateTime', 'offsetDateTime']);
const builtins = new Set([...integer, ...numerics, ...dates, 'string', 'boolean', 'unknown', 'null', 'void']);
const literal = (name: string) => /^(?:true|false|null|-?\d+(?:\.\d+)?|"(?:[^"\\]|\\.)*")$/.test(name);
const baseName = (name: string) => name.replace(/^TypeSpec\./, '');
export const arrayType = (name: string) => name.endsWith('[]') ? name.slice(0, -2) : /^Array<(.+)>$/.exec(name)?.[1];
const enumType = (name: string) => name.slice(0, name.lastIndexOf('.'));
const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && !isNumeric(value) && !isOpaque(value);

function isDate(name: string, value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const separator = value.indexOf('T');
  const day = separator < 0 ? value : value.slice(0, separator);
  const time = separator < 0 ? undefined : value.slice(separator + 1);
  const clock = /^([01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?$/;
  if (name === 'plainTime') return clock.test(value);
  if (!/^\d{4}-\d\d-\d\d$/.test(day) || !Number.isFinite(Date.parse(day))
    || new Date(day).toISOString().slice(0, 10) !== day) return false;
  if (name === 'plainDate') return time === undefined;
  if (!time) return false;
  const suffix = name === 'utcDateTime' ? /Z$/ : /(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
  return suffix.test(time) && clock.test(time.replace(suffix, ''));
}

function constraints(value: FixtureValue, spec: Constraints, path: string, patterns: Map<string, PatternTest>) {
  if (isNumeric(value)) {
    for (const key of ['minValue', 'maxValue', 'minValueExclusive', 'maxValueExclusive'] as const) {
      const exact = spec.exactBounds?.[key];
      const bound = exact === undefined ? spec[key] : parseInteger(exact);
      if (bound === undefined) continue;
      const cmp = compareNumbers(value, bound);
      if (cmp === undefined || cmp === (key.startsWith('min') ? -1 : 1) ||
          cmp === 0 && key.endsWith('Exclusive')) {
        return path + ' нарушает ' + key + '=' + (exact ?? bound);
      }
    }
    return;
  }
  if (typeof value === 'string' && (spec.minLength !== undefined || spec.maxLength !== undefined)) {
    let size = 0;
    for (const _ of value) size++;
    if (spec.minLength !== undefined && size < spec.minLength) return path + ' нарушает minLength=' + spec.minLength;
    if (spec.maxLength !== undefined && size > spec.maxLength) return path + ' нарушает maxLength=' + spec.maxLength;
  }
  if (Array.isArray(value)) {
    if (spec.minItems !== undefined && value.length < spec.minItems) return path + ' нарушает minItems=' + spec.minItems;
    if (spec.maxItems !== undefined && value.length > spec.maxItems) return path + ' нарушает maxItems=' + spec.maxItems;
  }
  if (typeof value === 'string' && spec.pattern !== undefined) {
    try {
      let test = patterns.get(spec.pattern);
      if (!test) {
        if (patterns.size >= 256) patterns.delete(patterns.keys().next().value!);
        test = patternTest(spec.pattern);
        patterns.set(spec.pattern, test);
      }
      const match = test(value);
      if (match === undefined) throw new PatternLimit(path + ' превышен лимит проверки @pattern');
      if (!match) return path + ' нарушает pattern=' + spec.pattern;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return path + ' использует некорректный @pattern';
    }
  }
}

class PatternLimit extends Error {}

export function typeIndex(ir: Pick<Spec, 'types'>) {
  const patterns = new Map<string, PatternTest>();
  const types = new Map(ir.types.map(type => [type.id, type]));
  const enums = new Map<SpecType, { members: Map<string, string | number>; values: Set<string | number> }>();
  function enumeration(type: Extract<SpecType, { kind: 'Enum' }>) {
    if (!enums.has(type)) {
      enums.set(type, { members: new Map((type.members ?? []).map((name, i) => [name, type.values?.[i]])),
        values: new Set(type.values) });
    }
    return enums.get(type)!;
  }
  function members(name: string) {
    const owner = types.get(enumType(name));
    if (owner?.kind === 'Enum') {
      const { members } = enumeration(owner);
      if (members.has(name)) return members;
    }
  }
  const memberValue = (name: string) => members(name)?.get(name);
  function known(type: string | undefined) {
    while (type) {
      const name = baseName(type);
      if (builtins.has(name) || literal(name) || types.has(type) || members(type)) return true;
      type = arrayType(name);
    }
    return false;
  }

  const assignable = ancestorTable(types);
  const fields = new Map<string, Map<string, Parameter>>(), unions = new Map<string, ReturnType<typeof expand>>();
  function properties(type: string) {
    if (!fields.has(type)) {
      fields.set(type, new Map((types.get(type)?.properties ?? []).map(p => [p.name, p])));
    }
    return fields.get(type)!;
  }

  // Встречающиеся в нескольких ветвях объединения подтипы рассматриваем
  // один раз. В том числе при кольце ссылок на само объединение.
  function expand(ids: string[], requireVariants = false) {
    const leaves: string[] = [], pending = new Set(ids);
    let empty = false;
    for (const id of pending) {
      const item = types.get(id);
      if (item?.kind !== 'Union') leaves.push(id);
      else {
        if (!item.variants.length) {
          empty = true;
          if (requireVariants) return { leaves: [], pending, empty };
        }
        for (const child of item.variants) pending.add(child);
      }
    }
    return { leaves, pending, empty };
  }
  function union(type: string) {
    if (!unions.has(type)) unions.set(type, expand([type]));
    return unions.get(type)!;
  }
  const variants = (type: string) => union(type).leaves;

  const valueKinds = new Map<string, ResultValueKind | undefined>();
  function valueKind(type: string): ResultValueKind | undefined {
    const chain = new Set<string>();
    while (!valueKinds.has(type) && !chain.has(type)) {
      chain.add(type);
      const def = types.get(type), name = baseName(type);
      if (def?.kind !== 'Scalar' || !def.base || builtins.has(name)) break;
      type = def.base;
    }
    const def = types.get(type), name = baseName(type);
    let kind = valueKinds.get(type);
    if (!valueKinds.has(type)) {
      if (name === 'null') kind = 'null';
      else if (name === 'true' || name === 'false' || name === 'boolean') kind = 'boolean';
      else if (name.startsWith('"') && literal(name) || name === 'string' || dates.has(name)) kind = 'string';
      else if (literal(name) || integer.has(name) || numerics.has(name)) kind = 'number';
      else if (def?.kind === 'Model' || def?.kind === 'Record') kind = 'object';
      else if (def?.kind === 'Tuple' || def?.kind === 'Array' || arrayType(name)) kind = 'array';
      else if (def?.kind === 'Scalar' && !def.base && !builtins.has(name)) kind = 'opaque';
    }
    for (const id of chain) valueKinds.set(id, kind);
    return kind;
  }

  function scalar(type: unknown): type is string {
    if (typeof type !== 'string') return false;
    const named = types.get(type);
    if (named) return named.kind === 'Scalar';
    const name = baseName(type);
    return builtins.has(name) && name !== 'unknown' && name !== 'null' && name !== 'void';
  }

  // Передать объединение целиком можно только при совместимости всех
  // вариантов. Пустое объединение или цикл без листьев не даёт значения.
  function sourceTypes(type: string) {
    if (types.get(type)?.kind !== 'Union') return [type];
    const { leaves, empty } = union(type);
    return empty ? [] : leaves;
  }

  function accepts(expected: string, actual: string): boolean {
    if (types.get(actual)?.kind === 'Union') {
      const leaves = sourceTypes(actual);
      return leaves.length > 0 && leaves.every(id => accepts(expected, id));
    }
    if (expected === actual || expected === 'unknown') return true;
    const def = types.get(expected);
    if (def?.kind === 'Union') {
      const { leaves, pending } = union(expected);
      return pending.has(actual) || leaves.some(v => accepts(v, actual));
    }
    if (def?.kind === 'Enum' && enumeration(def).members.has(actual)) return true;
    if (literal(actual)) return !mismatch(JSON.parse(actual), expected);
    if (inherits(assignable, actual, expected)) return true;
    if (expected === 'integer' && integer.has(actual)) return true;
    if (expected === 'numeric' && (integer.has(actual) || numerics.has(actual))) return true;
    return false;
  }

  // В одной проверке типизируем копию данных и применяем все ограничения.
  // Совпадающие подзадачи вложенных union используют общий результат.
  function normalize(input: unknown, type: string, limit: Constraints = {}, path = '$', depth = 0,
      memo: NormalizationMemo = new Map()): Normalized {
    let remaining: number = normalizationCaps.work;
    const exhausted: Rejected = { error: path + ' превышен бюджет проверки фикстуры', reason: 'type-limit', resource: 'normalization-work' };
    function check(raw: unknown, type: string, spec: Constraints | null | undefined, at: string, level: number): Check {
      if (--remaining < 0) return exhausted;
      if (level > normalizationCaps.depth) return { error: at + ' слишком глубокий тип', reason: 'type-limit', resource: 'normalization-depth' };
      const def = types.get(type);
      // Скаляр и его предки описывают одно значение. Цепочка расходует
      // бюджет работы, но не увеличивает глубину вложенности данных.
      let base = type, schema = def, ancestors: (SpecType | undefined)[] | undefined;
      while (schema?.kind === 'Scalar' && schema.base && !builtins.has(baseName(base))) {
        if (--remaining < 0) return exhausted;
        if (ancestors && ancestors.length >= types.size) return { error: at + ' циклический базовый тип', reason: 'type-limit' };
        base = schema.base;
        schema = types.get(base);
        (ancestors ??= []).push(schema);
      }
      const result = decode(raw, base, schema, at, level, type);
      if (result.error !== undefined) return result;
      // Ограничения базового типа проверяются первыми. У исходного
      // скаляра сохраняется приоритет ограничения конкретного поля.
      if (ancestors) for (let i = ancestors.length - 1; i >= 0; i--) {
        const ancestor = ancestors[i];
        const error = ancestor && constraints(result.value, ancestor, at, patterns);
        if (error) return { error };
      }
      const error = (spec && constraints(result.value, spec, at, patterns)) ||
        (def && constraints(result.value, def, at, patterns));
      return error ? { error } : result;
    }

    function decode(value: unknown, type: string, def: SpecType | undefined, at: string, level: number, scalar: string): Check {
      const bad = { error: at + ' ожидает ' + type };
      const name = baseName(type);
      const object = isObject(value);
      if (name === 'unknown') {
        // Через JS API данные могут обойти проверку JSON из Gherkin.
        // Считаем и повторные ссылки на общие фрагменты в пределах бюджета.
        if (value === null || typeof value === 'string' || typeof value === 'boolean' || isNumeric(value) || isOpaque(value)) {
          return { value };
        }
        const array = Array.isArray(value);
        if (!array && !object) return bad;
        const keys = array ? undefined : Object.keys(value);
        const count = array ? value.length : keys!.length;
        if (count > remaining) { remaining = -1; return exhausted; }
        for (let i = 0; i < count; i++) {
          if (array && !Object.hasOwn(value, i)) return bad;
          const item = check(array ? value[i] : value[keys![i]], type, null, at, level + 1);
          if (item.error) return item;
        }
        // Все вложенные значения уже прошли рекурсивную проверку.
        return { value: value as FixtureValue };
      }
      if (literal(name)) return equal(value, JSON.parse(name)) ? { value: value as FixtureValue } : bad;
      if (dates.has(name)) return isDate(name, value) ? { value } : bad;
      if (name === 'boolean') return typeof value === 'boolean' ? { value } : bad;
      if (name === 'string') return typeof value === 'string' ? { value } : bad;
      if (integer.has(name) || name === 'numeric') {
        const number = object && !fixtureType(value) ? parseIntegerObject(value) : value;
        if (!isNumeric(number) || Number.isInteger(number) && !Number.isSafeInteger(number)) return bad;
        if (name !== 'numeric' && (typeof number === 'number' ? !Number.isSafeInteger(number) : number.$integer === undefined)) return bad;
        const pair = bounds[name];
        return pair && (compareNumbers(number, pair[0]) === -1 || compareNumbers(number, pair[1]) === 1)
          ? bad : { value: number };
      }
      if (numerics.has(name)) return typeof value === 'number' && Number.isFinite(value) &&
        (!Number.isInteger(value) || Number.isSafeInteger(value)) ? { value } : bad;
      if (def?.kind === 'Scalar') {
        if (object && fixtureType(value)) return bad;
        const opaque = opaqueValue(value, scalar);
        return opaque ? { value: opaque } : bad;
      }
      if (def?.kind === 'Enum') return (typeof value === 'string' || typeof value === 'number') &&
        enumeration(def).values.has(value) ? { value } : bad;
      const member = members(type);
      if (member) {
        const expected = member.get(type)!;
        // 0 и -0 равны по ===, но знак сохраняем из входной фикстуры.
        return value === expected ? { value: value as typeof expected } : bad;
      }
      if (def?.kind === 'Union') {
        const normalized = fixtureType(value);
        if (normalized && types.get(normalized)?.kind === 'Model' && accepts(type, normalized)) {
          return check(value, normalized, null, at, level + 1);
        }
        const key = level + ':' + type;
        if (!memo.has(key)) memo.set(key, new Map());
        const cache = memo.get(key)!;
        const cached = cache.get(value);
        if (cached) return cached;
        let match: Decoded | undefined, multipleModels = false;
        for (const branch of variants(type)) {
          const candidate = check(value, branch, null, at, level + 1);
          if (candidate.reason) return candidate;
          if (candidate.error !== undefined) continue;
          if (!match) { match = candidate; continue; }
          // У третьей и последующих ветвей возможна другая трактовка
          // маркера. Сравниваем и вложенные позиции, пока есть бюджет.
          const same = sameFixtureTypes(match.value, candidate.value, () => --remaining >= 0, { union: true });
          if (same === undefined) return exhausted;
          if (!same || match.ambiguity || candidate.ambiguity) {
            match = { value: match.value, ambiguity: at + ' неоднозначная фикстура ' + type };
          }
          if (fixtureType(match.value) || fixtureType(candidate.value)) multipleModels = true;
        }
        if (multipleModels && match && !match.ambiguity && !explicitType(match.value) && !isOpaque(match.value)) {
          match = { value: typedModel({ ...match.value as FixtureObject }, type) };
        }
        cache.set(value, match ?? bad);
        return match ?? bad;
      }
      if (def?.kind === 'Model' || def?.kind === 'Record') {
        if (!object) return bad;
        const record = def.kind === 'Record', fields = properties(type);
        const normalized = fixtureType(value);
        if (!record && normalized && normalized !== type &&
            types.get(normalized)?.kind === 'Model' && accepts(type, normalized)) {
          return check(value, normalized, null, at, level + 1);
        }
        const tagged = !record && !fields.has('$type') && Object.hasOwn(value, '$type');
        const selected = tagged ? value.$type : explicitType(value);
        if (tagged || selected !== undefined) {
          if (typeof selected !== 'string') return bad;
          const child = types.get(selected);
          if (record || child?.kind !== 'Model' || child.anonymous || child.template || !accepts(type, selected)) return bad;
          if (selected !== type) return check(value, selected, null, at, level + 1);
        }
        const keys = Object.keys(value);
        if ((remaining -= keys.length + fields.size) < 0) return exhausted;
        // У пересечения модели и словаря остаются явные поля. Индексатор
        // задаёт тип дополнительных ключей.
        for (const prop of fields.values()) {
          if (!prop.optional && !Object.hasOwn(value, prop.name)) return { error: 'Отсутствует ' + at + '.' + prop.name };
        }
        const result: FixtureObject = Object.create(null);
        let ambiguity: string | undefined;
        for (const key of keys) {
          if (tagged && key === '$type') continue;
          const prop = fields.get(key);
          if (!record && !prop) return { error: 'Неизвестное поле ' + at + '.' + key };
          const item = check(value[key], prop?.type ?? def.element!, prop, at + '.' + key, level + 1);
          if (item.error !== undefined) return item;
          ambiguity ??= item.ambiguity;
          result[key] = item.value;
        }
        return { value: record ? result : typedModel(result, type, selected), ambiguity };
      }
      const tuple = def?.elements, item = def?.element ?? arrayType(name);
      if (tuple || item) {
        if (!Array.isArray(value) || tuple && value.length !== tuple.length) return bad;
        if (def?.base) for (const id of assignable[type]) {
          if (--remaining < 0) return exhausted;
          const parent = types.get(id);
          const error = parent && constraints(value, parent, at, patterns);
          if (error) return { error };
        }
        const result: FixtureValue[] = [];
        let ambiguity: string | undefined;
        for (let i = 0; i < value.length; i++) {
          const child = check(value[i], tuple?.[i] ?? item!, null, at + '[' + i + ']', level + 1);
          if (child.error !== undefined) return child;
          ambiguity ??= child.ambiguity;
          result.push(child.value);
        }
        return { value: result, ambiguity };
      }
      return { error: 'Нет проверки JSON для ' + type + ' в ' + at };
    }
    try {
      const result = check(input, type, limit, path, depth);
      if (result.error !== undefined) return result;
      return result.ambiguity ? { error: result.ambiguity } : { value: result.value };
    } catch (error) {
      // Неудача движка не доказывает, что ветвь union неприменима.
      if (error instanceof PatternLimit) return { error: error.message, reason: 'pattern-limit', resource: 'pattern-test' };
      throw error;
    }
  }

  function mismatch(...args: Parameters<typeof normalize>) {
    return normalize(...args).error;
  }

  // В каждой позиции раскрываем сразу все оставшиеся типы. Общий подтип
  // обходим один раз, но отсутствие поля в любой ветви отвергает весь путь.
  function walk(binding: Binding, fields: readonly string[], mode: 'reference' | 'flow' | 'parent') {
    let { type, value, origin } = binding;
    let ids = [fixtureType(value) ?? type], optional: string | undefined, throughUnion = false;
    for (const field of fields) {
      if (mode === 'reference' && ['constructor', 'prototype', '__proto__'].includes(field)) {
        return { error: 'Запрещённое поле ' + field };
      }
      const { leaves, pending } = expand(ids, true), next = new Set<string>();
      throughUnion ||= pending.size !== leaves.length;
      for (const id of leaves) {
        const def = types.get(id);
        let property: { type?: string; optional?: boolean } | undefined = properties(id).get(field);
        if (mode !== 'flow' && !property) {
          if (def?.kind === 'Record') property = { type: def.element, optional: true };
          else if (def?.kind === 'Tuple' || def?.kind === 'Array' || mode === 'reference' && arrayType(id)) {
            const tuple = def?.elements;
            if (!/^(?:0|[1-9]\d*)$/.test(field) || Number(field) >= (tuple?.length ?? 0xffffffff)) {
              return { error: 'Недопустимый индекс ' + id + '.' + field };
            }
            property = { type: tuple?.[Number(field)] ?? def?.element ?? arrayType(id), optional: !tuple };
          }
        }
        if (!property?.type) return { error: 'Неизвестное поле ' + id + '.' + field };
        if (property.optional) optional ??= field;
        next.add(property.type);
      }
      if (!next.size) return { error: 'Нет вариантов для поля ' + field };
      if (mode === 'reference') {
        if (value !== undefined && (value === null || !Object.hasOwn(value, field))) {
          return { error: 'У значения отсутствует поле ' + field };
        }
        if (value === undefined && optional) return { error: 'Нужна фикстура для ' + field };
        value = (value as Record<string, unknown> | undefined)?.[field];
        origin += '.' + field;
      }
      const actual = fixtureType(value);
      ids = actual ? [actual] : [...next];
    }
    return { ids, value, origin, optional, throughUnion };
  }

  function flowTypes(type: string, field?: unknown, { parent, each, optional }: FlowOptions = {}) {
    let sources: string[];
    if (field === undefined) sources = sourceTypes(type);
    else {
      if (typeof field !== 'string' || !field.length) return;
      const path = walk({ type, origin: '' }, field.split('.'), parent ? 'parent' : 'flow');
      // Только чтение внутри объединения требует обязательного пути.
      // Объединение на конце раскрываем для проверки совместимости.
      if (!path.ids || path.throughUnion && (optional || path.optional)) return;
      sources = expand(path.ids, true).leaves;
    }
    if (!sources.length) return;
    if (!each) return sources;
    const arrays = sources.map(id => types.get(id));
    if (!arrays.every(t => t?.kind === 'Array')) return [];
    return expand(arrays.map(t => t.element), true).leaves;
  }

  // Без фикстуры или однозначного варианта не выбираем тип первой ветви.
  // Для ссылки с несколькими возможными типами проверим их у получателя.
  function project(binding: Binding, fields: readonly string[]): Projection {
    if (fields.length > 64) return { error: 'Слишком глубокая ссылка на ' + binding.origin };
    const { ids, value, error } = walk(binding, fields, 'reference');
    if (error !== undefined) return { error };
    const { origin = binding.origin, origins } = projectOrigin(binding, fields);
    const type = ids.length === 1 ? ids[0] : 'unknown';
    if (fields.length && (ids.length > 1 || types.get(type)?.kind === 'Union')) {
      const { leaves } = expand(ids, true);
      if (!leaves.length) return { error: 'Нет вариантов для ' + origin };
      return { type, value, origin, origins, alternatives: leaves };
    }
    return { type, value, origin, origins };
  }

  function referenceType(expected: string, record: Pick<Binding, 'type' | 'alternatives'>) {
    if (accepts(expected, record.type)) return record.type;
    if (record.alternatives?.length && record.alternatives.every(id => accepts(expected, id))) return expected;
  }

  function targetTypes(type: string, field: string) {
    return walk({ type, origin: '' }, field.split('.'), 'parent').ids;
  }

  return {
    known, accepts, normalize, mismatch, project, flowTypes, targetTypes, referenceType, assignable, types, variants, properties,
    valueKind, memberValue, scalar,
  };
}
