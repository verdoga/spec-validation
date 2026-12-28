import { compareNumbers, isNumeric, numberSize } from './exact.mjs';
import { fixtureType, isOpaque } from './fixture-values.mjs';
import { inherits } from './ancestry.mjs';
import { inspect } from './expression-check.mjs';
import { allowed, historyOps, operation, operands, orderOps, stateOps, temporalOps } from './expression-operators.mjs';
import { history, order, orderCache, state, temporal } from './expression-time.mjs';
import {
  and, bool, budget, missing, negate, or, own, primitive, read, unavailable, unknown, valueType,
} from './expression-values.mjs';

function address(expr, vars) {
  if (typeof expr?.path !== 'string') return;
  const [name] = expr.path.split('.');
  if (!vars.has(name)) return expr.path;
  const source = vars.get(name).source;
  if (source) return source + expr.path.slice(name.length);
}

function lookup(ctx, path, vars) {
  const [root] = path.split('.');
  if (!vars.has(root)) return read(ctx, path);
  const { value } = vars.get(root);
  return path === root ? value : read(value, path.slice(root.length + 1), false);
}

function meta(ctx, vars, expr, value, key) {
  if (key === 'type' && fixtureType(value)) return fixtureType(value);
  if (key === 'instance' && isOpaque(value)) return value;
  const path = address(expr, vars);
  const external = path && own(ctx.metadata, path) ? ctx.metadata[path] : undefined;
  for (const obj of [external, value]) {
    if (own(obj, key)) return obj[key];
    if (key === 'instance' && own(obj, 'id')) return obj.id;
  }
  return unknown;
}

function instance(op, type, right, value, ctx) {
  if (typeof right !== 'string') return unknown;
  if (['number', 'string', 'boolean', 'null', 'array', 'object'].includes(right)) {
    return unavailable(value) ? unknown : valueType(value) === right;
  }
  if (typeof type !== 'string') return unknown;
  if (type === right) return true;
  if (op === 'is') return false;
  return inherits(ctx.assignable, type, right) ?? unknown;
}

function compare(expr, op, left, right, meter) {
  const numbers = isNumeric(left) && isNumeric(right);
  if (!numbers && (op === 'eq' || op === 'ne')) {
    const same = meter.equal(left, right);
    return op === 'eq' ? same : negate(same);
  }
  let cmp;
  if (numbers) {
    if (!meter.spend(Math.floor((numberSize(left) + numberSize(right)) / 16))) return unknown;
    cmp = compareNumbers(left, right);
    if (cmp === undefined) return unknown;
    meter.observed?.add(expr, left, right);
  } else {
    if (typeof left !== 'string' || typeof right !== 'string') return unknown;
    if (!meter.fits(left) || !meter.fits(right) || !meter.spend(Math.floor((left.length + right.length) / 64))) return unknown;
    cmp = left === right ? 0 : left < right ? -1 : 1;
  }
  return { eq: cmp === 0, ne: cmp !== 0, lt: cmp < 0, le: cmp <= 0, gt: cmp > 0, ge: cmp >= 0 }[op];
}

function compute(expr, ctx, scope, meter, depth) {
  if (!meter.spend() || depth > 256) return unknown;
  const { vars, functions, calls } = scope;
  const run = (x, context = ctx, binding = scope) => compute(x, context, binding, meter, depth + 1);
  const checked = x => x === missing || meter.fits(x) ? x : unknown;
  if (primitive(expr)) return checked(expr);
  if (Array.isArray(expr)) {
    const values = [];
    for (const x of expr) {
      const value = run(x);
      if (unavailable(value)) return unknown;
      values.push(value);
    }
    return checked(values);
  }
  const [op] = Object.keys(expr), a = expr[op];
  if (op === 'literal') return checked(a);
  if (op === 'path') return lookup(ctx, a, vars);
  if (historyOps.has(op)) return history(op, a, ctx, meter);
  if (stateOps.has(op)) return state(op, a, ctx);
  if (temporalOps.has(op)) return temporal(op, a, ctx, run, meter);
  if (op === 'if') {
    const condition = bool(run(a[0]));
    return condition === unknown ? unknown : run(a[condition ? 1 : 2]);
  }
  if (op === 'let') {
    const value = run(a[1]);
    if (value === unknown) return unknown;
    const nested = new Map(vars).set(a[0], { value, source: address(a[1], vars) });
    return run(a[2], ctx, { ...scope, vars: nested });
  }
  if (op === 'define') {
    const { name, params, body } = a[0], nested = new Map(functions);
    nested.set(name, { params, body, vars, functions: nested });
    return run(a[1], ctx, { ...scope, functions: nested });
  }
  if (op === 'call') {
    if (calls >= 64) return unknown;
    const fn = functions.get(a[0]), nested = new Map(fn.vars);
    for (const [i, name] of fn.params.entries()) {
      const value = run(a[i + 1]);
      if (value === unknown) return unknown;
      nested.set(name, { value, source: address(a[i + 1], vars) });
    }
    return run(fn.body, ctx, { vars: nested, functions: fn.functions, calls: calls + 1 });
  }
  if (op === 'and' || op === 'or') {
    const all = op === 'and';
    let value = all;
    for (const sub of a) {
      if (meter.exhausted()) return unknown;
      value = (all ? and : or)(value, run(sub));
      if (value === !all) break;
    }
    return value;
  }
  const descriptor = operation(op);
  const { args, names } = operands(op, a);
  const left = run(args[0]);
  if (op === 'not') return negate(left);
  if (op === 'exists' || op === 'absent') {
    if (left === unknown) return unknown;
    return op === 'exists' ? left !== missing : left === missing;
  }
  if (op === 'isNull') return unavailable(left) ? unknown : left === null;
  if (op === 'implies') return left === false ? true : or(negate(left), run(args[1]));

  if (descriptor.run) {
    const values = [left];
    for (let i = 0; i < args.length; i++) {
      const expected = descriptor.args[i];
      if (names && i === args.length - 1) {
        const source = address(args[0], vars);
        let index = 0;
        values.push((item, acc) => {
          if (unavailable(item)) return unknown;
          const nested = new Map(vars).set(names[0], { value: item, source: source && source + '.' + index++ });
          if (names.length === 2) nested.set(names[1], { value: acc });
          const value = run(args[i], ctx, { ...scope, vars: nested });
          return unavailable(value) || !allowed(expected, valueType(value)) ? unknown : value;
        });
      } else {
        if (i) values.push(run(args[i]));
        if (unavailable(values[i]) || !allowed(expected, valueType(values[i]))) return unknown;
      }
    }
    return checked(descriptor.run(values, meter));
  }

  const right = run(args[1]);
  if (op === 'xor') return bool(left) === unknown || bool(right) === unknown ? unknown : left !== right;
  if (op === 'is' || op === 'isAssignable') {
    return instance(op, meta(ctx, vars, args[0], left, 'type'), right, left, ctx);
  }
  if (op.startsWith('same')) {
    const key = op.slice(4).toLowerCase();
    const l = meta(ctx, vars, args[0], left, key), r = meta(ctx, vars, args[1], right, key);
    return unavailable(l) || unavailable(r) || l === null || r === null ? unknown : meter.equal(l, r);
  }
  if (unavailable(left) || unavailable(right)) return unknown;
  if (orderOps.has(op)) {
    return order(op, [left, right, ...args.slice(2).map(x => run(x))], ctx, meter);
  }
  return compare(expr, op, left, right, meter);
}

function evaluate(expr, context, observed, predicate) {
  const [error] = inspect(expr, undefined, predicate).diagnostics;
  if (error) throw new TypeError(error.code + ' ' + error.path + ' ' + error.message);
  const meter = { ...budget(), observed, orderCache: context?.[orderCache] };
  const result = compute(expr, context, { vars: new Map(), functions: new Map(), calls: 0 }, meter, 0);
  const value = predicate ? bool(result) : result;
  return !meter.fits(value) || meter.exhausted() ? unknown : value;
}

export const evaluateExpression = (expr, context = {}, observed) => evaluate(expr, context, observed, false);

/** В условии null означает неизвестную истинность. В выражении null остаётся значением. */
export function evaluateCondition(expr, context = {}, observed) {
  const result = evaluate(expr, context, observed, true);
  return result === unknown ? null : result;
}
