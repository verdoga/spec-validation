import { compareNumbers } from './exact.mjs';
import { operands } from './expression-operators.mjs';
import { blocked, primitive, record, validName, validPath, type Primitive } from './expression-values.mjs';

export interface ChangesMeter {
  depth: number;
  limited: boolean;
  limit(): void;
  spend(amount?: number): boolean;
}

interface Reference { kind: 'ref'; path: string }
interface WithDefault { kind: 'default-object'; ref: Reference }
interface EntryKey { kind: 'entry-key' }
export interface Entries { kind: 'entries'; ref: Reference; excluded: readonly string[] }
export interface Formula {
  kind: 'formula';
  op: 'and' | 'or' | 'not' | 'if' | 'implies' | 'eq' | 'ne' | 'changed' | 'unchanged' | 'exists' | 'absent' | 'subset' | 'contains';
  terms: Term[];
  at: string;
}
type Constant = Primitive | readonly Primitive[];
export type Term = { kind: 'unknown' | 'empty-object' } | EntryKey | { kind: 'entry'; key: EntryKey } |
  { kind: 'constant'; value: Constant; result?: true } | Reference | WithDefault | Entries |
  { kind: 'count'; entries: Entries } | Formula;

type ResultTest = (target: string, op: 'is' | 'isAssignable') => boolean | undefined;
interface Scope {
  bindings: ReadonlyMap<string, Term>;
  functions: ReadonlyMap<string, Definition>;
}
interface Definition {
  params: string[];
  body: unknown;
  at: string;
  scope: Scope;
}

const opaque: Term = { kind: 'unknown' };
const constant = (value: Constant): Term => ({ kind: 'constant', value });
const ref = (path: string): Reference => ({ kind: 'ref', path });
const list = (term: Term): readonly Primitive[] | undefined =>
  term.kind === 'constant' && Array.isArray(term.value) ? term.value : undefined;

export function literalOutcome(outcome: string, meter: ChangesMeter): Primitive | undefined {
  if (!meter.spend(1 + Math.floor(outcome.length / 64)) ||
      !/^(?:true|false|null|-?(?:0|[1-9]\d*)|"(?:[^"\\]|\\.)*")$/.test(outcome)) return;
  try {
    const value: Primitive = JSON.parse(outcome);
    if (typeof value !== 'number' || Number.isSafeInteger(value)) return value;
  } catch {
    // Имя в синтетическом IR может оказаться некорректным JSON-литералом.
  }
}

/** Подставляет значения маршрута, сохраняя ссылки на снимки и результат. */
export function projectChanges(expression: unknown, meter: ChangesMeter, testResult: ResultTest, precondition = false,
    result?: Primitive): Term {
  const outer: Scope = { bindings: new Map(), functions: new Map() };
  const cache = new WeakMap<Scope, WeakMap<object, Term>>();

  function evaluate(expr: unknown, scope: Scope, at: string, depth: number, calls: number): Term {
    if (depth > meter.depth) meter.limit();
    if (!meter.spend()) return opaque;
    if (expr === null || typeof expr !== 'object') return project(expr, scope, at, depth, calls);
    let values = cache.get(scope);
    if (!values) cache.set(scope, values = new WeakMap());
    const previous = values.get(expr);
    if (previous) return previous;
    const term = project(expr, scope, at, depth, calls);
    values.set(expr, term);
    return term;
  }

  function project(expr: unknown, scope: Scope, at: string, depth: number, calls: number): Term {
    if (typeof expr === 'number' && !Number.isFinite(expr)) return opaque;
    if (primitive(expr)) return constant(expr);
    if (Array.isArray(expr)) {
      if (!meter.spend(expr.length)) return opaque;
      const values: Primitive[] = [];
      for (const child of expr) {
        const next = evaluate(child, scope, at + '[' + values.length + ']', depth + 1, calls);
        if (next.kind !== 'constant' || !primitive(next.value)) return opaque;
        values.push(next.value);
      }
      return constant(values);
    }
    if (!record(expr)) return opaque;
    const keys = Object.keys(expr);
    if (keys.length !== 1) return opaque;
    const op = keys[0], value = expr[op], operand = at + '.' + op;
    const child = (node: unknown, selector: string, next = scope) =>
      evaluate(node, next, selector, depth + 1, calls);
    const term = (index: number) => child((value as unknown[])[index], operand + '[' + index + ']');
    const formula = (op: Formula['op'], ...terms: Term[]): Formula => ({ kind: 'formula', op, terms, at });

    if (op === 'literal') {
      if (primitive(value)) return constant(value);
      if (record(value) && Object.keys(value).length === 0) return { kind: 'empty-object' };
      return opaque;
    }
    if (op === 'path' && validPath(value)) {
      const [name, ...tail] = value.split('.');
      const bound = scope.bindings.get(name);
      if (!bound) {
        if (precondition && (name === 'new' || name === 'result')) return opaque;
        if (name === 'result' && !tail.length && result !== undefined) return { kind: 'constant', value: result, result: true };
        return ['old', 'new', 'arg', 'result', 'state'].includes(name) ? ref(value) : opaque;
      }
      if (!tail.length) return bound;
      if (bound.kind === 'ref' || bound.kind === 'default-object') {
        return ref((bound.kind === 'ref' ? bound.path : bound.ref.path) + '.' + tail.join('.'));
      }
      if (bound.kind === 'entry' && tail.length === 1 && tail[0] === 'key') return bound.key;
      const items = list(bound);
      if (items && tail.length === 1 && /^(0|[1-9]\d*)$/.test(tail[0]) && Number(tail[0]) < items.length) {
        return constant(items[Number(tail[0])]);
      }
      return opaque;
    }
    if ((op === 'old' || op === 'new' && !precondition) && validPath(value)) return ref(op + '.' + value);
    if ((op === 'changed' || op === 'unchanged') && !precondition && validPath(value)) {
      return formula(op, ref('old.' + value), ref('new.' + value));
    }
    if (op === 'not' || op === 'exists' || op === 'absent') return formula(op, child(value, operand));
    if (op === 'entries' || op === 'count') {
      const input = child(value, operand);
      if (op === 'entries' && (input.kind === 'ref' || input.kind === 'default-object')) {
        return { kind: 'entries', ref: input.kind === 'ref' ? input : input.ref, excluded: [] };
      }
      if (op === 'count' && input.kind === 'entries') return { kind: 'count', entries: input };
      const items = list(input);
      return op === 'count' && items ? constant(items.length) : opaque;
    }
    if (!Array.isArray(value) || !meter.spend(value.length)) return opaque;
    if (op === 'let' && value.length === 3 && validName(value[0])) {
      const bindings = new Map(scope.bindings).set(value[0], term(1));
      return child(value[2], operand + '[2]', { ...scope, bindings });
    }
    if (op === 'define' && value.length === 2 && record(value[0])) {
      const { name, params, body } = value[0];
      if (!validName(name) || !Array.isArray(params) || params.length > 64 || !params.every(validName) ||
          new Set(params).size !== params.length || !Object.hasOwn(value[0], 'body') || Object.keys(value[0]).length !== 3) {
        return opaque;
      }
      const functions = new Map(scope.functions), next = { ...scope, functions };
      functions.set(name, { params, body, scope: next, at: operand + '[0].body' });
      return child(value[1], operand + '[1]', next);
    }
    if (op === 'call' && typeof value[0] === 'string') {
      const definition = scope.functions.get(value[0]);
      if (!definition || definition.params.length !== value.length - 1) return opaque;
      if (calls >= 64) { meter.limit(); return opaque; }
      const bindings = new Map(definition.scope.bindings);
      for (const [index, name] of definition.params.entries()) bindings.set(name, term(index + 1));
      return evaluate(definition.body, { ...definition.scope, bindings }, definition.at, depth + 1, calls + 1);
    }
    if (op === 'if' && value.length === 3) {
      const guard = term(0);
      const known = literalTruth(guard);
      if (known !== undefined) return term(known ? 1 : 2);
      const yes = term(1), no = term(2);
      if (guard.kind === 'formula' && guard.op === 'exists' && guard.terms[0].kind === 'ref' &&
          yes.kind === 'ref' && guard.terms[0].path === yes.path && no.kind === 'empty-object') {
        return { kind: 'default-object', ref: yes };
      }
      return formula(op, guard, yes, no);
    }
    if (op === 'and' || op === 'or') {
      if (!value.length) return opaque;
      const terms: Term[] = [];
      let all = true;
      for (let i = 0; i < value.length; i++) {
        const input = term(i);
        const bit = literalTruth(input);
        if (bit === (op === 'or')) return constant(op === 'or');
        all &&= bit !== undefined;
        terms.push(input);
      }
      if (all) return constant(op === 'and');
      return { kind: 'formula', op, terms, at };
    }
    if (op === 'implies' && value.length === 2) {
      const guard = term(0);
      if (literalTruth(guard) === false) return constant(true);
      return formula(op, guard, term(1));
    }
    if ((op === 'eq' || op === 'ne' || op === 'subset' || op === 'contains') && value.length === 2) {
      const left = term(0), right = term(1);
      if ((op === 'eq' || op === 'ne') && left.kind === 'constant' && right.kind === 'constant' &&
          primitive(left.value) && primitive(right.value)) {
        if (typeof left.value !== 'number' || typeof right.value !== 'number') {
          return constant((left.value === right.value) === (op === 'eq'));
        }
        const order = compareNumbers(left.value, right.value);
        if (order !== undefined) return constant((order === 0) === (op === 'eq'));
      }
      return formula(op, left, right);
    }
    if ((op === 'is' || op === 'isAssignable') && value.length === 2) {
      const left = term(0), right = term(1);
      const fromResult = left.kind === 'ref' && left.path === 'result' || left.kind === 'constant' && left.result;
      if (!fromResult || right.kind !== 'constant' || typeof right.value !== 'string') return opaque;
      const answer = testResult(right.value, op);
      return answer === undefined ? opaque : constant(answer);
    }
    if (op === 'get' && value.length === 2) {
      const target = term(0), name = term(1);
      if ((target.kind === 'ref' || target.kind === 'default-object') && name.kind === 'constant' &&
          validPath(name.value) && !name.value.includes('.')) {
        return ref((target.kind === 'ref' ? target.path : target.ref.path) + '.' + name.value);
      }
      return opaque;
    }
    if (op === 'slice' && value.length === 3) {
      const all = list(term(0)), start = term(1), end = term(2);
      if (all && start.kind === 'constant' && end.kind === 'constant' && typeof start.value === 'number' &&
          typeof end.value === 'number' && Number.isSafeInteger(start.value) && Number.isSafeInteger(end.value) &&
          start.value >= 0 && start.value <= end.value && end.value <= all.length && meter.spend(end.value - start.value)) {
        return constant(all.slice(start.value, end.value));
      }
      return opaque;
    }
    if (op === 'filter') {
      const source = term(0);
      if (source.kind !== 'entries') return opaque;
      const parsed = operands(op, value, () => ({ type: 'invalid' }));
      if (!('names' in parsed) || !parsed.names || parsed.names.length !== 1) return opaque;
      const key: EntryKey = { kind: 'entry-key' };
      const nested = { ...scope, bindings: new Map(scope.bindings).set(parsed.names[0], { kind: 'entry', key }) };
      const guard = child(value.at(-1), operand + '[' + (value.length - 1) + ']', nested);
      const excluded = excludedKeys(guard, key);
      if (!excluded || !meter.spend(source.excluded.length + excluded.length)) return opaque;
      return { ...source, excluded: [...new Set([...source.excluded, ...excluded])].sort() };
    }
    return opaque;
  }

  return evaluate(expression, outer, '$', 0, 0);
}

function excludedKeys(guard: Term, entryKey: EntryKey): readonly string[] | undefined {
  if (guard.kind !== 'formula') return;
  if (guard.op === 'ne') {
    const [left, right] = guard.terms;
    const other = left === entryKey ? right : right === entryKey ? left : undefined;
    if (other?.kind === 'constant' && typeof other.value === 'string' && !blocked.has(other.value)) {
      return [other.value];
    }
    return;
  }
  if (guard.op === 'not') {
    const [inside] = guard.terms;
    if (inside.kind !== 'formula' || inside.op !== 'contains' || inside.terms[1] !== entryKey) return;
    const keys = list(inside.terms[0]);
    if (keys?.every((key): key is string => typeof key === 'string' && !blocked.has(key))) return keys;
  }
}

export function literalTruth(term: Term): boolean | undefined {
  if (term.kind === 'constant' && typeof term.value === 'boolean') return term.value;
  if (term.kind === 'formula' && term.op === 'not') {
    const value = literalTruth(term.terms[0]);
    return value === undefined ? undefined : !value;
  }
}
