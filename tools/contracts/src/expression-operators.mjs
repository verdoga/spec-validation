import { collectionOps } from './collections.mjs';
import { exactOps } from './exact.mjs';
import { stringOps } from './string-ops.mjs';
import { and, negate, or, unknown, validName } from './expression-values.mjs';

export const stateOps = new Set(['inState', 'entered', 'exited']);
export const historyOps = new Set(['old', 'new', 'changed', 'unchanged']);
export const temporalOps = new Set(['always', 'eventually', 'next', 'until']);
export const orderOps = new Set(['before', 'after', 'within', 'beforeEach', 'afterEach', 'withinEach']);

function membership([items, other], { key }) {
  const values = new Set();
  for (const item of other ?? items) {
    const id = key(item);
    if (id === unknown) return unknown;
    if (!other && values.has(id)) return false;
    values.add(id);
  }
  if (other) for (const item of items) {
    const id = key(item);
    if (id === unknown) return unknown;
    if (!values.has(id)) return false;
  }
  return true;
}

function contains([items, target], { key }) {
  const want = key(target);
  if (want === unknown) return unknown;
  for (const item of items) {
    const id = key(item);
    if (id === unknown) return unknown;
    if (id === want) return true;
  }
  return false;
}

function quantifier(op) {
  const all = op === 'forAll';
  return { args: ['array', 'boolean'], type: 'boolean', bind: true, run([items, body], { exhausted }) {
    let value = all;
    for (const item of items) {
      value = (all ? and : or)(value, body(item));
      if (exhausted()) return unknown;
      if (value === !all) break;
    }
    return op === 'noneOf' ? negate(value) : value;
  } };
}

const operations = new Map(Object.entries({
  ...exactOps, ...stringOps, ...collectionOps,
  count: { args: ['array'], type: 'number', run: ([items]) => items.length },
  unique: { args: ['array'], type: 'boolean', run: membership },
  subset: { args: ['array', 'array'], type: 'boolean', run: membership },
  contains: { args: ['array', 'dynamic'], type: 'boolean', run: contains },
  forAll: quantifier('forAll'), anyOf: quantifier('anyOf'), noneOf: quantifier('noneOf'),
  and: { args: ['boolean'], type: 'boolean', variadic: true },
  or: { args: ['boolean'], type: 'boolean', variadic: true },
  if: { args: ['boolean', 'dynamic', 'dynamic'], type: 'dynamic' },
}));

function predicates(names, ...args) {
  for (const name of names.split(' ')) operations.set(name, { args, type: 'boolean' });
}
predicates('not always eventually next', 'boolean');
predicates('exists absent isNull', 'dynamic');
predicates('xor implies until', 'boolean', 'boolean');
predicates('eq ne sameInstance sameVersion sameOrigin', 'dynamic', 'dynamic');
predicates('lt le gt ge', ['string', 'number'], ['string', 'number']);
predicates('is isAssignable', 'dynamic', 'string');
for (const name of orderOps) {
  const args = ['string', 'string'];
  if (name.startsWith('within')) args.push('number');
  const optional = name.endsWith('Each') ? 0 : 2;
  if (optional) args.push('number', 'number');
  operations.set(name, { args, optional, type: 'boolean' });
}

export const operation = name => operations.get(name);
export const allowed = (expected, type) => !expected || expected === 'dynamic' || type === 'dynamic' ||
  (Array.isArray(expected) ? expected.includes(type) : type === expected);

// Связывание отделено от вычисляемых операндов. Имена не вычисляются как строки.
export function operands(op, value, fail) {
  const descriptor = operation(op);
  if (!descriptor) return fail('Неизвестный оператор ' + op, 'condition.operator');
  const { args, optional = 0, variadic, bind } = descriptor;
  if (args.length === 1 && !variadic) return { args: [value], unary: true };
  const arity = () => fail('Неверное количество операндов ' + op, 'condition.arity');
  if (!Array.isArray(value)) return arity();
  if (bind) {
    const defaults = bind === 'reduce' ? ['item', 'acc'] : ['item'];
    if (value.length === args.length) return { args: value, names: defaults };
    if (value.length !== args.length + defaults.length) return arity();
    const names = value.slice(args.length - 1, -1);
    if (!names.every(validName) || new Set(names).size !== names.length) {
      return fail('Недопустимое имя переменной у ' + op, 'condition.path');
    }
    return { args: [...value.slice(0, args.length - 1), value.at(-1)], names };
  }
  if (variadic ? !value.length : value.length < args.length - optional || value.length > args.length) return arity();
  return { args: value };
}

function comparable([left, right], inputs) {
  if (left !== 'dynamic' && right !== 'dynamic') return left === right;
  const [a, b] = inputs ?? [];
  if (!a?.checked && !b?.checked) return true;
  // У двух чтений одного и того же значения варианты совпадают попарно.
  if (a.selector && a.selector === b.selector && a.binding === b.binding) return true;
  const xs = a.checked ?? [left], ys = b.checked ?? [right];
  for (const x of xs) for (const y of ys) {
    if (a.excluded?.includes(y) || b.excluded?.includes(x)) return false;
    if (x !== 'dynamic' && y !== 'dynamic' && x !== y) return false;
  }
  return true;
}

export function checkSignature(op, args, types, { validEvent, validType }, fail, inputs) {
  const { args: expected, type, variadic } = operation(op);
  types.forEach((value, i) => {
    const spec = expected[variadic ? 0 : i];
    if (!allowed(spec, value)) fail('Неверный тип операнда ' + (i + 1) + ' у ' + op +
      ', ожидался ' + [spec].flat().join('/'));
  });
  if (['gt', 'ge', 'lt', 'le'].includes(op) && !comparable(types, inputs)) {
    fail('У ' + op + ' нужны две строки или два числа');
  }
  if (['is', 'isAssignable'].includes(op) && validType && typeof args[1] === 'string' && !validType(args[1])) {
    fail('Неизвестный тип ' + args[1]);
  }
  if (orderOps.has(op)) {
    if (validEvent) for (const event of args.slice(0, 2)) {
      const name = event?.literal ?? event;
      if (typeof name === 'string' && !validEvent(name)) fail('Неизвестное событие ' + name, 'condition.event');
    }
    const time = op.startsWith('within');
    const duration = args[2]?.literal ?? args[2];
    if (time && typeof duration === 'number' && duration < 0) fail('Отрицательный интервал времени');
    for (const arg of args.slice(time ? 3 : 2)) {
      const n = arg?.literal ?? arg;
      if (typeof n === 'number' && (!Number.isSafeInteger(n) || n < 1)) fail('Номер вхождения должен быть целым положительным числом');
    }
  }
  return typeof type === 'function' ? type(types, args, fail) : type;
}
