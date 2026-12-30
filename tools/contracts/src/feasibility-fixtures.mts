import { adjacentInteger, parseInteger } from './exact.mjs';
import { stringDomain } from './string-domain.mjs';
import { arrayType, type TypeIndex } from './trace-types.mjs';
import type { Constraints, Parameter } from './model.mjs';
import { feasibilityCaps as caps, type FeasibilityLimitCode } from './feasibility-diagnosis.mjs';

const literal = /^(?:true|false|null|-?\d+(?:\.\d+)?|"(?:[^"\\]|\\.)*")$/;
const numeric = /^(?:u?int\d+|integer|safeint|float\d*|decimal\d*|numeric)$/;
const thresholds = ['minValue', 'minValueExclusive', 'maxValue', 'maxValueExclusive'] as const;
const empty: Constraints = {};
const dates = new Map([['plainDate', '2000-01-01'], ['plainTime', '12:00:00'],
  ['utcDateTime', '2000-01-01T00:00:00Z'], ['offsetDateTime', '2000-01-01T00:00:00Z']]);

export const constraintKey = (f: Constraints) => JSON.stringify([
  f.minValue, f.maxValue, f.minValueExclusive, f.maxValueExclusive,
  ...thresholds.map(key => f.exactBounds?.[key]), f.minItems, f.maxItems, f.minLength, f.maxLength, f.pattern,
]);

type Candidate = { value: unknown; size: number; depth: number };
const { fixtureSize: maxSize, fixtureDepth: maxDepth } = caps;
type HitLimit = (code: FeasibilityLimitCode) => undefined;
function primitive(value: unknown, limit: HitLimit): Candidate | undefined {
  if (value === undefined) return;
  const size = JSON.stringify(value).length;
  return size <= maxSize ? { value, size, depth: 0 } : limit('fixture-size');
}

export function fixtureBuilder(index: TypeIndex) {
  const cache = new Map<string, { candidate: Candidate; limits: FeasibilityLimitCode[] }>();
  const scalars = new Map<string, { name: string; chain: Constraints[]; limited: boolean }>();
  const small = new Map<string, boolean>();
  const { types } = index;
  function scalar(type: string) {
    const cached = scalars.get(type);
    if (cached) return cached;
    let name = type;
    const chain: Constraints[] = [], seen = new Set<string>();
    while (!seen.has(name) && chain.length < caps.fixtureScalarChain) {
      seen.add(name);
      const item = types.get(name);
      if (item) chain.push(item);
      if (item?.kind !== 'Scalar' || !item.base) break;
      name = item.base;
    }
    const entry = { name: name.replace(/^TypeSpec\./, ''), chain, limited: chain.length === caps.fixtureScalarChain && !seen.has(name) };
    scalars.set(type, entry);
    return entry;
  }

  function defaultScalar(type: string, field: Constraints, name: string, chain: Constraints[], limit: HitLimit) {
    const allowed = (value: unknown) => {
      const result = index.normalize(value, type, field);
      if (result.resource) limit(result.resource);
      return result.error === undefined;
    };
    if (name === 'string') {
      const length = Math.max(1, ...chain.map(item => item.minLength ?? 0));
      const oversized = length > caps.fixtureString, longPattern = chain.some(item => (item.pattern?.length ?? 0) > caps.fixturePattern);
      if (oversized) limit('fixture-string');
      if (longPattern) limit('fixture-pattern');
      if (oversized || longPattern) return;
      const options = ['a'.repeat(length), 'A'.repeat(length), '0'.repeat(length), ''];
      const match = options.find(allowed);
      if (match !== undefined) return primitive(match, limit);
      const probe = stringDomain(chain).probe();
      if (probe.value !== undefined && probe.value.length <= caps.fixtureString && allowed(probe.value)) return primitive(probe.value, limit);
      if ((probe.value?.length ?? 0) > caps.fixtureString) limit('fixture-string');
      if (probe.reason === 'string-size') limit('expanded-sample-string');
      if (probe.reason === 'pattern-limit') limit('pattern-search');
      return;
    }
    if (numeric.test(name)) {
      const points: unknown[] = [0, 1, -1];
      for (const constraints of chain) for (const key of thresholds) {
        const exact = parseInteger(constraints.exactBounds?.[key]);
        const value = exact ?? constraints[key];
        if (value === undefined) continue;
        const direction = key.startsWith('min') ? 1 : -1;
        points.push(value, adjacentInteger(value, direction),
          typeof value === 'number' ? value + direction / 2 : undefined);
      }
      return primitive(points.find(point => point !== undefined && allowed(point)), limit);
    }
    if (name === 'boolean') return primitive(false, limit);
    if (name === 'null' || name === 'unknown') return primitive(null, limit);
    if (dates.has(name)) return primitive(dates.get(name), limit);
    if (literal.test(name)) return primitive(JSON.parse(name), limit);
    const member = types.get(type.slice(0, type.lastIndexOf('.')));
    if (member?.kind === 'Enum') return primitive(member.values[member.members.indexOf(type)], limit);
    if (types.get(type)?.kind === 'Scalar' && allowed({ $opaque: 'a' })) return primitive({ $opaque: 'a' }, limit);
  }

  function build(type: string, field: Constraints = empty, reportLimit: (code: FeasibilityLimitCode) => void) {
    let work = caps.fixtureWork;
    const observed: FeasibilityLimitCode[] = [];
    const limit: HitLimit = code => { reportLimit(code); observed.push(code); return undefined; };
    const active = new Set<string>();
    function visit(type: string, field: Constraints, depth: number): Candidate | undefined {
      if (--work < 0) return limit('fixture-work');
      if (depth > maxDepth) return limit('fixture-depth');
      if (active.has(type)) return;
      const key = type + '\0' + constraintKey(field), saved = cache.get(key);
      if (saved && saved.candidate.depth + depth <= maxDepth) {
        for (const code of saved.limits) limit(code);
        return saved.candidate;
      }
      active.add(type);
      const start = observed.length, answer = shape(type, field, depth);
      active.delete(type);
      if (answer && cache.size < 4096) {
        const limits = observed.slice(start);
        // В другом месте может хватить глубины или работы на предыдущую ветвь объединения.
        if (!limits.includes('fixture-depth') && !limits.includes('fixture-work')) {
          cache.set(key, { candidate: answer, limits: [...new Set(limits)] });
        }
      }
      return answer;
    }
    function shape(type: string, field: Constraints, depth: number): Candidate | undefined {
      const item = types.get(type), array = item?.element ?? arrayType(type);
      if (item?.kind === 'Union') {
        for (const branch of item.variants) {
          const candidate = visit(branch, field, depth + 1);
          if (candidate) return { ...candidate, depth: candidate.depth + 1 };
          if (work < 0) break;
        }
        return;
      }
      if (item?.kind === 'Enum') return primitive(item.values[0], limit);
      if (item?.kind === 'Model' || item?.kind === 'Record') {
        const fields: [string, unknown][] = [];
        let size = 2, height = 0;
        if ((work -= item.properties.length) < 0) return limit('fixture-work');
        for (const property of item.properties) {
          if (property.optional) continue;
          const child = visit(property.type, property, depth + 1);
          if (!child) return;
          size += JSON.stringify(property.name).length + 2 + child.size;
          if (size > maxSize) return limit('fixture-size');
          height = Math.max(height, child.depth + 1);
          fields.push([property.name, child.value]);
        }
        return { value: Object.fromEntries(fields), size, depth: height };
      }
      if (array || item?.kind === 'Tuple') {
        const value: unknown[] = [];
        let size = 2, height = 0;
        const elements = item?.elements;
        const length = elements?.length ?? Math.max(field.minItems ?? 0, item?.minItems ?? 0);
        if (!Number.isSafeInteger(length) || length < 0 ||
            length > Math.min(field.maxItems ?? Infinity, item?.maxItems ?? Infinity)) return;
        if (length > caps.fixtureItems) return limit('fixture-items');
        for (let i = 0; i < length; i++) {
          const child = visit(elements?.[i] ?? array!, empty, depth + 1);
          if (!child) return;
          value.push(child.value);
          size += child.size + 1;
          if (size > maxSize) return limit('fixture-size');
          height = Math.max(height, child.depth + 1);
        }
        return { value, size, depth: height };
      }
      const { name, chain, limited } = scalar(type);
      return limited ? limit('fixture-scalar-chain') : defaultScalar(type, field, name, [field, ...chain], limit);
    }
    return visit(type, field, 0)?.value;
  }

  // Перебор нескольких вложенных вариантов оправдан только на малых типах.
  // Шаблоны проверяются в построителе скаляра и один раз на готовой фикстуре.
  function simple(type: string) {
    const cached = small.get(type);
    if (cached !== undefined) return cached;
    let left = 16;
    function check(type: string, depth: number): boolean {
      if (--left < 0 || depth > 3) return false;
      const item = types.get(type), element = item?.element ?? arrayType(type);
      if (item?.kind === 'Model') return item.properties.every(p => !p.pattern && check(p.type, depth + 1));
      if (item?.kind === 'Union') return item.variants.every(child => check(child, depth + 1));
      if (item?.kind === 'Tuple') return item.elements.every(child => check(child, depth + 1));
      if (element) return (item?.minItems ?? 0) <= 4 && check(element, depth + 1);
      return scalar(type).chain.every(part => !part.pattern);
    }
    const answer = check(type, 0);
    small.set(type, answer);
    return answer;
  }

  function neighbors(field: Parameter): unknown[] {
    const { name } = scalar(field.type);
    const value = dates.get(name);
    if (!value) return [];
    if (name === 'plainTime') return ['11:59:59', '12:00:01'];
    return ['1999-12-31' + value.slice(10), '2000-01-02' + value.slice(10)];
  }
  return { build, simple, neighbors };
}
