import type { Constraints } from './model.mjs';
import { patternSearch, type PatternIssue } from './string-pattern.mjs';

export type StringProbe =
  | { status: 'witness'; value: string; reason?: never }
  | { status: 'impossible'; value?: never; reason?: never }
  | { status: 'unknown'; value?: never; reason: PatternIssue | 'string-size' };

export const stringProbeLength = 8192;
const impossible = { status: 'impossible' } as const;
const tooLong = (): StringProbe => ({ status: 'unknown', reason: 'string-size' });

// Ограничения поля и всех скалярных предков применяются одновременно.
// Нехватка ресурсов или неподдержанная конструкция не доказывают пустоту.
export function stringDomain(chain: Iterable<Constraints>) {
  let min = 0, max = Infinity;
  const distinct = new Set<string>();
  for (const field of chain) {
    min = Math.max(min, field.minLength ?? 0);
    max = Math.min(max, field.maxLength ?? Infinity);
    if (field.pattern !== undefined) distinct.add(field.pattern);
  }
  const patterns = [...distinct];
  const cache = new Map<number | undefined, StringProbe>();
  let search: ReturnType<typeof patternSearch> | undefined;
  function probe(size?: number): StringProbe {
    if (min > max || size !== undefined && (!Number.isInteger(size) || size < min || size > max)) {
      return impossible;
    }
    const cached = cache.get(size);
    if (cached) return cached;
    const low = size ?? min, high = size ?? max;
    if (low > stringProbeLength) return tooLong();
    let result: StringProbe;
    if (!patterns.length) result = { status: 'witness', value: 'x'.repeat(low) };
    else {
      search ??= patternSearch(patterns);
      const found = search(low, Math.min(high, stringProbeLength));
      if (found.status === 'impossible') result = high > stringProbeLength && !found.exhausted ? tooLong() : impossible;
      else result = found;
    }
    cache.set(size, result);
    return result;
  }
  return { probe };
}
