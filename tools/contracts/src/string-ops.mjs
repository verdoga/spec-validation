import { safeInteger } from './exact.mjs';

const maxUnits = 65_536;
const maxItems = 16_384;
const cost = units => Math.ceil(units / 64);
const valid = (value, spend) => typeof value === 'string' && value.length <= maxUnits &&
  spend(cost(value.length)) && value.isWellFormed();

function length(value) {
  let count = 0;
  for (const _ of value) count++;
  return count;
}

function substring(value, start, end) {
  start = safeInteger(start);
  end = safeInteger(end);
  if (start === undefined || end === undefined || start < 0 || start > end || end > value.length) return;
  let from = 0, offset = 0;
  for (let i = 0; i < end; i++) {
    if (offset >= value.length) return;
    if (i === start) from = offset;
    offset += value.codePointAt(offset) > 0xffff ? 2 : 1;
  }
  return start === end ? '' : value.slice(from, offset);
}

function codePoints(text, spend) {
  const result = [];
  for (const point of text) {
    if (result.length >= maxItems || !spend()) return;
    result.push(point.codePointAt(0));
  }
  return result;
}

function character(value) {
  const n = safeInteger(value);
  if (n >= 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff)) return String.fromCodePoint(n);
}

function fromCodePoints(values, spend) {
  if (!Array.isArray(values) || values.length > maxItems || !spend(values.length)) return;
  const result = [];
  for (const value of values) {
    const point = character(value);
    if (point === undefined) return;
    result.push(point);
  }
  return result.join('');
}

const categories = new Map([
  ['L', /\p{L}/u], ['Nd', /\p{Nd}/u], ['P', /\p{P}/u], ['M', /\p{M}/u], ['White_Space', /\p{White_Space}/u],
]);
function unicodeClass(value, name) {
  const point = typeof value === 'string' ? value : character(value);
  if (point && point.length <= 2 && point.isWellFormed() && length(point) === 1) {
    return categories.get(name)?.test(point);
  }
}

function concat(values, spend) {
  if (!Array.isArray(values) || values.length > maxItems || !spend(values.length)) return;
  let size = 0;
  for (const value of values) {
    if (!valid(value, spend) || (size += value.length) > maxUnits) return;
  }
  return values.join('');
}

function normalize(text, form, spend) {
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
function* matches(text, pattern, overlap) {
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

function indexOf(text, pattern) {
  if (pattern) return matches(text, pattern, true).next().value?.start ?? -1;
}

function positions(text, pattern, spend) {
  if (!pattern) return;
  const result = [];
  for (const { start } of matches(text, pattern, true)) {
    if (result.length >= maxItems || !spend()) return;
    result.push(start);
  }
  return result;
}

function replace(text, pattern, replacement, mapped, spend) {
  if (!pattern) return;
  const width = length(replacement), chunks = [], spans = [];
  let sourceStart = 0, offset = 0, start = 0, units = 0;
  function append(sourceEnd, to, replaced) {
    const count = replaced ? replacement.length : to - offset;
    if ((units += count) > maxUnits || !spend(cost(count))) return false;
    const end = start + (replaced ? width : sourceEnd - sourceStart);
    if (mapped) {
      if (spans.length >= maxItems || !spend(6)) return false;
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

function operator(args, type, fn) {
  return { args, type, run(values, { unknown, spend }) {
    for (let i = 0; i < args.length; i++) {
      if (args[i] === 'string' && !valid(values[i], spend)) return unknown;
    }
    const result = fn(...values, spend);
    if (typeof result === 'string' && result.length > maxUnits) return unknown;
    return result ?? unknown;
  } };
}
const change = mapped => operator(['string', 'string', 'string'], mapped ? 'object' : 'string',
  (s, pattern, replacement, spend) => replace(s, pattern, replacement, mapped, spend));

export const stringOps = {
  length: operator(['string'], 'number', length),
  substring: operator(['string', 'number', 'number'], 'string', substring),
  codePoints: operator(['string'], 'array', codePoints),
  fromCodePoints: operator(['array'], 'string', fromCodePoints),
  unicodeClass: operator([['number', 'string'], 'string'], 'boolean', unicodeClass),
  concat: operator(['array'], 'string', concat),
  normalize: operator(['string', 'string'], 'string', normalize),
  lower: operator(['string'], 'string', (s, spend) => spend(cost(3 * s.length)) ? s.toLowerCase() : undefined),
  upper: operator(['string'], 'string', (s, spend) => spend(cost(3 * s.length)) ? s.toUpperCase() : undefined),
  indexOf: operator(['string', 'string'], 'number', indexOf),
  positions: operator(['string', 'string'], 'array', positions),
  replace: change(false), replaceMapped: change(true),
};
