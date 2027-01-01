import { collectionOps } from './collections.mjs';
import { exactOps } from './exact.mjs';
import { stringOps } from './string-ops.mjs';
import { and, negate, or, own, unavailable, unknown, validName, type Budget, type Truth } from './expression-values.mjs';
import type { ExpressionFailure, ExpressionInfo, ExpressionOptions } from './expression-model.mjs';

type Kind = 'array' | 'object' | 'boolean' | 'string' | 'number' | 'dynamic';
export type OperandType = Kind | Kind[];
export type ResultType = (types: string[], args: unknown[], fail: ExpressionFailure) => string;
export type BoundBody = (item: unknown, index: number, accumulator?: unknown) => unknown;
export type ProjectedElement = (destination: number, nestedIndex?: number) => void;

export interface Descriptor {
  args: OperandType[];
  type: string | ResultType;
  optional?: number;
  variadic?: boolean;
  bind?: true | 'reduce';
  // При вызове run количество и типы значений уже проверены по args.
  run?(values: unknown[], meter: Budget, projected?: ProjectedElement): unknown;
}

interface Parsed {
  args: unknown[];
  unary?: boolean;
  names?: string[];
}

export const stateOps = new Set(['inState', 'inStateAtEntry', 'entered', 'exited']);
export const stateReadPath = (op: string, member: string) =>
  (op === 'inStateAtEntry' ? 'old.' : 'state.') + member.slice(0, member.lastIndexOf('.'));
export const historyOps = new Set(['old', 'new', 'changed', 'unchanged']);
export const temporalOps = new Set(['always', 'eventually', 'next', 'until']);
export const orderOps = new Set(['before', 'after', 'within', 'beforeEach', 'afterEach', 'withinEach']);

function membership([items, other]: [unknown[], unknown[]?], { key }: Budget): Truth {
  const values = new Set<string>();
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

function contains([items, target]: [unknown[], unknown], { key }: Budget): Truth {
  const want = key(target);
  if (want === unknown) return unknown;
  for (const item of items) {
    const id = key(item);
    if (id === unknown) return unknown;
    if (id === want) return true;
  }
  return false;
}

function quantifier(op: 'forAll' | 'anyOf' | 'noneOf'): Descriptor {
  const all = op === 'forAll';
  return { args: ['array', 'boolean'], type: 'boolean', bind: true, run([items, body]: [unknown[], BoundBody], { exhausted, spend }) {
    let value: Truth = all;
    for (let i = 0; i < items.length; i++) {
      const item = Object.hasOwn(items, i) ? items[i] : undefined;
      if (unavailable(item) && !spend()) return unknown;
      value = (all ? and : or)(value, body(item, i));
      if (exhausted()) return unknown;
      if (value === !all) break;
    }
    return op === 'noneOf' ? negate(value) : value;
  } };
}

const operations = new Map<string, Descriptor>(Object.entries({
  ...exactOps, ...stringOps, ...collectionOps,
  count: { args: ['array'], type: 'number', run: ([items]: [unknown[]]) => items.length },
  unique: { args: ['array'], type: 'boolean', run: membership },
  subset: { args: ['array', 'array'], type: 'boolean', run: membership },
  contains: { args: ['array', 'dynamic'], type: 'boolean', run: contains },
  forAll: quantifier('forAll'), anyOf: quantifier('anyOf'), noneOf: quantifier('noneOf'),
  and: { args: ['boolean'], type: 'boolean', variadic: true },
  or: { args: ['boolean'], type: 'boolean', variadic: true },
  if: { args: ['boolean', 'dynamic', 'dynamic'], type: 'dynamic' },
} satisfies Record<string, Descriptor>));

function predicates(names: string, ...args: OperandType[]) {
  for (const name of names.split(' ')) operations.set(name, { args, type: 'boolean' });
}
predicates('not always eventually next', 'boolean');
predicates('exists absent isNull', 'dynamic');
predicates('xor implies until', 'boolean', 'boolean');
predicates('eq ne sameInstance sameVersion sameOrigin', 'dynamic', 'dynamic');
predicates('lt le gt ge', ['string', 'number'], ['string', 'number']);
predicates('is isAssignable', 'dynamic', 'string');
for (const name of orderOps) {
  const args: OperandType[] = ['string', 'string'];
  if (name.startsWith('within')) args.push('number');
  const optional = name.endsWith('Each') ? 0 : 2;
  if (optional) args.push('number', 'number');
  operations.set(name, { args, optional, type: 'boolean' });
}

export const operation = (name: string) => operations.get(name);
export const allowed = (expected: OperandType | undefined, type: string) =>
  !expected || expected === 'dynamic' || type === 'dynamic' ||
  (Array.isArray(expected) ? expected.some(kind => kind === type) : type === expected);

// Длина проверена в месте вызова. Перебираем все позиции, в том числе
// пропуски в разреженных массивах, которые Array.every не посещает.
export function bindingNames(values: unknown[], start = 0, end = values.length): string[] | undefined {
  const names = new Set<string>();
  for (let i = start; i < end; i++) {
    if (!Object.hasOwn(values, i)) return;
    const name = values[i];
    if (!validName(name) || names.has(name)) return;
    names.add(name);
  }
  return [...names];
}

// Связывание отделено от вычисляемых операндов. Имена не вычисляются как строки.
export function operands(op: string, value: unknown): Parsed;
export function operands(op: string, value: unknown, fail: ExpressionFailure): Parsed | ExpressionInfo;
export function operands(op: string, value: unknown, fail?: ExpressionFailure): Parsed | ExpressionInfo {
  const descriptor = operation(op);
  if (!descriptor) return fail!('Неизвестный оператор ' + op, 'condition.operator');
  const { args, optional = 0, variadic, bind } = descriptor;
  if (args.length === 1 && !variadic) return { args: [value], unary: true };
  const arity = () => fail!('Неверное количество операндов ' + op, 'condition.arity');
  if (!Array.isArray(value)) return arity();
  if (bind) {
    const defaults = bind === 'reduce' ? ['item', 'acc'] : ['item'];
    if (value.length === args.length) return { args: value, names: defaults };
    if (value.length !== args.length + defaults.length) return arity();
    const names = bindingNames(value, args.length - 1, value.length - 1);
    if (!names) {
      return fail!('Недопустимое имя переменной у ' + op, 'condition.path');
    }
    return { args: [...value.slice(0, args.length - 1), value.at(-1)], names };
  }
  if (variadic ? !value.length : value.length < args.length - optional || value.length > args.length) return arity();
  return { args: value };
}

function comparable([left, right]: string[], inputs?: ExpressionInfo[]) {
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

const literal = (arg: unknown) => own(arg, 'literal') ? arg.literal ?? arg : arg;

export function checkSignature(op: string, args: unknown[], types: string[], { validEvent, validType }: ExpressionOptions,
    fail: ExpressionFailure, inputs?: ExpressionInfo[], observe?: () => void) {
  const { args: expected, type, variadic } = operation(op)!;
  const valid = (check: (name: string) => boolean, name: string) => {
    observe?.();
    return check(name);
  };
  types.forEach((value, i) => {
    const spec = expected[variadic ? 0 : i];
    if (!allowed(spec, value)) fail('Неверный тип операнда ' + (i + 1) + ' у ' + op +
      ', ожидался ' + [spec].flat().join('/'));
  });
  if (['gt', 'ge', 'lt', 'le'].includes(op) && !comparable(types, inputs)) {
    fail('У ' + op + ' нужны две строки или два числа');
  }
  if (['is', 'isAssignable'].includes(op) && validType) {
    const name = literal(args[1]);
    if (typeof name === 'string' && !valid(validType, name)) fail('Неизвестный тип ' + name);
  }
  if (orderOps.has(op)) {
    if (validEvent) for (const event of args.slice(0, 2)) {
      const name = literal(event);
      if (typeof name === 'string' && !valid(validEvent, name)) fail('Неизвестное событие ' + name, 'condition.event');
    }
    const time = op.startsWith('within');
    const duration = literal(args[2]);
    if (time && typeof duration === 'number' && duration < 0) fail('Отрицательный интервал времени');
    for (const arg of args.slice(time ? 3 : 2)) {
      const n = literal(arg);
      if (typeof n === 'number' && (!Number.isSafeInteger(n) || n < 1)) fail('Номер вхождения должен быть целым положительным числом');
    }
  }
  return typeof type === 'function' ? type(types, args, fail) : type;
}
