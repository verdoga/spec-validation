import { inherits } from './ancestry.mjs';
import { predicate } from './coverage.mjs';
import { isNumeric } from './exact.mjs';
import { operation, stateOps } from './expression-operators.mjs';
import { evaluateCheckedCondition } from './expression-run.mjs';
import { budget, primitive, record, unknown, type Primitive } from './expression-values.mjs';
import { solveOutcomeClauses, type AtomRestriction, type Clause, type Formula, type SolverAnswer, type Spend } from './outcome-solver.mjs';
import type { ResultValueKind, TypeIndex } from './trace-types.mjs';
import type { Rule } from './model.mjs';

type Term = { kind: 'constant'; value: Primitive | unknown[] } | { kind: 'path'; name: string } |
  { kind: 'boolean'; formula: Formula } | { kind: 'unknown' };
type LimitReason = 'work' | 'depth' | 'type-index';
type Answer = SolverAnswer | { status: 'limit'; reason: Exclude<LimitReason, 'work'> };
type PathIsBoolean = (rule: Rule, path: string) => boolean;
const typeLimit = Symbol('предел проверки типа исхода');
export const proofCaps = { nestedTypeIndexWork: 50_000, depth: 96 } as const;

const unavailable: Term = { kind: 'unknown' };
const comparison = new Set(['eq', 'ne', 'lt', 'le', 'gt', 'ge']);
const calculation = new Set(['add', 'sub', 'mul', 'div', 'mod']);
const runtimeKinds = new Set<string>(['number', 'string', 'boolean', 'null', 'array', 'object']);
const constant = (value: Primitive | unknown[]): Term => ({ kind: 'constant', value });
const logic = (formula: Formula): Term => ({ kind: 'boolean', formula });

function negate(formula: Formula): Formula {
  if (typeof formula === 'boolean') return !formula;
  if (typeof formula === 'number') return -formula;
  return formula.op === 'not' ? formula.terms[0] : { op: 'not', terms: [formula] };
}

function combine(op: 'and' | 'or', terms: Formula[]): Formula {
  const neutral = op === 'and';
  if (terms.includes(!neutral)) return !neutral;
  const pending = terms.filter(term => term !== neutral);
  return !pending.length ? neutral : pending.length === 1 ? pending[0] : { op, terms: pending };
}

function conditional(c: Formula, a: Formula, b: Formula): Formula {
  if (typeof c === 'boolean') return c ? a : b;
  return combine('or', [combine('and', [c, a]), combine('and', [negate(c), b])]);
}

const literal = /^(?:true|false|null|-?\d+(?:\.\d+)?|"(?:[^"\\]|\\.)*")$/;

export function resultBooleans(index: TypeIndex, name: string) {
  const leaves = index.variants(name);
  return leaves.length > 0 && leaves.every(id => ['boolean', 'TypeSpec.boolean', 'true', 'false'].includes(id));
}

// Ссылка на дочерний результат сохраняет его значение и метку. Для
// базового типа учитываем формы потомков, включая непрозрачные скаляры.
function outcomeShapes(index: TypeIndex) {
  const remaining = new Map<string, number>(), descendants = new Set<string>();
  const forms = new Map<string, Set<ResultValueKind | undefined>>();
  const canCarryTag = (type: string) => index.types.get(type)?.kind === 'Model' || index.valueKind(type) === 'opaque';
  function shapes(type: string) {
    if (!forms.has(type)) forms.set(type, new Set([index.valueKind(type)]));
    return forms.get(type)!;
  }
  for (const { base } of index.types.values()) {
    if (base) remaining.set(base, (remaining.get(base) ?? 0) + 1);
  }
  const pending = [...index.types.keys()].filter(type => !remaining.has(type));
  for (const type of pending) {
    const base = index.types.get(type)?.base;
    if (!base) continue;
    for (const kind of shapes(type)) shapes(base).add(kind);
    if (canCarryTag(type) || descendants.has(type)) descendants.add(base);
    const degree = remaining.get(base)! - 1;
    remaining.set(base, degree);
    if (!degree) pending.push(base);
  }
  // Циклическая иерархия возможна в синтетической модели API.
  for (const [type, degree] of remaining) if (degree > 0) {
    shapes(type).add(undefined);
    descendants.add(type);
  }
  return { shapes, canCarryTag, descendants };
}

function nestedUnionTags(index: TypeIndex) {
  const candidates = new Set<string>(), tags = new Map<string, Set<string>>();
  function include(type: string) {
    if (index.types.get(type)?.kind === 'Union') candidates.add(type);
  }
  for (const type of index.types.values()) {
    for (const property of type.properties ?? []) include(property.type);
    for (const element of type.elements ?? []) include(element);
    if (type.element) include(type.element);
  }
  for (const type of candidates) for (const variant of index.types.get(type)?.variants ?? []) include(variant);
  // Общий индекс меток строится один раз и имеет собственную защиту
  // от квадратичного обхода пересекающихся объединений.
  let remaining: number = proofCaps.nestedTypeIndexWork;
  const spend = (count = 1) => (remaining -= count) >= 0;
  for (const type of candidates) {
    const pending = new Set([type]), leaves: string[] = [];
    for (const item of pending) {
      if (!spend()) return { candidates, tags, limited: true };
      const variants = index.types.get(item)?.variants;
      if (variants) {
        if (!spend(variants.length)) return { candidates, tags, limited: true };
        for (const variant of variants) pending.add(variant);
      } else leaves.push(item);
    }
    if (leaves.length < 2) continue;
    const first = leaves.find(item => index.types.get(item)?.kind === 'Model');
    // При нескольких совпавших модельных ветвях фикстура поля может
    // сохранить имя объединения. Возврат по ссылке передаёт эту метку.
    const seen = new Set<string>();
    for (let base = first; base && !seen.has(base); base = index.types.get(base)?.base) {
      seen.add(base);
      if (!spend(leaves.length)) return { candidates, tags, limited: true };
      const expected = base;
      if (!leaves.every(item => item === expected || inherits(index.assignable, item, expected))) continue;
      if (!tags.has(base)) tags.set(base, new Set());
      tags.get(base)!.add(type);
    }
  }
  return { candidates, tags, limited: false };
}

export function boundedOutcomeTypeTests(index: TypeIndex) {
  type Result = boolean | undefined | typeof typeLimit;
  const memo = new Map<string, Map<string, Result>>();
  let representation: ReturnType<typeof outcomeShapes> | undefined;
  let nestedTags: ReturnType<typeof nestedUnionTags> | undefined;

  return (outcome: string, target: string, op: 'is' | 'isAssignable', spend: Spend): Result => {
    const variants = index.variants(outcome);
    if (!spend(variants.length)) return typeLimit;
    if (!memo.has(outcome)) {
      if (memo.size >= 1024) memo.delete(memo.keys().next().value!);
      memo.set(outcome, new Map());
    }
    const cache = memo.get(outcome)!, key = op + ':' + target;
    if (cache.has(key)) return cache.get(key);
    const { shapes, canCarryTag, descendants } = representation ??= outcomeShapes(index);
    function test(name: string): Result {
      if (runtimeKinds.has(target)) {
        const possible = shapes(name);
        if (possible.has(undefined)) return;
        if (!possible.has(target as ResultValueKind)) return false;
        return possible.size === 1 ? true : undefined;
      }
      if (name === 'unknown' || name === 'TypeSpec.unknown' || !index.known(name) || !index.known(target)) return;
      const same = target === name, ancestral = op === 'isAssignable' && inherits(index.assignable, name, target);
      if (shapes(name).has('object') && (same || ancestral || index.types.get(target)?.kind === 'Union')) {
        const { candidates, tags, limited } = nestedTags ??= nestedUnionTags(index);
        const possible = tags.get(name);
        if (same || ancestral) {
          if (possible?.size) return;
          if (limited) return typeLimit;
        } else if (possible?.has(target)) return;
        else if (limited && candidates.has(target)) return typeLimit;
      }
      if (same) return op === 'is' && descendants.has(name) ? undefined : true;
      if (ancestral) return true;
      if (inherits(index.assignable, target, name) && (canCarryTag(target) || op === 'isAssignable' && descendants.has(target))) return;
      return op === 'is' || Object.hasOwn(index.assignable, name) ? false : undefined;
    }
    let answer: Result;
    for (const [i, name] of variants.entries()) {
      const value = test(name);
      if (value === typeLimit) { answer = value; break; }
      if (i && value !== answer) { answer = undefined; break; }
      answer = value;
    }
    if (cache.size < 512) cache.set(key, answer);
    return answer;
  };
}

export function outcomeTypeTests(index: TypeIndex) {
  const test = boundedOutcomeTypeTests(index);
  return (outcome: string, target: string, op: 'is' | 'isAssignable') => {
    const answer = test(outcome, target, op, () => true);
    return answer === typeLimit ? undefined : answer;
  };
}

interface Query {
  protocol: string;
  from: string;
  to: string;
  outcome?: string;
  before: Rule[];
  after: Rule[];
  guard?: Rule;
}

const pathWork = (path: string) => Math.floor(path.length / 64) + 1;

/** Начальные единичные списания проекции и добавления клаузы. */
export function initialOutcomeConditionWork(rule: Rule): number {
  const expr = predicate(rule);
  if (primitive(expr)) return 2;
  if (!record(expr)) return 1;
  const [operator] = Object.keys(expr), operand = expr[operator];
  if (operator === 'literal') return 2;
  if (operator === 'path' && typeof operand === 'string' && pathWork(operand) === 1) {
    return operand === 'result' ? 2 : 3;
  }
  return 1;
}

export function checkOutcomeConditions({ protocol, from, to, outcome, before, after, guard }: Query,
    isBoolean: PathIsBoolean, testResult: ReturnType<typeof boundedOutcomeTypeTests>, spend: Spend): Answer {
  const atomIds = new Map<string, number>();
  const restrictions = new Map<number, AtomRestriction>();
  const meter = budget();
  let count = 0, limited: LimitReason | undefined;
  function tick(amount = 1) {
    if (!limited && !spend(amount)) limited = 'work';
    return !limited;
  }
  const limit = (): Answer => ({ status: 'limit', reason: limited! });
  function charge(value: unknown): boolean {
    if (!tick(typeof value === 'string' ? value.length + 1 : 1)) return false;
    if (!Array.isArray(value)) return true;
    // Вложенность подставленных значений может превышать глубину AST.
    const pending: { items: unknown[]; next: number }[] = [{ items: value, next: 0 }];
    while (pending.length) {
      const frame = pending.at(-1)!;
      if (frame.next === frame.items.length) {
        pending.pop();
        continue;
      }
      const item: unknown = frame.items[frame.next++];
      if (!tick(typeof item === 'string' ? item.length + 1 : 1)) return false;
      if (Array.isArray(item)) pending.push({ items: item, next: 0 });
    }
    return true;
  }
  const atom = (key?: string) => {
    if (key === undefined) return ++count;
    const known = atomIds.get(key);
    if (known !== undefined) return known;
    atomIds.set(key, ++count);
    return count;
  };
  const formula = (term: Term): Formula => {
    if (term.kind === 'boolean') return term.formula;
    if (term.kind === 'constant' && typeof term.value === 'boolean') return term.value;
    return atom(term.kind === 'path' ? term.name : undefined);
  };
  const short = (state: string) => state.slice(protocol.length + 1);

  function project(rule: Rule, post: boolean): Formula {
    const vars = new Map<string, Term>();
    function path(name: string): Term {
      if (!tick(pathWork(name))) return unavailable;
      const bound = vars.get(name);
      if (bound) return bound;
      const split = name.indexOf('.'), head = name.slice(0, split), tail = name.slice(split + 1);
      const alias = split >= 0 && vars.get(head);
      if (alias) {
        if (alias.kind !== 'path') return unavailable;
        name = alias.name + name.slice(split);
        if (!tick(pathWork(name))) return unavailable;
      }
      if (head === 'state') name = (post ? 'new.' : 'old.') + tail;
      if (name === 'old.' + protocol) return constant(short(from));
      if (post && name === 'new.' + protocol) return constant(short(to));
      if (outcome !== undefined && name === 'result') {
        if (!tick(Math.floor(outcome.length / 64) + 1)) return unavailable;
        if (literal.test(outcome)) return constant(JSON.parse(outcome) as Primitive);
      }
      return { kind: 'path', name };
    }
    function boolean(term: Term) {
      return term.kind === 'boolean' || term.kind === 'constant' && typeof term.value === 'boolean' ||
        term.kind === 'path' && isBoolean(rule, term.name);
    }
    function keyed(term: Term) {
      if (term.kind === 'constant' && charge(term.value)) return meter.key(['literal', term.value]);
      if (term.kind === 'path' && /^(arg\.|old\.|new\.|result(?:\.|$))/.test(term.name)) {
        return meter.key(['path', term.name]);
      }
      return unknown;
    }
    function term(expr: unknown, depth = 0): Term {
      if (depth > proofCaps.depth) limited ??= 'depth';
      if (!tick()) return unavailable;
      if (primitive(expr)) return constant(expr);
      if (Array.isArray(expr)) {
        if (!tick(expr.length)) return unavailable;
        const values = expr.map(child => term(child, depth + 1));
        return values.every(child => child.kind === 'constant') ? constant(values.map(child => child.value)) : unavailable;
      }
      if (!record(expr)) return unavailable;
      const [op] = Object.keys(expr), value = expr[op];
      const item = (x: unknown) => term(x, depth + 1);
      if (op === 'literal') return primitive(value) ? constant(value) : unavailable;
      if (op === 'path' && typeof value === 'string') return path(value);
      if ((op === 'old' || op === 'new') && typeof value === 'string') return path(`${op}.${value}`);
      if (stateOps.has(op) && typeof value === 'string' && value.slice(0, value.lastIndexOf('.')) === protocol) {
        if (op === 'inStateAtEntry') return constant(value === from);
        if (op === 'inState') return constant(value === (post ? to : from));
        if (op === 'entered' && from === value || op === 'exited' && from !== value) return constant(false);
        if (post) return constant(op === 'entered' ? to === value : to !== value);
      }
      if (op === 'not') return logic(negate(formula(item(value))));
      if (op === 'isNull' || op === 'exists' || op === 'absent') {
        const input = item(value);
        if (input.kind === 'constant') return constant(op === 'exists' || op === 'isNull' && input.value === null);
        const key = keyed(input);
        if (key === unknown || op === 'isNull') return logic(atom());
        const available = atom(JSON.stringify(['exists', key]));
        return logic(op === 'exists' ? available : negate(available));
      }
      if (!Array.isArray(value) || !tick(value.length)) return unavailable;
      if (op === 'let') {
        const [name, binding, body] = value, projected = item(binding), previous = vars.get(name);
        vars.set(name, projected);
        const expression = item(body);
        if (previous) vars.set(name, previous);
        else vars.delete(name);
        return expression;
      }
      if (op === 'and' || op === 'or') {
        const terms: Formula[] = [];
        for (const child of value) {
          const next = formula(item(child));
          if (next === (op === 'or')) return logic(next);
          terms.push(next);
        }
        return logic(combine(op, terms));
      }
      if (op === 'if') {
        const condition = formula(item(value[0]));
        if (typeof condition === 'boolean') return item(value[condition ? 1 : 2]);
        const yes = item(value[1]), no = item(value[2]);
        return boolean(yes) && boolean(no) ? logic(conditional(condition, formula(yes), formula(no))) : unavailable;
      }
      if (op === 'implies' || op === 'xor') {
        const a = formula(item(value[0]));
        if (op === 'implies' && a === false) return constant(true);
        const b = formula(item(value[1]));
        return logic(op === 'implies' ? combine('or', [negate(a), b]) : conditional(a, negate(b), b));
      }
      if (op === 'is' || op === 'isAssignable') {
        const a = item(value[0]), b = item(value[1]);
        // Литеральный результат также сохраняет связь с номинальной меткой.
        const input = value[0];
        const resultPath = a.kind === 'path' && a.name === 'result' || record(input) && input.path === 'result';
        const answer = outcome !== undefined && resultPath && b.kind === 'constant' && typeof b.value === 'string'
          ? testResult(outcome, b.value, op, tick) : undefined;
        if (answer === typeLimit) { limited ??= 'type-index'; return unavailable; }
        return logic(answer ?? atom(resultPath && b.kind === 'constant' && typeof b.value === 'string'
          ? JSON.stringify([op, 'result', b.value]) : undefined));
      }
      if (!comparison.has(op) && !calculation.has(op)) return unavailable;
      const args = value.map(item);
      if (args.every(a => a.kind === 'constant')) {
        // Подставленные значения уже проверены. Повторная проверка AST
        // добавила бы синтетические узлы к лимиту исходного условия.
        const literals = args.map(({ value }) => value);
        if (!literals.every(charge)) return unavailable;
        if (comparison.has(op)) {
          const computed = evaluateCheckedCondition({ [op]: literals.map(v => ({ literal: v })) });
          return typeof computed === 'boolean' ? constant(computed) : logic(atom());
        }
        const computed = literals.length === 2 && literals.every(isNumeric)
          ? operation(op)?.run?.(literals, { ...meter, spend: tick }) : unknown;
        return primitive(computed) ? constant(computed) : unavailable;
      }
      if (!comparison.has(op)) return unavailable;
      const [a, b] = args;
      if ((op === 'eq' || op === 'ne') && boolean(a) && boolean(b)) {
        const f = formula(a), g = formula(b);
        return logic(op === 'eq' ? conditional(f, g, negate(g)) : conditional(f, negate(g), g));
      }
      const l = keyed(a), r = keyed(b);
      if (l === unknown || r === unknown) return logic(atom());
      const [left, right] = op === 'eq' || op === 'ne' ? [l, r].sort() : op === 'gt' || op === 'le' ? [r, l] : [l, r];
      const f = atom(JSON.stringify([op === 'eq' || op === 'ne' ? 'eq' : 'lt', left, right]));
      const [subject, bound] = a.kind === 'path' ? [a, b] : [b, a];
      if (subject.kind === 'path' && bound.kind === 'constant' && primitive(bound.value)) {
        const { value } = bound, path = subject.name;
        if (op === 'eq' || op === 'ne') restrictions.set(f, { path, yes: { op: 'eq', value }, no: { op: 'ne', value } });
        else if (typeof value === 'number' || typeof value === 'string') {
          const first = left === (subject === a ? l : r);
          restrictions.set(f, { path, yes: { op: first ? 'lt' : 'gt', value }, no: { op: first ? 'ge' : 'le', value } });
        }
      }
      return logic(op === 'ne' || op === 'ge' || op === 'le' ? negate(f) : f);
    }
    return formula(term(predicate(rule)));
  }

  const clauses: Clause[] = [];
  function addClauses(rule: Rule, post: boolean) {
    const pending = [project(rule, post)], visited = new Set<Formula>();
    // Несколько чтений let могут ссылаться на одну формулу. В конъюнкции
    // достаточно проверить её один раз, сохранив происхождение в правиле.
    while (pending.length) {
      if (!tick()) return false;
      const formula = pending.pop()!;
      if (visited.has(formula)) continue;
      visited.add(formula);
      if (typeof formula === 'object' && formula.op === 'and') {
        if (!tick(formula.terms.length)) return false;
        for (let i = formula.terms.length - 1; i >= 0; i--) pending.push(formula.terms[i]);
      } else if (formula !== true) clauses.push({ rule, formula });
    }
    return true;
  }
  for (const r of before) if (!addClauses(r, false)) return limit();
  for (const r of after) if (!addClauses(r, true)) return limit();
  if (guard && predicate(guard) !== undefined && !addClauses(guard, false)) return limit();
  return solveOutcomeClauses(clauses, restrictions, spend);
}
