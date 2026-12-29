import { compareNumbers, isNumeric, numberKey, numberSize } from './exact.mjs';
import { fixtureType, isOpaque } from './fixture-values.mjs';

export const unknown = Symbol('нет наблюдения'), missing = Symbol('нет поля');
export const unavailable = x => x === unknown || x === missing || x === undefined;
export const record = x => x !== null && typeof x === 'object' && !Array.isArray(x) && !isNumeric(x) && !isOpaque(x);
export const primitive = x => x === null || ['string', 'number', 'boolean'].includes(typeof x);
export const own = (x, key) => x !== null && typeof x === 'object' && !isNumeric(x) && !isOpaque(x) && Object.hasOwn(x, key);
export const valueType = x => x === null ? 'null' : Array.isArray(x) ? 'array' :
  isNumeric(x) ? 'number' : isOpaque(x) ? 'opaque' : typeof x;
export const issue = (code, path, message) => ({ code, path, message, severity: 'error' });

export const roots = new Set(('arg result state old new vars steps event index time ' +
  'self parent history iteration').split(' '));
export const blocked = new Set(['__proto__', 'prototype', 'constructor']);
export const validPath = p => typeof p === 'string' && p.length <= 2048 &&
  p.split('.').every(k => /^[\p{L}\p{N}_$-]+$/u.test(k) && !blocked.has(k));
export const validName = x => validPath(x) && !x.includes('.') && !/^[-\p{N}]/u.test(x) &&
  !roots.has(x) && x !== 'item' && x !== 'acc';

export const bool = x => typeof x === 'boolean' ? x : unknown;
export const negate = x => bool(x) === unknown ? unknown : !x;
export const and = (a, b) => a === false || b === false ? false : a === true && b === true ? true : unknown;
export const or = (a, b) => a === true || b === true ? true : a === false && b === false ? false : unknown;

export function read(obj, path, root = true) {
  for (const key of path.split('.')) {
    if (!own(obj, key)) return root || unavailable(obj) ? unknown : missing;
    obj = obj[key];
    root = false;
  }
  return obj === undefined || typeof obj === 'number' && !Number.isFinite(obj) ? unknown : obj;
}

// Один счётчик на всю проверку, в том числе на функции, ключи и вложенные обходы.
export function budget() {
  let left = 100000;
  const spend = (n = 1) => (left -= n) >= 0;
  const text = s => s.length <= 65536 && spend(Math.floor(s.length / 64));

  // Общие поддеревья считаются по развёрнутому размеру. Повторный обход не нужен.
  // Например, reduce с acc = [acc, acc] может построить огромный JSON за 30 шагов.
  const sizes = new WeakMap();
  function size(x, depth = 0) {
    if (depth > 64 || unavailable(x)) return;
    if (typeof x === 'string') return x.length <= 65536 ? [1 + Math.floor(x.length / 64), 0] : undefined;
    if (isNumeric(x)) return [1 + Math.floor(numberSize(x) / 64), 0];
    if (x === null || typeof x === 'boolean') return [1, 0];
    if (typeof x !== 'object') return;
    if (sizes.has(x)) return sizes.get(x);
    sizes.set(x, undefined); // Обратная ссылка не является значением JSON.
    const array = Array.isArray(x), keys = array ? x : Object.keys(x);
    if (!spend(keys.length)) return;
    let count = 1, height = 0;
    for (let i = 0; i < keys.length; i++) {
      const field = array ? i : keys[i];
      if (array ? !Object.hasOwn(x, i) : !text(field)) return;
      const child = size(x[field], depth + 1);
      if (!child) return;
      count += child[0] + (array ? 0 : Math.floor(field.length / 64));
      height = Math.max(height, child[1] + 1);
      if (count > 100000 || height > 64) return;
    }
    const result = [count, height];
    sizes.set(x, result);
    return result;
  }

  // При сравнении данных сортируем ключи. В синтаксисе выражений порядок
  // полей литерала может влиять на результат keys и entries.
  // Числа получают общий ключ для обычного и точного представления.
  function key(x, options) {
    const tokens = [];
    function append(v, depth) {
      if (!spend() || depth > 64 || unavailable(v)) return false;
      if (isNumeric(v)) {
        const n = numberKey(v);
        // Потерянные разряды JS-целого нельзя восстановить даже для
        // сравнения с точным значением внутри массива или объекта.
        if (n === undefined || n.startsWith('unsafe:') || !text(n)) return false;
        tokens.push('n', n);
      } else if (isOpaque(v)) {
        if (!text(v.$opaque) || !text(fixtureType(v))) return false;
        tokens.push('o', JSON.stringify([fixtureType(v), v.$opaque]));
      } else if (typeof v === 'string') {
        if (!text(v)) return false;
        tokens.push(JSON.stringify(v));
      } else if (v === null || typeof v === 'boolean') tokens.push(String(v));
      else if (Array.isArray(v)) {
        tokens.push('[');
        for (let i = 0; i < v.length; i++) {
          if (!Object.hasOwn(v, i) || !append(v[i], depth + 1)) return false;
          tokens.push(',');
        }
        tokens.push(']');
      } else if (record(v)) {
        const fields = Object.keys(v);
        if (fields.length > left || !fields.every(text)) return false;
        tokens.push('{');
        for (const field of options?.preserveOrder ? fields : fields.sort()) {
          tokens.push(JSON.stringify(field), ':');
          if (!append(v[field], depth + 1)) return false;
          tokens.push(',');
        }
        tokens.push('}');
      } else return false;
      return true;
    }
    return append(x, 0) ? tokens.join('') : unknown;
  }
  function equal(a, b) {
    if (unavailable(a) || unavailable(b)) return unknown;
    if (isNumeric(a) && isNumeric(b)) {
      const order = compareNumbers(a, b);
      return order === undefined ? unknown : order === 0;
    }
    const x = key(a), y = key(b);
    return x === unknown || y === unknown ? unknown : x === y;
  }
  return { unknown, missing, blocked, spend, key, equal, fits: x => !!size(x), exhausted: () => left < 0 };
}
