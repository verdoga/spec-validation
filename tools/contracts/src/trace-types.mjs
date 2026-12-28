import { isDeepStrictEqual as equal } from 'node:util';

const bounds = {
  int8: [-128, 127], uint8: [0, 255], int16: [-32768, 32767], uint16: [0, 65535],
  int32: [-2147483648, 2147483647], uint32: [0, 4294967295],
  int64: [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
  uint64: [0, Number.MAX_SAFE_INTEGER],
};

// Вне точности JSON остаются целые значения int64 и uint64.
// Здесь нужны только доказанные границы самого типа.
export function integerRange(name) {
  if (name === 'safeint') return [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER];
  if (name === 'uint64') return [0, Infinity];
  if (name !== 'int64') return bounds[name];
}
const numerics = new Set(['float', 'float32', 'float64', 'numeric', 'decimal', 'decimal128']);
const integer = new Set([...Object.keys(bounds), 'integer', 'safeint']);
const dates = new Set(['plainDate', 'plainTime', 'utcDateTime', 'offsetDateTime']);
const builtins = new Set([...integer, ...numerics, ...dates, 'string', 'boolean', 'unknown', 'null', 'void']);
const literal = name => /^(?:true|false|null|-?\d+(?:\.\d+)?|"(?:[^"\\]|\\.)*")$/.test(name);
const baseName = name => name.replace(/^TypeSpec\./, '');
const arrayType = name => name.endsWith('[]') ? name.slice(0, -2) : /^Array<(.+)>$/.exec(name)?.[1];
const enumType = name => name.slice(0, name.lastIndexOf('.'));

function isDate(name, value) {
  if (typeof value !== 'string') return false;
  const [day, time, ...extra] = value.split('T');
  if (extra.length) return false;
  const clock = /^([01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?$/;
  if (name === 'plainTime') return clock.test(value);
  if (!/^\d{4}-\d\d-\d\d$/.test(day) || !Number.isFinite(Date.parse(day))
    || new Date(day).toISOString().slice(0, 10) !== day) return false;
  if (name === 'plainDate') return time === undefined;
  if (!time) return false;
  const suffix = name === 'utcDateTime' ? /Z$/ : /(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
  return suffix.test(time) && clock.test(time.replace(suffix, ''));
}

function constraints(value, spec, path) {
  const size = typeof value === 'string' ? [...value].length : value?.length;
  const checks = typeof value === 'number'
    ? [['minValue', value < spec.minValue], ['maxValue', value > spec.maxValue],
       ['minValueExclusive', value <= spec.minValueExclusive], ['maxValueExclusive', value >= spec.maxValueExclusive]]
    : typeof value === 'string'
      ? [['minLength', size < spec.minLength], ['maxLength', size > spec.maxLength]]
      : Array.isArray(value) ? [['minItems', size < spec.minItems], ['maxItems', size > spec.maxItems]] : [];
  for (const [key, failed] of checks) {
    if (failed) return path + ' нарушает ' + key + '=' + spec[key];
  }
  if (typeof value === 'string' && spec.pattern !== undefined) {
    try {
      if (!new RegExp(spec.pattern, 'u').test(value)) return path + ' нарушает pattern=' + spec.pattern;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return path + ' использует некорректный @pattern';
    }
  }
}

export function typeIndex(ir) {
  const types = new Map(ir.types.map(type => [type.id, type]));
  function members(name) {
    const owner = types.get(enumType(name));
    return owner?.kind === 'Enum' && owner.members.includes(name) ? owner : undefined;
  }
  function known(type) {
    const name = baseName(type);
    const item = arrayType(name);
    return builtins.has(name) || literal(name) || types.has(type) || !!members(type) || (item && known(item));
  }

  function ancestors(name) {
    const chain = [];
    let base = types.get(name)?.base;
    while (base && !chain.includes(base)) {
      chain.push(base);
      base = types.get(base)?.base;
    }
    return chain;
  }
  const assignable = Object.fromEntries([...types.keys()].map(id => [id, ancestors(id)]));

  function accepts(expected, actual, depth = 0) {
    if (depth > 64) return false;
    if (expected === actual || expected === 'unknown') return true;
    const def = types.get(expected);
    if (def?.kind === 'Union') return def.variants.some(v => accepts(v, actual, depth + 1));
    if (def?.kind === 'Enum' && def.members.includes(actual)) return true;
    if (literal(actual)) return !mismatch(JSON.parse(actual), expected);
    if (assignable[actual]?.includes?.(expected)) return true;
    if (expected === 'integer' && integer.has(actual)) return true;
    if (expected === 'numeric' && (integer.has(actual) || numerics.has(actual))) return true;
    return false;
  }

  function mismatch(value, type, limit = {}, path = '$', depth = 0) {
    if (depth > 64) return path + ' слишком глубокий тип';
    const name = baseName(type), def = types.get(type);
    const recur = (v, t, more = {}, at = path) => mismatch(v, t, more, at, depth + 1);
    const bad = path + ' ожидает ' + type;
    const failed = constraints(value, limit, path) || (def && constraints(value, def, path));
    if (failed) return failed;
    if (name === 'unknown') return;
    if (literal(name)) return equal(value, JSON.parse(name)) ? undefined : bad;
    if (dates.has(name)) return isDate(name, value) ? undefined : bad;
    if (['boolean', 'string'].includes(name)) return typeof value === name ? undefined : bad;
    if (integer.has(name)) {
      const pair = bounds[name];
      return Number.isSafeInteger(value) && (!pair || (value >= pair[0] && value <= pair[1])) ? undefined : bad;
    }
    if (numerics.has(name)) return Number.isFinite(value) ? undefined : bad;
    if (def?.kind === 'Scalar') {
      if (!def.base) return 'Непрозрачный скаляр ' + type + ' не имеет JSON-представления';
      return recur(value, def.base);
    }
    if (def?.kind === 'Union') return def.variants.some(v => !recur(value, v)) ? undefined : bad;
    if (def?.kind === 'Enum') return def.values.includes(value) ? undefined : bad;
    const member = members(type);
    if (member) return value === member.values[member.members.indexOf(type)] ? undefined : bad;
    if (def?.kind === 'Tuple') {
      if (!Array.isArray(value) || value.length !== def.elements.length) return bad;
      for (let i = 0; i < value.length; i++) {
        const error = recur(value[i], def.elements[i], {}, path + '[' + i + ']');
        if (error) return error;
      }
      return;
    }
    if (def?.kind === 'Record') {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return bad;
      for (const [k,v] of Object.entries(value)) {
        const error = recur(v, def.element, {}, path + '.' + k);
        if (error) return error;
      }
      return;
    }
    const item = def?.element ?? arrayType(name);
    if (item) {
      if (!Array.isArray(value)) return bad;
      if (def?.base) {
        for (const id of assignable[type]) {
          const parent = types.get(id);
          const violation = parent && constraints(value, parent, path);
          if (violation) return violation;
        }
      }
      for (let i = 0; i < value.length; i++) {
        const error = recur(value[i], item, {}, path + '[' + i + ']');
        if (error) return error;
      }
      return;
    }
    if (def?.kind === 'Model') {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return bad;
      for (const prop of def.properties) {
        const field = path + '.' + prop.name;
        if (!Object.hasOwn(value, prop.name)) {
          if (!prop.optional) return 'Отсутствует ' + field;
          continue;
        }
        const error = recur(value[prop.name], prop.type, prop, field);
        if (error) return error;
      }
      for (const key of Object.keys(value)) {
        if (!def.properties.some(p => p.name === key)) return 'Неизвестное поле ' + path + '.' + key;
      }
      return;
    }
    return 'Нет проверки JSON для ' + type + ' в ' + path;
  }

  // Даже для результата без фикстуры у ссылки есть объявленный тип и происхождение.
  function project(binding, fields) {
    let { type, value, origin } = binding;
    for (const field of fields) {
      const property = types.get(type)?.properties?.find(p => p.name === field);
      if (!property) return { error: 'Неизвестное поле ' + type + '.' + field };
      if (value !== undefined && !Object.hasOwn(value, field)) {
        return { error: 'У значения отсутствует поле ' + field };
      }
      if (value === undefined && property.optional) return { error: 'Нужна фикстура для необязательного ' + field };
      value = value?.[field];
      type = property.type;
      origin += '.' + field;
    }
    return { type, value, origin };
  }

  return { known, accepts, mismatch, project, assignable };
}
