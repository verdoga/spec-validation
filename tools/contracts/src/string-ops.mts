import { safeInteger } from './exact.mjs';
import type { OperatorContext } from './value-operators.mjs';

export const stringOperatorCaps = { units: 65_536, items: 16_384 } as const;
const { units: maxUnits, items: maxItems } = stringOperatorCaps;
const codePointChunkSize = 1024;
const cost = (units: number) => Math.ceil(units / 64);
function valid(value: unknown, { spend, hitLimit }: OperatorContext): value is string {
  if (typeof value !== 'string') return false;
  if (value.length > maxUnits) { hitLimit?.('string-units'); return false; }
  return spend(cost(value.length)) && value.isWellFormed();
}

function length(value: string) {
  let count = 0;
  for (const _ of value) count++;
  return count;
}

function substring(value: string, first: unknown, last: unknown) {
  const start = safeInteger(first), end = safeInteger(last);
  if (start === undefined || end === undefined || start < 0 || start > end || end > value.length) return;
  let from = 0, offset = 0;
  for (let i = 0; i < end; i++) {
    if (offset >= value.length) return;
    if (i === start) from = offset;
    offset += value.codePointAt(offset)! > 0xffff ? 2 : 1;
  }
  return start === end ? '' : value.slice(from, offset);
}

function codePoints(text: string, { spend, hitLimit }: OperatorContext) {
  const result: number[] = [];
  for (const point of text) {
    if (result.length >= maxItems) { hitLimit?.('string-items'); return; }
    if (!spend()) return;
    result.push(point.codePointAt(0)!);
  }
  return result;
}

function codePoint(value: unknown) {
  const n = safeInteger(value);
  if (n !== undefined && n >= 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff)) return n;
}

function fromCodePoints(values: unknown, { spend, hitLimit }: OperatorContext) {
  if (!Array.isArray(values)) return;
  // Каждая кодовая точка занимает хотя бы одну единицу UTF-16.
  if (values.length > maxUnits) { hitLimit?.('string-units'); return; }
  if (!spend(values.length)) return;
  const chunks: string[] = [], points: number[] = [];
  let units = 0;
  for (let i = 0; i < values.length; i++) {
    const point = Object.hasOwn(values, i) ? codePoint(values[i]) : undefined;
    if (point === undefined) return;
    units += point > 0xffff ? 2 : 1;
    if (units > maxUnits) { hitLimit?.('string-units'); return; }
    points.push(point);
    if (points.length === codePointChunkSize) {
      chunks.push(String.fromCodePoint(...points));
      points.length = 0;
    }
  }
  if (points.length) chunks.push(String.fromCodePoint(...points));
  return chunks.join('');
}

const categories = new Map([
  ['L', /\p{L}/u], ['Nd', /\p{Nd}/u], ['P', /\p{P}/u], ['M', /\p{M}/u], ['White_Space', /\p{White_Space}/u],
]);
function unicodeClass(value: unknown, name: string) {
  const n = codePoint(value);
  const point = typeof value === 'string' ? value : n === undefined ? undefined : String.fromCodePoint(n);
  if (point && point.length <= 2 && point.isWellFormed() && length(point) === 1) {
    return categories.get(name)?.test(point);
  }
}

function concat(values: unknown, context: OperatorContext) {
  const { spend, hitLimit } = context;
  if (!Array.isArray(values)) return;
  if (values.length > maxItems) { hitLimit?.('string-items'); return; }
  if (!spend(values.length)) return;
  let size = 0;
  for (const value of values) {
    if (!valid(value, context)) return;
    if ((size += value.length) > maxUnits) { hitLimit?.('string-units'); return; }
  }
  return values.join('');
}

function normalize(text: string, form: string, { spend }: OperatorContext) {
  if (!['NFC', 'NFD', 'NFKC', 'NFKD'].includes(form) || !spend(cost(18 * text.length))) return;
  // В ICU перестановка комбинируемых знаков может стоить квадратично.
  // Ограничиваем работу до нормализации полной строки. Короткие блоки
  // позволяют учесть и знаки, появляющиеся только после разложения.
  const decomposition = form.includes('K') ? 'NFKD' : 'NFD';
  let marks = 0;
  for (let i = 0; i < text.length;) {
    let end = Math.min(i + 128, text.length);
    if (text.charCodeAt(end) >= 0xdc00 && text.charCodeAt(end) <= 0xdfff) end--;
    for (const point of text.slice(i, end).normalize(decomposition)) {
      if (!/\p{M}/u.test(point)) marks = 0;
      else if (!spend(cost(2 * ++marks - 1))) return; // Приращение квадрата длины цепочки.
    }
    i = end;
  }
  return text.normalize(form);
}

// Кнут — Моррис — Пратт. Сравнения идут по кодовым точкам, для slice
// параллельно считаем смещения UTF-16. Исходная строка не копируется.
function* matches(text: string, pattern: string, overlap: boolean) {
  const word = [...pattern], prefix = new Uint32Array(word.length);
  for (let i = 1, k = 0; i < word.length; i++) {
    while (k && word[i] !== word[k]) k = prefix[k - 1];
    if (word[i] === word[k]) k++;
    prefix[i] = k;
  }
  let index = 0, offset = 0, k = 0;
  for (const point of text) {
    while (k && point !== word[k]) k = prefix[k - 1];
    if (point === word[k]) k++;
    index++;
    offset += point.length;
    if (k === word.length) {
      yield { start: index - word.length, end: index, from: offset - pattern.length, to: offset };
      k = overlap ? prefix[k - 1] : 0;
    }
  }
}

function indexOf(text: string, pattern: string) {
  if (pattern) return matches(text, pattern, true).next().value?.start ?? -1;
}

function positions(text: string, pattern: string, { spend, hitLimit, textWork }: OperatorContext) {
  if (!pattern) return;
  const result = [];
  for (const { start } of matches(text, pattern, true)) {
    // Непустой образец даёт не более одного вхождения на кодовую точку.
    if (!textWork && result.length >= maxItems) { hitLimit?.('string-items'); return; }
    if (!spend()) return;
    result.push(start);
  }
  return result;
}

export interface Span {
  sourceStart: number;
  sourceEnd: number;
  start: number;
  end: number;
  replaced: boolean;
}

function replace(text: string, pattern: string, replacement: string, mapped: boolean, { spend, hitLimit }: OperatorContext) {
  if (!pattern) return;
  const width = length(replacement), chunks: string[] = [], spans: Span[] = [];
  let sourceStart = 0, offset = 0, start = 0, units = 0;
  function append(sourceEnd: number, to: number, replaced: boolean) {
    const count = replaced ? replacement.length : to - offset;
    if ((units += count) > maxUnits) { hitLimit?.('string-units'); return false; }
    if (!spend(cost(count))) return false;
    const end = start + (replaced ? width : sourceEnd - sourceStart);
    if (mapped) {
      if (spans.length >= maxItems) { hitLimit?.('string-items'); return false; }
      if (!spend(6)) return false;
      spans.push({ sourceStart, sourceEnd, start, end, replaced });
    }
    if (count) chunks.push(replaced ? replacement : text.slice(offset, to));
    sourceStart = sourceEnd;
    offset = to;
    start = end;
    return true;
  }
  for (const hit of matches(text, pattern, false)) {
    if (offset < hit.from && !append(hit.start, hit.from, false)) return;
    if (!append(hit.end, hit.to, true)) return;
  }
  if (offset < text.length && !append(length(text), text.length, false)) return;
  const result = chunks.join('');
  return mapped ? { text: result, spans } : result;
}

type Operand = 'string' | 'number' | 'array' | ('number' | 'string')[];
type Inputs<A extends Operand[]> = { [I in keyof A]: A[I] extends 'string' ? string : unknown };
type Output = 'string' | 'number' | 'array' | 'object' | 'boolean';

function operator<A extends Operand[], T extends Output, R>(args: [...A], type: T,
    fn: (...inputs: [...Inputs<A>, OperatorContext]) => R) {
  return { args, type, run(values: unknown[], context: OperatorContext) {
    const { unknown, hitLimit } = context;
    for (let i = 0; i < args.length; i++) {
      if (args[i] === 'string' && !valid(values[i], context)) return unknown;
    }
    // Число аргументов проверено в operands, строки проверены выше.
    const result = fn(...values as Inputs<A>, context);
    if (typeof result === 'string' && result.length > maxUnits) { hitLimit?.('string-units'); return unknown; }
    return result ?? unknown;
  } };
}
const change = (mapped: boolean) => operator(['string', 'string', 'string'], mapped ? 'object' : 'string',
  (s, pattern, replacement, context) => replace(s, pattern, replacement, mapped, context));

export const stringOps = {
  length: operator(['string'], 'number', length),
  substring: operator(['string', 'number', 'number'], 'string', substring),
  codePoints: operator(['string'], 'array', codePoints),
  fromCodePoints: operator(['array'], 'string', fromCodePoints),
  unicodeClass: operator([['number', 'string'], 'string'], 'boolean', unicodeClass),
  concat: operator(['array'], 'string', concat),
  normalize: operator(['string', 'string'], 'string', normalize),
  lower: operator(['string'], 'string', (s, { spend }) => spend(cost(3 * s.length)) ? s.toLowerCase() : undefined),
  upper: operator(['string'], 'string', (s, { spend }) => spend(cost(3 * s.length)) ? s.toUpperCase() : undefined),
  indexOf: operator(['string', 'string'], 'number', indexOf),
  positions: operator(['string', 'string'], 'array', positions),
  replace: change(false), replaceMapped: change(true),
};
