import { predicate } from './coverage.mjs';
import { boundaryInputs } from './boundary-types.mjs';
import { typeIndex } from './trace-types.mjs';
import { stringDomain } from './string-domain.mjs';
import { scopeSamples } from './exploration-scopes.mjs';
import type { Constraints, Operation, Spec } from './model.mjs';
import type { Arguments, Hints, Observations, Outcome, SampleBoundaries, SampleLimit, SampleLimitCode, SearchLimit } from './exploration-model.mjs';

type Field = Constraints & { type: string; name?: string; optional?: boolean };
type Choices = [name: string, values: unknown[]][];
type LimitInfo = Pick<SampleLimit, 'reason' | 'type' | 'size'>;
type Position = number | '*';

const literal = (name: string) => /^(?:true|false|null|-?\d+(?:\.\d+)?|"(?:[^"\\]|\\.)*")$/.test(name);
const numeric = /^(?:u?int\d+|float\d*|decimal\d*|numeric|integer|safeint)$/;
const comparisons = new Set(['gt', 'ge', 'lt', 'le', 'eq', 'ne']);
const dates = new Map([
  ['plainDate', '2000-01-01'], ['plainTime', '12:00:00'],
  ['utcDateTime', '2000-01-01T12:00:00Z'], ['offsetDateTime', '2000-01-01T12:00:00+01:00'],
]);
export const basicSampleCaps = { combinations: 32, values: 12, depth: 4, size: 8192, work: 1024 } as const;
const maxSize = basicSampleCaps.size;

function matchesLength(value: unknown, size: number) {
  if (typeof value !== 'string') return false;
  let count = 0;
  for (const _ of value) if (++count > size) return false;
  return count === size;
}

function operandPath(value: unknown) {
  if (value && typeof value === 'object' && 'path' in value && typeof value.path === 'string') return value.path;
}

// Вариации одного параметра пробуем до многомерного перебора.
function product(fields: Choices, cap: number, limit: (code: 'combinations') => void): Arguments[] {
  if (fields.some(([, choices]) => !choices.length)) return [];
  const count = fields.reduce((n, [, choices]) => n * choices.length, 1);
  if (count > cap) limit('combinations');
  const results: Arguments[] = [], base = fields.map(([, choices]) => choices[0]);
  const emit = (values: unknown[]) => {
    const row = Object.fromEntries<unknown>(fields.flatMap(([k], i) => values[i] === undefined ? [] : [[k, values[i]]]));
    results.push(row);
  };
  emit(base);
  if (count > cap) {
    for (let k = 1; k < cap && results.length < cap; k++) {
      for (let i = 0; i < fields.length && results.length < cap; i++) {
        const choices = fields[i][1];
        if (k < choices.length) emit(base.with(i, choices[k]));
      }
    }
  }
  for (let i = 1; i < count && i < cap && results.length < cap; i++) {
    let n = i, changed = 0;
    const row = fields.map(([, choices]) => {
      const position = n % choices.length;
      if (position) changed++;
      n = Math.floor(n / choices.length);
      return choices[position];
    });
    // Варианты каждого поля уже уникальны. Для большой модели не храним
    // копии всех строк в виде ключей JSON, пропускаем однофакторные повторы.
    if (count <= cap || changed > 1) emit(row);
  }
  return results;
}

// После inspect обходим только проверенные узлы в исходном порядке. Содержимое
// literal не является выражением, даже если ключи совпадают с операторами.
export function visitOperators(expr: unknown, visit: (name: string, argument: unknown) => void, limit = Infinity) {
  const stack: { node: Record<string, unknown>; keys: string[]; next: number }[] = [];
  function enter(value: unknown) {
    if (value && typeof value === 'object' && !('literal' in value)) {
      stack.push({ node: value as Record<string, unknown>, keys: Object.keys(value), next: 0 });
    }
  }
  enter(expr);
  while (stack.length) {
    const frame = stack[stack.length - 1];
    if (frame.next === frame.keys.length) { stack.pop(); continue; }
    if (limit-- <= 0) return false;
    const name = frame.keys[frame.next++], argument = frame.node[name];
    visit(name, argument);
    enter(argument);
  }
  return true;
}

export function inputs(ir: Spec, boundaries: SampleBoundaries | undefined, strong: boolean, limited: Set<SearchLimit>,
    observations: Observations = new Map(), details: SampleLimit[] = [], index = typeIndex(ir),
    observeLimit?: (code: SampleLimitCode, reason?: string, outcome?: string, resource?: string) => void) {
  const hints: Hints = new Map(), { types } = index;
  const domains = new Map<string, ReturnType<typeof stringDomain>>(), sizes = new Map<string, Set<number>>();
  const positions = new Map<string, Set<Position>>();
  const combinations = strong ? 96 : basicSampleCaps.combinations, perField = strong ? 24 : basicSampleCaps.values;
  const maxDepth = strong ? 6 : basicSampleCaps.depth;
  let remaining: number;
  let outcome: string | undefined;
  function hint<T>(map: Map<string, Set<T>>, op: string, path: string, value: T) {
    const key = op + ':' + path;
    const values = map.get(key);
    if (values) values.add(value);
    else map.set(key, new Set([value]));
  }
  // У локального элемента коллекции нет фиксированного индекса. Его
  // варианты пробуем в нулевой позиции и как заполнение всего массива.
  function inputPath(op: string, path: string) {
    if (!/\.(?:\*|\d+)(?:\.|$)/.test(path)) return path;
    const [root, ...parts] = path.split('.');
    let address = root;
    for (const part of parts) {
      if (part === '*' || /^(0|[1-9]\d*)$/.test(part) && Number(part) < 0xffffffff) {
        hint(positions, op, address, part === '*' ? '*' : Number(part));
      }
      address += '.' + (part === '*' ? '0' : part);
    }
    return address;
  }
  for (const point of boundaries?.points ?? []) {
    if (!point.available) continue;
    for (const source of boundaryInputs.get(point) ?? [point]) {
      const path = inputPath(point.operation, source.path);
      if (source.measure === 'length' || source.measure === 'items') {
        // Размеры строк и массивов на доступных границах всегда целые JS-числа.
        if (typeof point.value === 'number') hint(sizes, point.operation, path, point.value);
      } else hint(hints, point.operation, path, point.value);
    }
  }
  for (const rule of ir.rules) {
    const op = rule.owner;
    visitOperators(predicate(rule), (operator, args) => {
      if (comparisons.has(operator) && Array.isArray(args)) {
        const [left, right]: unknown[] = args;
        const first = operandPath(left);
        const input = first ?? operandPath(right), raw = first ? right : left;
        const value = raw && typeof raw === 'object' && 'literal' in raw ? raw.literal : raw;
        if (input && (typeof value !== 'object' || value === null)) {
          const path = inputPath(op, input);
          hint(hints, op, path, value);
          if (typeof value === 'number') {
            hint(hints, op, path, value - 1);
            hint(hints, op, path, value + 1);
          }
        }
      }
    });
  }
  const scoped = scopeSamples(ir, hints, observations, perField);

  function limit(op: Operation, path: string, code: SampleLimitCode, info: LimitInfo = {}, resource?: string) {
    limited.add(code);
    details.push({ limit: code, operation: op.id, source: op.source, path, ...info });
    observeLimit?.(code, info.reason, outcome, resource);
  }
  function fields(operation: Operation, specs: (Field & { name: string })[], path: string, depth: number,
      schema = path, tuple = false): Arguments[] {
    const choices: Choices = [];
    for (const p of specs) {
      if (remaining < 0) {
        observeLimit?.('value-size', 'field-count', outcome);
        if (!p.optional) return [];
        continue;
      }
      const location = tuple ? schema + '[' + p.name + ']' : schema + '.' + p.name;
      const list = values(operation, p, path + '.' + p.name, depth, location);
      choices.push([p.name, p.optional ? [undefined, ...list] : list]);
    }
    return product(choices, combinations, code => limit(operation, path, code));
  }
  function values(operation: Operation, spec: Field, path: string, depth: number, schema = path): unknown[] {
    if (--remaining < 0) {
      if (remaining === -1) limit(operation, path, 'value-size', { reason: 'field-count' });
      else observeLimit?.('value-size', 'field-count', outcome);
      return [];
    }
    if (depth > maxDepth) { limit(operation, path, 'value-depth'); return []; }
    // У наблюдения путь конкретный (arg.items.0), а у ограничения он общий
    // для типа элемента (arg.items[]) или отдельной ветви объединения.
    const original = spec.type, key = operation.id + ':' + path, bound = operation.id + ':' + schema;
    const direct = new Set(hints.get(key));
    if (key !== bound) for (const value of hints.get(bound) ?? []) direct.add(value);
    const before = details.length, distinct = new Map<string, unknown>();
    const seenLimits = new Set<SampleLimitCode>();
    function fail(code: SampleLimitCode, info?: LimitInfo, resource?: string) {
      if (seenLimits.has(code)) { observeLimit?.(code, info?.reason, outcome, resource); return; }
      seenLimits.add(code);
      limit(operation, path, code, { type: original, ...info }, resource);
    }
    function offer(value: unknown) {
      if (value === undefined) return false;
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        // На широкой модели даже одна строка JSON может оказаться слишком
        // велика. Прерываем подсчёт уже на первых полях, переваливших лимит.
        let length = 1;
        for (const field of Object.keys(value)) {
          length += JSON.stringify(field).length + 2 + JSON.stringify((value as Record<string, unknown>)[field]).length;
          if (length > maxSize) { fail('value-size', { reason: 'json-size' }); return false; }
        }
      }
      const match = index.normalize(value, original, spec);
      if (match.reason) fail('no-values', { reason: match.reason }, match.resource);
      if (match.error) return false;
      const encoded = JSON.stringify(value);
      if (encoded.length > maxSize) { fail('value-size', { reason: 'json-size' }); return false; }
      if (distinct.size === perField && !distinct.has(encoded)) { fail('values'); return false; }
      distinct.set(encoded, value);
      return true;
    }
    // В исходном вызове могут быть ссылки на непредставленные значения.
    // Подсказка дополняет генератор, только если проходит ту же проверку типа.
    function observed(size?: number) {
      const fields = path.split('.');
      for (const call of observations.get(operation.id) ?? []) {
        const value = fields.reduce<unknown>((v, k) =>
          v != null && Object.hasOwn(v, k) ? (v as Record<string, unknown>)[k] : undefined, call);
        if (size !== undefined && !matchesLength(value, size)) continue;
        if (offer(value)) return true;
      }
      return false;
    }
    const candidates: unknown[] = [];
    const bounds: [Field, ...Constraints[]] = [spec], visited = new Set<Constraints>(bounds);
    let name = original, def = types.get(name);
    while (def?.kind === 'Scalar' && !numeric.test(name) && def.base && !visited.has(def)) {
      visited.add(def);
      bounds.push(def);
      name = def.base;
      def = types.get(name);
    }
    if (def) bounds.push(def);
    for (const value of direct) if (!offer(value) && distinct.size === perField) break;
    scoped(key, name, bounds, offer, fail);
    if (literal(name)) candidates.push(JSON.parse(name));
    else if (numeric.test(name)) {
      for (const b of bounds) for (const k of ['minValue', 'maxValue', 'minValueExclusive', 'maxValueExclusive'] as const) {
        if (b[k] !== undefined) candidates.push(b[k], b[k] + 1, b[k] - 1);
      }
      candidates.push(0, 1, -1, 2);
    } else if (name === 'boolean') candidates.push(false, true);
    else if (name === 'unknown') candidates.push(null, 0, 'x', true, [], {});
    else if (dates.has(name)) candidates.push(dates.get(name));
    else if (name === 'string') {
      for (const value of ['x', '', 'A', '1']) offer(value);
      const lengths = new Set<number | undefined>(sizes.get(key));
      if (key !== bound) for (const size of sizes.get(bound) ?? []) lengths.add(size);
      for (const b of bounds) {
        if (b.minLength !== undefined) lengths.add(b.minLength);
        if (b.maxLength !== undefined) lengths.add(b.maxLength);
      }
      const constraint = JSON.stringify(bounds.map(b => [b.minLength, b.maxLength, b.pattern]));
      if (!domains.has(constraint)) domains.set(constraint, stringDomain(bounds));
      const domain = domains.get(constraint)!;
      lengths.add(undefined); // Допустимое значение может лежать за обеими ближайшими границами.
      nextSize: for (const size of lengths) {
        if (size === undefined && distinct.size) break;
        if (size !== undefined) {
          for (const value of distinct.values()) if (matchesLength(value, size)) continue nextSize;
        }
        const probe = domain.probe(size);
        if (probe.status === 'impossible') continue;
        if (probe.status === 'witness' && offer(probe.value)) continue;
        if (!observed(size) && probe.status === 'unknown') {
          fail(probe.reason === 'string-size' ? 'value-size' : 'no-values',
            { reason: probe.reason, ...(size !== undefined && { size }) });
        }
      }
    } else if (def?.kind === 'Enum') {
      for (const value of def.values) if (!offer(value) && distinct.size === perField) break;
    } else if (def?.kind === 'Union') {
      for (const type of def.variants) {
        candidates.push(...values(operation, { ...spec, type }, path, depth + 1, schema + '<' + type + '>'));
        if (remaining < 0) break;
      }
    } else if (def?.kind === 'Model') candidates.push(...fields(operation, def.properties ?? [], path, depth + 1, schema));
    else if (def?.kind === 'Record') candidates.push({});
    else if (def?.kind === 'Tuple') {
      const specs = def.elements.map((type, i) => ({ type, name: String(i) }));
      candidates.push(...fields(operation, specs, path, depth + 1, schema, true).map(row => Object.values(row)));
    } else if (def?.kind === 'Array') {
      offer([]);
      const requested = positions.get(key), cells = new Set<number>();
      let required = 0;
      for (const position of requested ?? []) {
        const i = position === '*' ? 0 : position;
        if (bounds.some(b => b.maxItems !== undefined && i >= b.maxItems)) continue;
        if (1 + (i + 1) * 2 > maxSize) { fail('value-size', { reason: 'json-size', size: i + 1 }); continue; }
        cells.add(i);
        required = Math.max(required, i + 1);
      }
      const lengths = new Set<number>();
      if (required) lengths.add(bounds.reduce((n, b) => Math.max(n, b.minItems ?? 0), required));
      lengths.add(1);
      lengths.add(2);
      for (const size of sizes.get(key) ?? []) lengths.add(size);
      if (key !== bound) for (const size of sizes.get(bound) ?? []) lengths.add(size);
      for (const b of bounds) {
        if (b.minItems !== undefined) lengths.add(b.minItems);
        if (b.maxItems !== undefined) lengths.add(b.maxItems);
      }
      const choices = new Map<number, unknown[]>(), element = def.element;
      function at(i: number) {
        if (!choices.has(i)) choices.set(i, values(operation, { type: element }, path + '.' + i, depth + 1, schema + '[]'));
        return choices.get(i)!;
      }
      const width = (v: unknown) => JSON.stringify(v).length + 1;
      samples: for (const size of lengths) {
        if (!Number.isInteger(size) || size <= 0 || bounds.some(b =>
          b.minItems !== undefined && size < b.minItems || b.maxItems !== undefined && size > b.maxItems)) continue;
        // Даже однозначное число требует ещё одного символа для разделителя.
        if (1 + size * 2 > maxSize) { fail('value-size', { reason: 'json-size', size }); continue; }
        const selected: Choices = [];
        for (const i of cells) if (i < size) selected.push([String(i), at(i)]);
        const elements = selected[0]?.[1] ?? at(0);
        if (!elements.length) continue;
        if (!selected.length) {
          const item = elements.find(v => 1 + size * width(v) <= maxSize);
          if (item === undefined) { fail('value-size', { reason: 'json-size', size }); continue; }
          if (!offer(Array(size).fill(item)) && distinct.size === perField) break;
          continue;
        }
        // Меняем только запрошенные позиции. Проверяем размер всей записи
        // до выделения массива, включая остальные одинаковые элементы.
        const smallest = elements.reduce((a, b) => width(a) <= width(b) ? a : b);
        for (const row of product(selected, perField, () => fail('values'))) {
          const item = requested?.has('*') ? row[0] : smallest;
          let length = 1 + (size - selected.length) * width(item);
          for (const [i] of selected) length += width(row[i]);
          if (length > maxSize) { fail('value-size', { reason: 'json-size', size }); continue; }
          const array = Array(size).fill(item);
          for (const [i] of selected) array[Number(i)] = row[i];
          if (!offer(array) && distinct.size === perField) break samples;
        }
      }
    } else {
      const parent = types.get(name.slice(0, name.lastIndexOf('.')));
      if (parent?.kind === 'Enum') {
        const position = parent.members.indexOf(name);
        if (position >= 0) candidates.push(parent.values[position]);
      }
    }
    for (const value of candidates) {
      if (!offer(value) && distinct.size === perField) break;
    }
    if (!distinct.size && path.startsWith('arg.') && !observed() && details.length === before) {
      fail('no-values', { reason: 'no-candidate' });
    }
    return [...distinct.values()];
  }

  return (operation: Operation) => {
    outcome = undefined;
    remaining = strong ? 4096 : basicSampleCaps.work;
    const args = fields(operation, operation.parameters, 'arg', 0);
    const outcomes = operation.returns.flatMap<Outcome>(type => {
      outcome = type;
      const results = values(operation, { type }, 'result', 0);
      if (!results.length) return [{ type }];
      return results.map(value => ({ type, value }));
    });
    if (!args.length || !outcomes.length) limited.add('no-values');
    return { args, outcomes };
  };
}
