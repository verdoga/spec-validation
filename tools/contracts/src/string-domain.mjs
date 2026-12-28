import { patternSearch } from './string-pattern.mjs';

const maximum = 8192;
const impossible = { status: 'impossible' };
const unknown = reason => ({ status: 'unknown', reason });

// Ограничения поля и всех скалярных предков применяются одновременно.
// Нехватка ресурсов или неподдержанная конструкция не доказывают пустоту.
export function stringDomain(chain) {
  let min = 0, max = Infinity;
  const distinct = new Set();
  for (const field of chain) {
    min = Math.max(min, field.minLength ?? 0);
    max = Math.min(max, field.maxLength ?? Infinity);
    if (field.pattern !== undefined) distinct.add(field.pattern);
  }
  const patterns = [...distinct];
  const cache = new Map();
  let search;
  function probe(size) {
    if (min > max || size !== undefined && (!Number.isInteger(size) || size < min || size > max)) {
      return impossible;
    }
    if (cache.has(size)) return cache.get(size);
    const low = size ?? min, high = size ?? max;
    if (low > maximum) return unknown('string-size');
    let result;
    if (!patterns.length) result = { status: 'witness', value: 'x'.repeat(low) };
    else {
      search ??= patternSearch(patterns);
      result = search(low, Math.min(high, maximum));
      if (result.status === 'impossible' && high > maximum && !result.exhausted) {
        result = unknown('string-size');
      }
      if (result.status === 'impossible') result = impossible;
    }
    cache.set(size, result);
    return result;
  }
  return { probe };
}
