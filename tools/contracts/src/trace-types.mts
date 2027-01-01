import { isDeepStrictEqual as equal } from 'node:util';
import { patternTest, type PatternTest } from './pattern-test.mjs';
import { ancestorTable, inherits } from './ancestry.mjs';
import { compareNumbers, isNumeric, parseInteger, parseIntegerObject, type Numeric } from './exact.mjs';
import { discriminatorKey, fixtureSubtypes } from './fixture-subtypes.mjs';
import { explicitType, fixtureType, inferredType, isOpaque, opaqueValue, sameFixtureTypes, typedModel,
  type FixtureObject, type FixtureValue } from './fixture-values.mjs';
import { projectOrigin, type Origin } from './trace-origin.mjs';
import type { Constraints, Parameter, SourceLocation, Spec, SpecType } from './model.mjs';

interface Ambiguity { message: string; path: string }
type Decoded = { value: FixtureValue; ambiguity?: Ambiguity; error?: never; reason?: never; resource?: never };
type Rejected = { error: string; path: string; reason?: 'type-limit' | 'pattern-limit'; resource?: 'normalization-work' | 'normalization-depth' |
  'pattern-test'; unknownField?: true; value?: never; ambiguity?: never };
type Check = Decoded | Rejected;
export type NormalizationMemo = Map<string, Map<unknown, Check>>;
export type Normalized = Omit<Decoded, 'ambiguity'> | Omit<Rejected, 'unknownField'>;
type Normalize = (input: unknown, type: string, limit?: Constraints, path?: string, depth?: number,
  memo?: NormalizationMemo) => Normalized;
export type TypeIndex = ReturnType<typeof typeIndex>;
export type SelectFixtureSubtype = (id: string, source?: SourceLocation) => void;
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

type Discriminator = string | number | boolean | null;
type ModelMode = 'normal' | 'inferred' | 'ancestor';
interface TemplateShape {
  typeTag: 'marker' | 'field' | 'mixed';
  model?: string;
  discriminators: Map<string, Map<unknown, string | undefined>>;
}

const subtypeSources = new WeakMap<Pick<Spec, 'types'>, SpecType[]>();
export function useFixtureSubtypeSource(projection: Pick<Spec, 'types'>, source: Pick<Spec, 'types'>) {
  subtypeSources.set(projection, source.types);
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
export function arrayType(name: string) {
  if (name.startsWith('(') && name.endsWith(')[]')) return name.slice(1, -3);
  return name.endsWith('[]') ? name.slice(0, -2) : /^Array<(.+)>$/.exec(name)?.[1];
}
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
      if (match === undefined) throw new PatternLimit(path);
      if (!match) return path + ' нарушает pattern=' + spec.pattern;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return path + ' использует некорректный @pattern';
    }
  }
}

class PatternLimit extends Error {
  constructor(readonly path: string) { super(path + ' превышен лимит проверки @pattern'); }
}

export function typeIndex(ir: Pick<Spec, 'types'>, selectSubtype?: SelectFixtureSubtype) {
  let source: SourceLocation | undefined;
  function atSource<T>(location: SourceLocation | undefined, check: () => T): T {
    if (!selectSubtype) return check();
    const previous = source;
    source = location;
    try { return check(); }
    finally { source = previous; }
  }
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
  const full = subtypeSources.get(ir);
  const subtypeTypes = full ? new Map(full.map(type => [type.id, type])) : types;
  const subtypeAncestry = full ? ancestorTable(subtypeTypes) : assignable;
  const inferSubtype = fixtureSubtypes(subtypeTypes, subtypeAncestry, discriminator, literal, normalizationCaps.work);
  // В частичном прогоне выбор варианта видит все декларации, правила
  // по-прежнему берутся из проекции. Проверяем блокировку после декодирования.
  const fullNormalize: Normalize | undefined = full && selectSubtype ?
    typeIndex({ types: full }, id => selectSubtype(id, source)).normalize : undefined;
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
    if (fullNormalize) return fullNormalize(input, type, limit, path, depth, memo);
    let remaining: number = normalizationCaps.work;
    const exhausted: Rejected = { error: path + ' превышен бюджет проверки фикстуры', path,
      reason: 'type-limit', resource: 'normalization-work' };
    const spend = (count: number) => (remaining -= count) >= 0;
    function check(raw: unknown, type: string, spec: Constraints | null | undefined, at: string, level: number,
        mode: ModelMode = 'normal', chosen = false): Check {
      if (--remaining < 0) return exhausted;
      if (level > normalizationCaps.depth) return { error: at + ' слишком глубокий тип', path: at,
        reason: 'type-limit', resource: 'normalization-depth' };
      const def = types.get(type);
      // Скаляр и его предки описывают одно значение. Цепочка расходует
      // бюджет работы, но не увеличивает глубину вложенности данных.
      let base = type, schema = def, ancestors: (SpecType | undefined)[] | undefined;
      while (schema?.kind === 'Scalar' && schema.base && !builtins.has(baseName(base))) {
        if (--remaining < 0) return exhausted;
        if (ancestors && ancestors.length >= types.size) return { error: at + ' циклический базовый тип', path: at, reason: 'type-limit' };
        base = schema.base;
        schema = types.get(base);
        (ancestors ??= []).push(schema);
      }
      const result = decode(raw, base, schema, at, level, type, mode, chosen);
      if (result.error !== undefined) return result;
      // Ограничения базового типа проверяются первыми. У исходного
      // скаляра сохраняется приоритет ограничения конкретного поля.
      if (ancestors) for (let i = ancestors.length - 1; i >= 0; i--) {
        const ancestor = ancestors[i];
        const error = ancestor && constraints(result.value, ancestor, at, patterns);
        if (error) return { error, path: at };
      }
      const error = (spec && constraints(result.value, spec, at, patterns)) ||
        (def && constraints(result.value, def, at, patterns));
      return error ? { error, path: at } : result;
    }

    // При выводе подтипа сохраняем ограничения переопределённых полей
    // и проверяем весь путь наследования. Вложенную номинальную модель
    // проверяем с её фактическим типом, включая лишние для предка поля.
    function ancestorFields(value: FixtureObject, def: SpecType, at: string, level: number): Rejected | undefined {
      const fields = properties(def.id), seen = new Set([def.id]);
      let parent = def.base;
      while (parent) {
        if (!spend(1)) return exhausted;
        const base = types.get(parent);
        if (base?.kind !== 'Model' || seen.has(parent)) return { error: at + ' ожидает модель ' + parent, path: at };
        seen.add(parent);
        const error = constraints(value, base, at, patterns);
        if (error) return { error, path: at };
        for (const prop of base.properties ?? []) {
          if (!spend(1)) return exhausted;
          if (prop.inherited) continue;
          const field = at + '.' + prop.name;
          if (!Object.hasOwn(value, prop.name)) {
            if (!prop.optional) return { error: 'Отсутствует ' + field, path: field };
            continue;
          }
          const item = value[prop.name];
          if (fields.get(prop.name)?.type === prop.type) {
            const error = constraints(item, prop, field, patterns);
            if (error) return { error, path: field };
            continue;
          }
          const verified = check(item, prop.type, prop, field, level + 1, 'ancestor');
          if (verified.error !== undefined) return verified;
          const same = sameFixtureTypes(item, verified.value, () => spend(1), { union: true });
          if (same === undefined) return exhausted;
          if (verified.ambiguity || !same || fixtureType(item) !== fixtureType(verified.value)) {
            return { error: field + ' ожидает ' + prop.type, path: field };
          }
        }
        parent = base.base;
      }
    }

    function decode(value: unknown, type: string, def: SpecType | undefined, at: string, level: number, scalar: string,
        mode: ModelMode, chosen: boolean): Check {
      const bad = { error: at + ' ожидает ' + type, path: at };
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
          return check(value, normalized, null, at, level + 1, mode);
        }
        const key = mode + ':' + level + ':' + type;
        if (!memo.has(key)) memo.set(key, new Map());
        const cache = memo.get(key)!;
        const cached = cache.get(value);
        if (cached) return cached;
        let match: Decoded | undefined, multipleModels = false, extra: Rejected | undefined;
        for (const branch of variants(type)) {
          const candidate = check(value, branch, null, at, level + 1, mode);
          if (candidate.reason) return candidate;
          if (candidate.error !== undefined) {
            if (candidate.unknownField) extra ??= candidate;
            continue;
          }
          if (!match) { match = candidate; continue; }
          // У третьей и последующих ветвей возможна другая трактовка
          // маркера. Сравниваем и вложенные позиции, пока есть бюджет.
          const same = sameFixtureTypes(match.value, candidate.value, () => --remaining >= 0, { union: true });
          if (same === undefined) return exhausted;
          if (!same || match.ambiguity || candidate.ambiguity) {
            match = { value: match.value, ambiguity: { message: at + ' неоднозначная фикстура ' + type, path: at } };
          }
          if (fixtureType(match.value) || fixtureType(candidate.value)) multipleModels = true;
          if (!match.ambiguity && inferredType(candidate.value)) match = candidate;
        }
        if (multipleModels && match && !match.ambiguity && !explicitType(match.value) && !inferredType(match.value) && !isOpaque(match.value)) {
          match = { value: typedModel({ ...match.value as FixtureObject }, type) };
        }
        cache.set(value, match ?? extra ?? bad);
        return match ?? extra ?? bad;
      }
      if (def?.kind === 'Model' || def?.kind === 'Record') {
        if (!object) return bad;
        const record = def.kind === 'Record', fields = properties(type);
        const normalized = fixtureType(value);
        if (!record && normalized && normalized !== type &&
            types.get(normalized)?.kind === 'Model' && accepts(type, normalized)) {
          return check(value, normalized, null, at, level + 1, mode);
        }
        const tagged = !record && !fields.has('$type') && Object.hasOwn(value, '$type');
        const selected = tagged ? value.$type : explicitType(value);
        if (tagged || selected !== undefined) {
          if (typeof selected !== 'string') return bad;
          const child = types.get(selected);
          if (record || child?.kind !== 'Model' || child.anonymous || child.template || !accepts(type, selected)) return bad;
          if (selected !== type) return check(value, selected, null, at, level + 1, mode);
        }
        const keys = Object.keys(value);
        if ((remaining -= keys.length + fields.size) < 0) return exhausted;
        // У пересечения модели и словаря остаются явные поля. Индексатор
        // задаёт тип дополнительных ключей.
        for (const prop of fields.values()) {
          if (!prop.optional && !Object.hasOwn(value, prop.name)) {
            const path = at + '.' + prop.name;
            return { error: 'Отсутствует ' + path, path };
          }
        }
        const result: FixtureObject = Object.create(null);
        let ambiguity: Ambiguity | undefined;
        function extraField(error: Rejected): Check {
          if (record || tagged || normalized || chosen || mode === 'ancestor') return error;
          const child = inferSubtype(type, fields, value as Record<string, unknown>, spend);
          if (remaining < 0) return exhausted;
          if (!child) return error;
          return types.has(child) ? check(value, child, null, at, level, 'inferred', true) : error;
        }
        for (const key of keys) {
          if (tagged && key === '$type') continue;
          const prop = fields.get(key);
          const path = at + '.' + key;
          if (!record && !prop) return extraField({ error: 'Неизвестное поле ' + path, path, unknownField: true });
          const item = check(value[key], prop?.type ?? def.element!, prop, path, level + 1, mode);
          if (item.error !== undefined) return item.unknownField ? extraField(item) : item;
          ambiguity ??= item.ambiguity;
          result[key] = item.value;
        }
        if (!record && mode === 'inferred') {
          const error = ancestorFields(result, def, at, level);
          if (error) return error;
        }
        return { value: record ? result : typedModel(result, type, selected, chosen || !!inferredType(value)), ambiguity };
      }
      const tuple = def?.elements, item = def?.element ?? arrayType(name);
      if (tuple || item) {
        if (!Array.isArray(value) || tuple && value.length !== tuple.length) return bad;
        if (def?.base) for (const id of assignable[type]) {
          if (--remaining < 0) return exhausted;
          const parent = types.get(id);
          const error = parent && constraints(value, parent, at, patterns);
          if (error) return { error, path: at };
        }
        const result: FixtureValue[] = [];
        let ambiguity: Ambiguity | undefined;
        for (let i = 0; i < value.length; i++) {
          const child = check(value[i], tuple?.[i] ?? item!, null, at + '[' + i + ']', level + 1, mode);
          if (child.error !== undefined) return child;
          ambiguity ??= child.ambiguity;
          result.push(child.value);
        }
        return { value: result, ambiguity };
      }
      return { error: 'Нет проверки JSON для ' + type + ' в ' + at, path: at };
    }
    try {
      const result = check(input, type, limit, path, depth);
      if (result.error !== undefined) {
        const { unknownField, ...failure } = result;
        return failure;
      }
      if (result.ambiguity) return { error: result.ambiguity.message, path: result.ambiguity.path };
      if (selectSubtype && result.value !== null && typeof result.value === 'object') {
        // Нормализация уже ограничила глубину. Обходим данные по одному
        // ребёнку, считая каждое поле и элемент ровно один раз.
        let scanRemaining = normalizationCaps.work;
        function inspect(item: object, level: number): boolean {
          if (level > normalizationCaps.depth) return false;
          const type = fixtureType(item);
          if (type !== undefined) selectSubtype?.(type, source);
          const children = Array.isArray(item) ? item : Object.values(item);
          if ((scanRemaining -= children.length) < 0) return false;
          for (let i = 0; i < children.length; i++) {
            const child = children[i];
            if (child !== null && typeof child === 'object' && !inspect(child, level + 1)) return false;
          }
          return true;
        }
        if (!inspect(result.value, depth)) return exhausted;
      }
      return { value: result.value };
    } catch (error) {
      // Неудача движка не доказывает, что ветвь union неприменима.
      if (error instanceof PatternLimit) return { error: error.message, path: error.path, reason: 'pattern-limit', resource: 'pattern-test' };
      throw error;
    }
  }

  function mismatch(...args: Parameters<typeof normalize>) {
    return normalize(...args).error;
  }

  function discriminator(type: string): Discriminator | undefined {
    return literal(type) ? JSON.parse(type) : memberValue(type);
  }

  const templateShapes = new Map<string, TemplateShape | undefined>();
  function templateShape(type: string) {
    if (templateShapes.has(type)) return templateShapes.get(type);
    templateShapes.set(type, undefined);
    const { leaves, empty } = union(type);
    if (empty) return;
    // null заведомо не принимает объект. Остальные немодельные ветви
    // оставляем в общей проверке пути (например, unknown или Record).
    const models = leaves.filter(id => baseName(id) !== 'null');
    if (!models.length) return;
    let marked = 0;
    for (const id of models) {
      if (types.get(id)?.kind !== 'Model') return;
      if (!properties(id).has('$type')) marked++;
    }
    const result: TemplateShape = {
      typeTag: marked === models.length ? 'marker' : marked === 0 ? 'field' : 'mixed',
      ...(models.length === 1 && leaves.length > 1 && { model: models[0] }),
      discriminators: new Map(),
    };
    templateShapes.set(type, result);
    if (models.length < 2) return result;
    let remaining: number = normalizationCaps.work;
    for (const [field, prop] of properties(models[0])) {
      if (--remaining < 0) return result;
      if (prop.optional || discriminator(prop.type) === undefined) continue;
      const byValue = new Map<unknown, string | undefined>();
      function save(key: unknown, id: string) {
        byValue.set(key, byValue.has(key) ? undefined : id);
      }
      let i = 0;
      for (; i < models.length; i++) {
        if (--remaining < 0) return result;
        const id = models[i];
        const prop = properties(id).get(field);
        if (!prop || prop.optional) break;
        const value = discriminator(prop.type);
        if (value === undefined) break;
        // Литерал различает знаки нуля. У члена enum проверка использует ===.
        if (value === 0 && !literal(prop.type)) {
          save(0, id);
          save(discriminatorKey(-0), id);
        } else save(discriminatorKey(value), id);
      }
      if (i === models.length && byValue.size > 1) result.discriminators.set(field, byValue);
    }
    return result;
  }

  function templateVariant(type: string, value: Record<string, unknown>, spend: (count: number) => boolean) {
    const shape = templateShape(type);
    if (!shape) return;
    const { typeTag, discriminators } = shape;
    if (typeTag !== 'field' && Object.hasOwn(value, '$type')) {
      if (typeTag === 'mixed') return;
      const name = value.$type;
      const model = typeof name === 'string' ? types.get(name) : undefined;
      if (model?.kind === 'Model' && !model.anonymous && !model.template && accepts(type, model.id)) return model.id;
      return;
    }
    if (shape.model || !discriminators.size) return shape.model;
    if (!spend(1)) return;
    const keys = Object.keys(value);
    if (!spend(keys.length)) return;
    let selected: string | undefined, shared = false;
    for (const field of keys) {
      const byValue = discriminators.get(field);
      if (!byValue) continue;
      const key = discriminatorKey(value[field]);
      if (!byValue.has(key)) return;
      const match = byValue.get(key);
      if (selected && match && selected !== match) return;
      selected ??= match;
      shared ||= match === undefined;
    }
    if (!selected || !shared) return selected;
    if (!spend(keys.length)) return;
    const fields = properties(selected);
    for (const field of keys) {
      if (!discriminators.has(field)) continue;
      const type = fields.get(field)!.type;
      const expected = discriminator(type);
      if (!(literal(type) ? Object.is(value[field], expected) : value[field] === expected)) return;
    }
    return selected;
  }

  // В каждой позиции проверяем поле во всех оставшихся вариантах.
  // Только для собранного шаблона выбор варианта учитывает его данные.
  function walk(binding: Binding, fields: readonly string[], mode: 'reference' | 'flow' | 'parent',
      select?: (type: string, value: Record<string, unknown>) => string | undefined, verified?: unknown) {
    let { type, value, origin } = binding;
    let ids = [mode === 'reference' ? fixtureType(value) ?? type : type], optional: string | undefined, throughUnion = false;
    for (const field of fields) {
      if (mode === 'reference' && ['constructor', 'prototype', '__proto__'].includes(field)) {
        return { error: 'Запрещённое поле ' + field };
      }
      const inferred = inferredType(verified);
      const selected = inferred && ids.every(id => accepts(id, inferred)) ? inferred
        : select && ids.length === 1 && isObject(value) ? select(ids[0], value) : undefined;
      const { leaves, pending, empty } = select && !selected && ids.length === 1 && types.get(ids[0])?.kind === 'Union'
        ? union(ids[0]) : expand(selected ? [selected] : ids, true);
      if (empty) return { error: 'Нет вариантов для поля ' + field };
      const next = new Set<string>();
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
        origin += '.' + field;
      }
      if (mode === 'reference' || select) value = (value as Record<string, unknown> | undefined)?.[field];
      verified = (verified as Record<string, unknown> | undefined)?.[field];
      const actual = mode === 'reference' ? fixtureType(value) : undefined;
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

  function templateTargets(type: string, value: unknown) {
    const selected = new WeakMap<object, Map<string, string | undefined>>();
    let verified: Normalized | undefined;
    let remaining: number = normalizationCaps.work;
    const spend = (count: number) => (remaining -= count) >= 0;
    function select(id: string, object: Record<string, unknown>) {
      let byType = selected.get(object);
      if (!byType) selected.set(object, byType = new Map());
      if (!byType.has(id)) {
        const union = types.get(id)?.kind === 'Union';
        const variant = union || Object.hasOwn(object, '$type') ? templateVariant(id, object, spend) : undefined;
        if (!verified && !Object.hasOwn(object, '$type')) {
          const candidates = variant ? [variant] : union ? variants(id) : [id];
          for (const candidate of candidates) {
            if (!spend(1)) break;
            if (types.get(candidate)?.kind === 'Model' && inferSubtype(candidate, properties(candidate), object, spend)) {
              verified = normalize(value, type);
              break;
            }
          }
        }
        byType.set(id, variant);
      }
      return byType.get(id);
    }
    return (field: string) => {
      const binding = { type, value, origin: '' }, path = field.split('.');
      const previous = verified;
      const target = walk(binding, path, 'parent', select, previous?.value);
      // При первом найденном дискриминаторе проверка всего шаблона уже
      // знает, принял ли его исходный тип и какой подтип сохранился.
      return verified?.value && verified !== previous ? walk(binding, path, 'parent', select, verified.value).ids : target.ids;
    };
  }

  return {
    known, accepts, normalize, mismatch, project, flowTypes, targetTypes, templateTargets, referenceType, assignable, types, variants, properties,
    valueKind, memberValue, scalar, atSource,
  };
}
