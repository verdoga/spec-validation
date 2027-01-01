import type { OperatorContext, OperatorLimitObserver, Spend } from './value-operators.mjs';

export type Numeric = number | Exact;
type Binary = 'add' | 'sub' | 'mul' | 'div' | 'mod';
type Aggregate = 'sum' | 'average' | 'min' | 'max';
type Scale = 'round' | 'trunc' | 'fixed';

// Ограничены компоненты уже сокращённой дроби. Промежуточные произведения
// занимают до удвоенного числа цифр, шаги Евклида расходуют бюджет условия.
const digits = 4096, maxScale = digits - 1;
export const exactOperatorCaps = { digits, scale: maxScale } as const;
const limit = 10n ** BigInt(digits);
const safe = BigInt(Number.MAX_SAFE_INTEGER);
const abs = (n: bigint) => n < 0n ? -n : n;
const integerText = /^-?(?:0|[1-9]\d*)$/;

// Оба сериализатора отчёта видят только строки. Объект из произвольной
// JSON-модели с такими же полями не становится числом сам по себе.
class Exact {
  readonly #n: bigint;
  readonly #d: bigint;
  // У объекта есть ровно одно собственное поле, включая после structuredClone.
  declare readonly $integer?: string;
  declare readonly $rational?: readonly [string, string];
  constructor(n: bigint, d: bigint) {
    this.#n = n;
    this.#d = d;
    if (d === 1n) this.$integer = String(n);
    else this.$rational = Object.freeze([String(n), String(d)]);
    Object.freeze(this);
  }
  get n() { return this.#n; }
  get d() { return this.#d; }
}

function reduce(n: bigint, d: bigint, spend?: Spend, hitLimit?: OperatorLimitObserver): Numeric | undefined {
  if (!d) return;
  if (!n) return 0;
  if (d < 0n) { n = -n; d = -d; }
  if (d !== 1n) {
    let a = abs(n), b = d;
    while (b) {
      if (spend && !spend()) return;
      [a, b] = [b, a % b];
    }
    n /= a;
    d /= a;
  }
  if (abs(n) >= limit || d >= limit) { hitLimit?.('exact-digits'); return; }
  if (d === 1n && abs(n) <= safe) return Number(n);
  return new Exact(n, d);
}

function validInteger(text: unknown, hitLimit?: OperatorLimitObserver): text is string {
  if (typeof text !== 'string') return false;
  if (text.length - Number(text.startsWith('-')) <= digits) return integerText.test(text);
  if (hitLimit && integerText.test(text)) hitLimit('exact-digits');
  return false;
}

export function parseInteger(text: unknown, hitLimit?: OperatorLimitObserver) {
  if (validInteger(text, hitLimit)) return reduce(BigInt(text), 1n);
}

// Деление bigint усекает к нулю. У дроби сдвигаем частное только со
// стороны, дальней от нуля. По обе стороны целого нужен шаг в единицу.
export function adjacentInteger(value: unknown, direction: number) {
  const p = parts(value);
  if (!p) return;
  const step = p.d === 1n || (p.n > 0n) === (direction > 0) ? BigInt(direction) : 0n;
  return reduce(p.n / p.d + step, 1n);
}

// Вызывается после разрешения целочисленного типа входного значения.
export function parseIntegerObject(value: unknown) {
  if (value && typeof value === 'object' && !Array.isArray(value) &&
      Object.hasOwn(value, '$integer') && Object.keys(value).length === 1) {
    return parseInteger((value as { $integer: unknown }).$integer);
  }
}

export interface DecimalTruncation {
  shift: number;
  used: boolean;
}

function decimal(text: string, { spend, hitLimit }: OperatorContext, truncation?: DecimalTruncation) {
  if (text.length > digits + 2 && !hitLimit && !truncation) return;
  const parsed = /^(-?(?:0|[1-9]\d*))(?:\.(\d+))?$/.exec(text);
  if (!parsed) return;
  const [matched, whole, tail = ''] = parsed;
  const units = whole.length - Number(whole.startsWith('-'));
  if (units + tail.length > digits) {
    if (matched.length !== text.length) return;
    if (!truncation || units + truncation.shift > digits) {
      hitLimit?.('exact-digits');
      return;
    }
    // При сдвиге на заданное число знаков и усечении к нулю остальная дробная
    // часть исчезнет. Синтаксис всей строки уже проверен.
    const fractional = tail.slice(0, truncation.shift).padEnd(truncation.shift, '0');
    truncation.used = true;
    return reduce(BigInt(whole + fractional), 1n);
  }
  return reduce(BigInt(whole + tail), 10n ** BigInt(tail.length), spend, hitLimit);
}

const parseCost = (text: string) => 1 + Math.floor(text.length / 16);

export function decimalForTruncation(text: string, context: OperatorContext, truncation: DecimalTruncation) {
  if (context.spend(parseCost(text))) return decimal(text, context, truncation);
}

function rational(text: string, context: OperatorContext) {
  const { spend, hitLimit } = context;
  if (text.length > 2 * digits + 2 && !hitLimit) return;
  const slash = text.indexOf('/');
  if (slash < 0) return decimal(text, context);
  const n = text.slice(0, slash), d = text.slice(slash + 1);
  if (d === '0' || d.startsWith('-')) return;
  if (validInteger(n) && validInteger(d)) return reduce(BigInt(n), BigInt(d), spend, hitLimit);
  if (hitLimit && integerText.test(n) && integerText.test(d)) hitLimit('exact-digits');
}

// Для дробного литерала JSON доступна его кратчайшая десятичная запись.
// Целое за границей точности JS принимаем только из явной строки.
function parts(value: unknown): { n: bigint; d: bigint; $integer?: string } | undefined {
  if (value instanceof Exact) return value;
  if (typeof value !== 'number') return;
  if (Number.isSafeInteger(value)) return { n: BigInt(value), d: 1n };
  if (!Number.isFinite(value) || Number.isInteger(value)) return;
  const [base, exponent = '0'] = String(value).split('e');
  const [whole, tail = ''] = base.split('.');
  const result = reduce(BigInt(whole + tail), 10n ** (BigInt(tail.length) - BigInt(exponent)));
  return typeof result === 'number' ? { n: BigInt(result), d: 1n } : result;
}

export const isNumeric = (value: unknown): value is Numeric => value instanceof Exact || Number.isFinite(value);
// reduce уже вернул бы любое безопасное целое как number.
export const safeInteger = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined;

export function numberKey(value: unknown) {
  const p = parts(value);
  if (p instanceof Exact) return p.$integer ? p.$integer + '/1' : p.$rational!.join('/');
  if (p) return p.n + '/' + p.d;
  if (Number.isFinite(value)) return 'unsafe:' + value;
}

export function compareNumbers(left: unknown, right: unknown): -1 | 0 | 1 | undefined {
  if (typeof left === 'number' && typeof right === 'number' && Number.isFinite(left) && Number.isFinite(right)) {
    if (Math.abs(left) > Number.MAX_SAFE_INTEGER || Math.abs(right) > Number.MAX_SAFE_INTEGER) return;
    return left === right ? 0 : left < right ? -1 : 1;
  }
  const a = parts(left), b = parts(right);
  if (!a || !b) return;
  const delta = a.n * b.d - b.n * a.d;
  return delta === 0n ? 0 : delta < 0n ? -1 : 1;
}

function size(value: unknown) {
  if (!(value instanceof Exact)) return 0;
  return value.$integer?.length ?? value.$rational![0].length + value.$rational![1].length;
}
export { size as numberSize };

function combine(op: Binary, left: unknown, right: unknown, { spend, hitLimit }: OperatorContext) {
  if (!spend(1 + Math.floor((size(left) + size(right)) / 16))) return;
  const a = parts(left), b = parts(right);
  if (!a || !b) return;
  if (op === 'mul') return reduce(a.n * b.n, a.d * b.d, spend, hitLimit);
  if (op === 'div') return reduce(a.n * b.d, a.d * b.n, spend, hitLimit);
  const x = a.n * b.d, y = b.n * a.d;
  if (op === 'mod' && !y) return;
  return reduce(op === 'add' ? x + y : op === 'sub' ? x - y : x % y, a.d * b.d, spend, hitLimit);
}

function aggregate(op: Aggregate, values: unknown, context: OperatorContext) {
  const { spend } = context;
  if (!Array.isArray(values) || !spend(values.length)) return;
  if (!values.length) return op === 'sum' ? 0 : undefined;
  let result: Numeric | undefined = 0;
  for (let i = 0; i < values.length; i++) {
    const value: unknown = values[i];
    if (op === 'sum' || op === 'average') {
      result = combine('add', result, value, context);
      if (result === undefined) return;
    } else {
      if (!isNumeric(value) || !parts(value) || !spend(1 + Math.floor((size(value) + size(result)) / 16))) return;
      if (!i || compareNumbers(value, result) === (op === 'min' ? -1 : 1)) result = value;
    }
  }
  return op === 'average' ? combine('div', result, values.length, context) : result;
}

function scaled(value: unknown, places: unknown, mode: Scale, { spend, hitLimit }: OperatorContext) {
  if (typeof places !== 'number' || !Number.isSafeInteger(places) || places < 0) return;
  if (places > maxScale) { if (hitLimit && parts(value)) hitLimit('exact-scale'); return; }
  if (!spend(1 + Math.floor((size(value) + places) / 16))) return;
  const p = parts(value);
  if (!p) return;
  const scale = 10n ** BigInt(places), numerator = abs(p.n) * scale;
  let q = numerator / p.d;
  const remainder = numerator % p.d;
  if (mode === 'fixed') {
    if (remainder) return;
    const s = String(q).padStart(places + 1, '0');
    return (p.n < 0n ? '-' : '') + (places ? s.slice(0, -places) + '.' + s.slice(-places) : s);
  }
  if (mode === 'round' && 2n * remainder >= p.d) q++;
  return reduce(p.n < 0n ? -q : q, scale, spend, hitLimit);
}

function numberText(value: unknown, context: OperatorContext) {
  const { spend } = context;
  const p = parts(value);
  if (!p) return;
  if (p.d === 1n) return p.$integer ?? String(p.n);
  // Выводим конечную десятичную дробь, если её можно прочитать обратно.
  const max = digits - String(abs(p.n) / p.d).length;
  let d = p.d, places = 0;
  while (d !== 1n && places < max) {
    if (!spend()) return;
    const factor = d % 10n === 0n ? 10n : d % 2n === 0n ? 2n : d % 5n === 0n ? 5n : 0n;
    if (!factor) break;
    d /= factor;
    places++;
  }
  return d === 1n ? scaled(value, places, 'fixed', context) : p.n + '/' + p.d;
}

type Operand = 'string' | 'number' | 'array';
function operator<R>(args: Operand[], fn: (values: unknown[], context: OperatorContext) => R, type: 'string' | 'number' = 'number') {
  return { args, type, run: (values: unknown[], context: OperatorContext) => fn(values, context) ?? context.unknown };
}

type Parser = (text: string, context: OperatorContext) => Numeric | undefined;
const parse = (fn: Parser) => operator(['string'], ([text], context) => {
  if (typeof text === 'string' && context.spend(parseCost(text))) return fn(text, context);
});
const binary = (op: Binary) => operator(['number', 'number'], ([a, b], context) => combine(op, a, b, context));
const list = (op: Aggregate) => operator(['array'], ([values], context) => aggregate(op, values, context));
const scale = (op: Scale) => operator(['number', 'number'], ([n, k], context) => scaled(n, k, op, context),
  op === 'fixed' ? 'string' : 'number');

export const exactOps = {
  integer: parse((text, { hitLimit }) => parseInteger(text, hitLimit)),
  decimal: parse(decimal), rational: parse(rational),
  add: binary('add'), sub: binary('sub'), mul: binary('mul'), div: binary('div'), mod: binary('mod'),
  min: list('min'), max: list('max'), sum: list('sum'), average: list('average'),
  round: scale('round'), trunc: scale('trunc'), fixed: scale('fixed'),
  numberText: operator(['number'], ([n], context) => numberText(n, context), 'string'),
};
