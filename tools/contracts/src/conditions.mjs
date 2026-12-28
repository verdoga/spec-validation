/** JSON-AST выражений Spec. Не выполняет код проверяемого проекта. */
function equal(left, right) {
  if (left === right) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length &&
    keys.every(k => Object.hasOwn(right, k) && equal(left[k], right[k]));
}

const unknown = Symbol('нет наблюдения');
const missing = Symbol('нет поля');
const unavailable = x => x === unknown || x === missing || x === undefined;
const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const own = (x, key) => x != null && typeof x === 'object' && Object.hasOwn(x, key);
const roots = new Set('arg result state old new vars steps event index time item'.split(' '));
const blocked = new Set(['__proto__', 'prototype', 'constructor']);
const validPath = p => typeof p === 'string' && p.length <= 2048 &&
  p.split('.').every(k => /^[\p{L}\p{N}_$-]+$/u.test(k) && !blocked.has(k));
const one = new Set('not exists absent isNull count unique always eventually next'.split(' '));
const two = new Set(('implies xor eq ne lt le gt ge is isAssignable contains subset ' +
  'forAll anyOf noneOf sameInstance sameVersion sameOrigin before after until').split(' '));
const stateOps = new Set(['inState', 'entered', 'exited']);
const historyOps = new Set(['old', 'new', 'changed', 'unchanged']);
const logical = new Set(['and', 'or', 'implies', 'xor', 'not', 'always', 'eventually', 'next', 'until']);
const quantifiers = new Set(['forAll', 'anyOf', 'noneOf']);
const primitive = x => ['string', 'number', 'boolean'].includes(typeof x) || x === null;
const issue = (code, path, message) => ({ code, path, message, severity: 'error' });

function inspect(expr, { resolvePath, validState, validEvent, validType } = {}) {
  const diagnostics = [], paths = new Set();
  let budget = 2048;
  function check(x, path, depth, bound, literal = false) {
    const fail = (message, code = 'condition.shape') => diagnostics.push(issue(code, path, message));
    if (--budget === 0 || depth > 64) return fail('Превышен размер или глубина условия', 'condition.limit');
    if (budget < 0) return;
    if (primitive(x)) {
      if (typeof x === 'number' && !Number.isFinite(x)) fail('Ожидалось конечное число');
      return x === null ? 'null' : typeof x;
    }
    const child = (v, suffix, binding = bound, raw = literal) =>
      check(v, path + suffix, depth + 1, binding, raw);
    if (Array.isArray(x)) {
      for (let i = 0; i < x.length && budget > 0; ++i) child(x[i], '[' + i + ']');
      return 'array';
    }
    if (!record(x)) return fail('Ожидалось выражение JSON');
    const keys = Object.keys(x);
    if (literal) {
      for (const key of keys) {
        if (budget <= 0) break;
        child(x[key], '.' + key);
      }
      return 'object';
    }
    if (keys.length !== 1) return fail('Ожидался один оператор');
    const [op] = keys, value = x[op];
    if (op === 'literal') return child(value, '.literal', bound, true);
    if (op === 'path' || stateOps.has(op) || historyOps.has(op)) {
      const first = typeof value === 'string' ? value.split('.')[0] : '';
      if (!validPath(value) || (op === 'path' && (!roots.has(first) || (first === 'item' && !bound))) ||
          (stateOps.has(op) && !value.includes('.'))) {
        return fail('Недопустимый путь или состояние ' + String(value), 'condition.path');
      }
      if (stateOps.has(op) && validState && !validState(value)) {
        return fail('Неизвестное состояние ' + value, 'condition.path');
      }
      if (op === 'path') {
        paths.add(value);
        return resolvePath?.(value) ?? 'dynamic';
      }
      else if (stateOps.has(op)) paths.add('state.' + value.slice(0, value.lastIndexOf('.')));
      else for (const side of ['old', 'new']) if (op !== (side === 'old' ? 'new' : 'old')) paths.add(side + '.' + value);
      return ['path', 'old', 'new'].includes(op) ? 'dynamic' : 'boolean';
    }
    let args;
    if (one.has(op)) args = [value];
    else if (two.has(op) || ['within', 'and', 'or'].includes(op)) {
      const length = ['and', 'or'].includes(op) ? -1 : op === 'within' ? 3 : 2;
      if (!Array.isArray(value) || (length < 0 ? !value.length : value.length !== length)) {
        return fail('Неверное количество операндов ' + op, 'condition.arity');
      }
      args = value;
    } else return fail('Неизвестный оператор ' + op, 'condition.operator');
    const types = [];
    for (let i = 0; i < args.length && budget > 0; i++) {
      const suffix = '.' + op + (one.has(op) ? '' : '[' + i + ']');
      types.push(child(args[i], suffix, bound || (quantifiers.has(op) && i === 1)));
    }
    const expect = (i, ...allowed) => {
      if (types[i] && types[i] !== 'dynamic' && !allowed.includes(types[i])) {
        fail('Неверный тип операнда ' + (i + 1) + ' у ' + op + ', ожидался ' + allowed.join('/'), 'condition.type');
      }
    };
    if (logical.has(op)) types.forEach((_, i) => expect(i, 'boolean'));
    if (quantifiers.has(op)) { expect(0, 'array'); expect(1, 'boolean'); }
    if (['gt', 'ge', 'lt', 'le'].includes(op)) {
      expect(0, 'number', 'string');
      expect(1, ...(types[0] === 'dynamic' ? ['number', 'string'] : [types[0]]));
    }
    if (['is', 'isAssignable'].includes(op)) {
      expect(1, 'string');
      if (validType && typeof args[1] === 'string' && !validType(args[1])) {
        fail('Неизвестный тип ' + args[1], 'condition.type');
      }
    }
    if (['before', 'after', 'within'].includes(op)) {
      expect(0, 'string');
      expect(1, 'string');
      if (validEvent) for (const event of args.slice(0, 2)) {
        if (typeof event === 'string' && !validEvent(event)) fail('Неизвестное событие ' + event, 'condition.event');
      }
    }
    if (op === 'within') {
      expect(2, 'number');
      if (typeof args[2] === 'number' && args[2] < 0) fail('Отрицательный интервал времени', 'condition.type');
    }
    if (['count', 'unique', 'contains', 'subset'].includes(op)) expect(0, 'array');
    if (op === 'subset') expect(1, 'array');
    return op === 'count' ? 'number' : 'boolean';
  }
  const type = check(expr, '$', 0, false);
  if (type && !['boolean', 'dynamic'].includes(type)) diagnostics.push(issue('condition.type', '$', 'Ожидалось логическое условие'));
  return { diagnostics, paths: [...paths] };
}

export const conditionPaths = expr => inspect(expr).paths;
export const validateCondition = (expr, options) => inspect(expr, options).diagnostics;

function read(obj, path) {
  let first = true;
  for (const key of path.split('.')) {
    if (!own(obj, key)) return first || unavailable(obj) ? unknown : missing;
    obj = obj[key];
    first = false;
  }
  return obj === undefined ? unknown : obj;
}
const bool = v => typeof v === 'boolean' ? v : unknown;
const negate = a => bool(a) === unknown ? unknown : !a;
const and = (a, b) => a === false || b === false ? false : a === true && b === true ? true : unknown;
const or = (a, b) => a === true || b === true ? true : a === false && b === false ? false : unknown;

function meta(ctx, expr, value, key) {
  const address = expr?.path;
  const external = typeof address === 'string' && own(ctx.metadata, address) ? ctx.metadata[address] : undefined;
  for (const obj of [external, value]) {
    if (own(obj, key)) return obj[key];
    if (key === 'instance' && own(obj, 'id')) return obj.id;
  }
  return unknown;
}

function compute(expr, ctx, meter) {
  if (--meter.left < 0) return unknown;
  const run = (x, c = ctx) => compute(x, c, meter);
  if (primitive(expr)) return expr;
  if (Array.isArray(expr)) {
    const list = expr.map(x => run(x));
    return list.some(unavailable) ? unknown : list;
  }
  const [op] = Object.keys(expr);
  const a = expr[op];
  if (op === 'literal') return a;
  if (op === 'path') return read(ctx, a);
  if (historyOps.has(op)) {
    const start = read(ctx, 'old.' + a), end = read(ctx, 'new.' + a);
    if (op === 'old') return start;
    if (op === 'new') return end;
    if (start === unknown || end === unknown) return unknown;
    return op === 'changed' ? !equal(start, end) : equal(start, end);
  }
  if (stateOps.has(op)) {
    const i = a.lastIndexOf('.'), name = a.slice(0, i), target = a.slice(i + 1);
    const matches = slot => {
      const val = read(ctx, slot + '.' + name);
      return unavailable(val) ? unknown : val === target || val === a;
    };
    if (op === 'inState') return matches('state');
    const was = matches('old'), now = matches('new');
    return op === 'entered' ? and(negate(was), now) : and(was, negate(now));
  }
  if (op === 'or' || op === 'and') {
    const all = op === 'and';
    let value = all;
    for (const sub of a) {
      if (meter.left < 0) return unknown;
      value = (all ? and : or)(value, run(sub));
      if (value === !all) break;
    }
    return value;
  }
  if (['always', 'eventually', 'next', 'until'].includes(op)) {
    const { trace, index = 0, complete = true } = ctx;
    if (!Array.isArray(trace) || !Number.isInteger(index) || index < 0 || index >= trace.length) return unknown;
    const at = (e, i) => bool(run(e, { ...trace[i], trace, index: i, complete, item: ctx.item, assignable: ctx.assignable }));
    if (op === 'next') return index + 1 < trace.length ? at(a, index + 1) : complete ? false : unknown;
    // Сильный until. Аккумулируем истинность левой части на префиксе.
    let prefix = true, accepted = false;
    for (let i = index; i < trace.length; i++) {
      if (meter.left < 0) return unknown;
      if (op === 'always') prefix = and(prefix, at(a, i));
      else if (op === 'eventually') accepted = or(accepted, at(a, i));
      else {
        accepted = or(accepted, and(prefix, at(a[1], i)));
        prefix = and(prefix, at(a[0], i));
      }
      if (accepted === true) return true;
      if (prefix === false) return accepted;
    }
    if (!complete) return unknown;
    return op === 'always' ? prefix : accepted;
  }
  const left = run(one.has(op) ? a : a[0]);
  if (op === 'not') return negate(left);
  if (op === 'exists' || op === 'absent') {
    if (left === unknown) return unknown;
    return op === 'exists' ? left !== missing : left === missing;
  }
  if (op === 'isNull') return unavailable(left) ? unknown : left === null;
  if (op === 'count') return Array.isArray(left) ? left.length : unknown;
  if (op === 'unique' || op === 'subset') {
    const base = op === 'subset' ? run(a[1]) : left;
    if (!Array.isArray(base) || !Array.isArray(left)) return unknown;
    for (let i = 0; i < left.length; i++) {
      let found = false;
      for (let j = 0; j < (op === 'subset' ? base.length : i); j++) {
        if (--meter.left < 0) return unknown;
        if (equal(base[j], left[i])) { found = true; break; }
      }
      if (found !== (op === 'subset')) return false;
    }
    return true;
  }
  if (quantifiers.has(op)) {
    if (!Array.isArray(left)) return unknown;
    const all = op === 'forAll';
    let value = all;
    for (const item of left) {
      if (meter.left < 0) return unknown;
      value = (all ? and : or)(value, run(a[1], { ...ctx, item }));
      if (value === !all) break;
    }
    return op === 'noneOf' ? negate(value) : value;
  }
  const right = run(a[1]);
  if (op === 'implies') return or(negate(left), right);
  if (op === 'xor') return bool(left) === unknown || bool(right) === unknown ? unknown : left !== right;
  if ((unavailable(left) || unavailable(right)) && !op.startsWith('same') && op !== 'is' && op !== 'isAssignable') return unknown;
  // Точки сравнения отмечаем только после вычисления обоих операндов.
  // Правый операнд and/or может вовсе не понадобиться.
  if (meter.observed && typeof left === 'number' && typeof right === 'number'
      && ['lt', 'le', 'gt', 'ge', 'eq', 'ne'].includes(op)) meter.observed.add(expr);
  if (op === 'eq' || op === 'ne') return op === 'eq' ? equal(left, right) : !equal(left, right);
  if (['lt', 'le', 'gt', 'ge'].includes(op)) {
    if (typeof left !== typeof right || !['number', 'string'].includes(typeof left)) return unknown;
    return { lt: left < right, le: left <= right, gt: left > right, ge: left >= right }[op];
  }
  if (op === 'contains') return Array.isArray(left) ? left.some(v => equal(v, right)) : unknown;
  if (op === 'is' || op === 'isAssignable') {
    if (typeof right !== 'string') return unknown;
    const type = meta(ctx, a[0], left, 'type');
    if (['number', 'string', 'boolean', 'null', 'array', 'object'].includes(right)) {
      if (unavailable(left)) return unknown;
      return (left === null ? 'null' : Array.isArray(left) ? 'array' : typeof left) === right;
    }
    if (typeof type !== 'string') return unknown;
    if (type === right) return true;
    if (op === 'is') return false;
    const parents = own(ctx.assignable, type) ? ctx.assignable[type] : undefined;
    return Array.isArray(parents) ? parents.includes(right) : unknown;
  }
  if (op.startsWith('same')) {
    const key = op.slice(4).toLowerCase();
    const l = meta(ctx, a[0], left, key), r = meta(ctx, a[1], right, key);
    return unavailable(l) || unavailable(r) || l === null || r === null ? unknown : equal(l, r);
  }
  if (['before', 'after', 'within'].includes(op)) {
    if (!Array.isArray(ctx.trace) || typeof left !== 'string' || typeof right !== 'string') return unknown;
    meter.left -= ctx.trace.length;
    if (meter.left < 0) return unknown;
    const i = ctx.trace.findIndex(e => e?.event === left), j = ctx.trace.findIndex(e => e?.event === right);
    if (i < 0 || j < 0) return ctx.complete === false ? unknown : false;
    if (op !== 'within') return op === 'before' ? i < j : i > j;
    if (i >= j) return false;
    const start = ctx.trace[i].time, end = ctx.trace[j].time, duration = run(a[2]);
    if (![start, end, duration].every(Number.isFinite) || duration < 0 || end < start) return unknown;
    return i < j && end - start <= duration;
  }
  return unknown;
}

/** null обозначает неизвестную истинность. Литерал null внутри AST остаётся значением. */
export function evaluateCondition(expr, context = {}, observed) {
  const [error] = validateCondition(expr);
  if (error) throw new TypeError(error.code + ' ' + error.path + ' ' + error.message);
  const value = bool(compute(expr, context, { left: 100000, observed }));
  return value === unknown ? null : value;
}

/** Проверяем совместность ограничений конъюнкции без предположений о неизвестных значениях. */
export function analyzeCondition(expr, options) {
  const diagnostics = validateCondition(expr, options);
  if (diagnostics.length) return diagnostics;
  const impossible = reason => [issue('condition.contradiction', '$', reason)];
  if (evaluateCondition(expr) === false) return impossible('Условие заведомо ложно');
  const clauses = [], positive = new Set(), negative = new Set(), limits = new Map();
  function flatten(part) {
    if (part?.and) part.and.forEach(flatten);
    else clauses.push(part);
  }
  flatten(expr);
  for (const part of clauses) {
    const inverse = own(part, 'not');
    const key = JSON.stringify(inverse ? part.not : part);
    (inverse ? negative : positive).add(key);
    if (positive.has(key) && negative.has(key)) return impossible('Встретились условие и его отрицание');
    if (!record(part)) continue;
    let [op] = Object.keys(part);
    if (!['eq', 'ne', 'gt', 'ge', 'lt', 'le'].includes(op)) continue;
    let [a, b] = part[op];
    if (primitive(a) && b?.path) {
      [a, b] = [b, a];
      op = { eq: 'eq', ne: 'ne', gt: 'lt', lt: 'gt', ge: 'le', le: 'ge' }[op];
    }
    if (!a?.path || !primitive(b)) continue;
    if (!limits.has(a.path)) limits.set(a.path, []);
    limits.get(a.path).push({ op, b });
  }
  for (const [path, rules] of limits) {
    const fail = () => impossible('Нет совместного значения для ' + path);
    let value, lower, upper, strictMin = false, strictMax = false;
    const excluded = new Set();
    for (const { op, b } of rules) {
      if (op === 'eq') {
        if (value !== undefined && !equal(value, b)) return fail();
        value = b;
      } else if (op === 'ne') excluded.add(b);
      else {
        const bound = lower ?? upper;
        if (bound !== undefined && typeof b !== typeof bound) return fail();
        if (op === 'ge' || op === 'gt') {
          if (lower === undefined || lower < b) { lower = b; strictMin = false; }
          if (b === lower && op === 'gt') strictMin = true;
        } else {
          if (upper === undefined || upper > b) { upper = b; strictMax = false; }
          if (b === upper && op === 'lt') strictMax = true;
        }
      }
    }
    if (lower !== undefined && upper !== undefined) {
      if (lower > upper || lower === upper && (strictMin || strictMax || excluded.has(lower))) return fail();
    }
    if (value !== undefined) {
      if (excluded.has(value)) return fail();
      if (lower !== undefined && (typeof lower !== typeof value || value < lower || (strictMin && value === lower))) return fail();
      if (upper !== undefined && (typeof upper !== typeof value || value > upper || (strictMax && value === upper))) return fail();
    }
  }
  return [];
}
