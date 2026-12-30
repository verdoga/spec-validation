import { inherits } from './ancestry.mjs';
import { compatibleComparisons, evaluateExpression, type Restriction } from './conditions.mjs';
import { predicate } from './coverage.mjs';
import { budget, primitive, record, unknown, type Primitive } from './expression-values.mjs';
import type { ResultValueKind, TypeIndex } from './trace-types.mjs';
import type { Rule } from './model.mjs';

type Compound = { op: 'and' | 'or' | 'not'; terms: Formula[] };
type Formula = boolean | number | Compound;
type Term = { kind: 'constant'; value: Primitive | unknown[] } | { kind: 'path'; name: string } |
  { kind: 'boolean'; formula: Formula } | { kind: 'unknown' };
type Clause = { formula: Formula; rule: Rule };
type Answer = { status: 'possible' | 'limit' } | { status: 'impossible'; rules: Set<Rule> };
type PathIsBoolean = (rule: Rule, path: string) => boolean;

const unavailable: Term = { kind: 'unknown' };
const comparison = new Set(['eq', 'ne', 'lt', 'le', 'gt', 'ge']);
const calculation = new Set(['add', 'sub', 'mul', 'div', 'mod']);
const runtimeKinds = new Set<string>(['number', 'string', 'boolean', 'null', 'array', 'object']);
export const outcomeWork = 50_000;
export const outcomeSpend = () => {
  let left = outcomeWork;
  return (count = 1) => (left -= count) >= 0;
};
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
  const spend = outcomeSpend();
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

export function outcomeTypeTests(index: TypeIndex) {
  const memo = new Map<string, Map<string, boolean | undefined>>();
  let representation: ReturnType<typeof outcomeShapes> | undefined;
  let nestedTags: ReturnType<typeof nestedUnionTags> | undefined;

  return (outcome: string, target: string, op: 'is' | 'isAssignable') => {
    if (!memo.has(outcome)) {
      if (memo.size >= 1024) memo.delete(memo.keys().next().value!);
      memo.set(outcome, new Map());
    }
    const cache = memo.get(outcome)!, key = op + ':' + target;
    if (cache.has(key)) return cache.get(key);
    const variants = index.variants(outcome);
    const { shapes, canCarryTag, descendants } = representation ??= outcomeShapes(index);
    const values = variants.map(name => {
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
          if (possible?.size || limited) return;
        } else if (possible?.has(target) || limited && candidates.has(target)) return;
      }
      if (same) return op === 'is' && descendants.has(name) ? undefined : true;
      if (ancestral) return true;
      if (inherits(index.assignable, target, name) && (canCarryTag(target) || op === 'isAssignable' && descendants.has(target))) return;
      return op === 'is' || Object.hasOwn(index.assignable, name) ? false : undefined;
    });
    const answer = values.every(value => value === values[0]) ? values[0] : undefined;
    if (cache.size < 512) cache.set(key, answer);
    return answer;
  };
}

interface Query {
  protocol: string;
  from: string;
  to: string;
  outcome: string;
  before: Rule[];
  after: Rule[];
  guard?: Rule;
}

export function checkOutcomeConditions({ protocol, from, to, outcome, before, after, guard }: Query,
    isBoolean: PathIsBoolean, testResult: ReturnType<typeof outcomeTypeTests>, spend: (count?: number) => boolean): Answer {
  const atomIds = new Map<string, number>();
  const restrictions = new Map<number, { path: string; yes: Restriction; no: Restriction }>();
  const meter = budget();
  let count = 0, limited = false;
  const tick = (amount = 1) => !(limited ||= !spend(amount));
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
      const bound = vars.get(name);
      if (bound) return bound;
      const split = name.indexOf('.'), head = name.slice(0, split), tail = name.slice(split + 1);
      const alias = split >= 0 && vars.get(head);
      if (alias) return alias.kind === 'path' ? path(alias.name + name.slice(split)) : unavailable;
      if (head === 'state') name = (post ? 'new.' : 'old.') + tail;
      if (tail === protocol && name === 'old.' + protocol) return constant(short(from));
      if (post && tail === protocol && name === 'new.' + protocol) return constant(short(to));
      if (name === 'result' && literal.test(outcome)) return constant(JSON.parse(outcome) as Primitive);
      return { kind: 'path', name };
    }
    function boolean(term: Term) {
      return term.kind === 'boolean' || term.kind === 'constant' && typeof term.value === 'boolean' ||
        term.kind === 'path' && isBoolean(rule, term.name);
    }
    function keyed(term: Term) {
      if (term.kind === 'constant') return meter.key(['literal', term.value]);
      if (term.kind === 'path' && /^(arg\.|old\.|new\.|result(?:\.|$))/.test(term.name)) {
        return meter.key(['path', term.name]);
      }
      return unknown;
    }
    function term(expr: unknown, depth = 0): Term {
      if (!tick() || depth > 96) { limited = true; return unavailable; }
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
      if (['inState', 'entered', 'exited'].includes(op) && typeof value === 'string' &&
          value.slice(0, value.lastIndexOf('.')) === protocol) {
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
        const answer = resultPath && b.kind === 'constant' && typeof b.value === 'string'
          ? testResult(outcome, b.value, op) : undefined;
        return logic(answer ?? atom(resultPath && b.kind === 'constant' && typeof b.value === 'string'
          ? JSON.stringify([op, 'result', b.value]) : undefined));
      }
      if (!comparison.has(op) && !calculation.has(op)) return unavailable;
      const args = value.map(item);
      if (args.every(a => a.kind === 'constant')) {
        // Числа и равенство структур сверяет тот же интерпретатор.
        const literals = args.map(({ value }) => value);
        if (!tick(literals.reduce<number>((cost, v) => cost + (typeof v === 'string' ? v.length + 1 : 1), 0))) return unavailable;
        try {
          const computed = evaluateExpression({ [op]: literals.map(v => ({ literal: v })) });
          if (primitive(computed)) return constant(computed);
        } catch (error) {
          // После выбора ветви результата операнды могут стать несовместимыми.
          if (!(error instanceof TypeError)) throw error;
          return logic(atom());
        }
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
  for (const r of before) if (!addClauses(r, false)) return { status: 'limit' };
  for (const r of after) if (!addClauses(r, true)) return { status: 'limit' };
  if (guard && predicate(guard) !== undefined && !addClauses(guard, false)) return { status: 'limit' };
  // В каждой ветви задачи атомы обозначают неизвестные булевы наблюдения.
  // Успех перебора означает совместимость приближения, а не существование трассы.
  const values = new Map<number, boolean>();
  const forced = new Map<number, Rule>();
  const bounds = new Map<string, { restriction: Restriction; rule: Rule }[]>();
  for (const { rule, formula } of clauses) if (typeof formula === 'number') {
    const id = Math.abs(formula), value = formula > 0;
    if (values.get(id) === value) continue;
    if (values.has(id)) {
      if (limited) return { status: 'limit' };
      return { status: 'impossible', rules: new Set([forced.get(id)!, rule]) };
    }
    values.set(id, value);
    forced.set(id, rule);
    const restriction = restrictions.get(id);
    if (restriction) {
      if (!bounds.has(restriction.path)) bounds.set(restriction.path, []);
      bounds.get(restriction.path)!.push({ restriction: value ? restriction.yes : restriction.no, rule });
    }
  }
  if (limited) return { status: 'limit' };
  for (const same of bounds.values()) {
    if (!compatibleComparisons(same.map(item => item.restriction))) {
      return { status: 'impossible', rules: new Set(same.map(item => item.rule)) };
    }
  }
  let candidate = 0;
  const consulted = new Set<Rule>();
  function evaluate(formula: Formula, memo: WeakMap<Compound, boolean | undefined>): boolean | undefined {
    if (!tick()) return;
    if (typeof formula === 'boolean') return formula;
    if (typeof formula === 'number') {
      const id = Math.abs(formula), value = values.get(id);
      if (value === undefined) { candidate ||= id; return; }
      const rule = forced.get(id);
      if (rule) consulted.add(rule);
      return formula > 0 ? value : !value;
    }
    if (memo.has(formula)) return memo.get(formula);
    let answer: boolean | undefined;
    if (formula.op === 'not') {
      const value = evaluate(formula.terms[0], memo);
      answer = value === undefined ? undefined : !value;
    } else {
      const decisive = formula.op === 'or';
      answer = !decisive;
      for (const term of formula.terms) {
        const value = evaluate(term, memo);
        if (limited) return;
        if (value === decisive) { answer = value; break; }
        if (value === undefined) answer = undefined;
      }
    }
    memo.set(formula, answer);
    return answer;
  }
  function solve(depth = 0): Answer {
    if (limited || depth > 96) return { status: 'limit' };
    let next = 0;
    for (const { rule, formula } of clauses) {
      if (typeof formula === 'number') continue;
      candidate = 0;
      consulted.clear();
      // Присваивания и ссылки на использованные предпосылки относятся к
      // одной проверке. Общие подформулы вычисляем в её пределах один раз.
      const answer = evaluate(formula, new WeakMap());
      if (limited) return { status: 'limit' };
      if (answer === false) return { status: 'impossible', rules: new Set([...consulted, rule]) };
      if (answer === undefined) next ||= candidate;
    }
    if (!next) return { status: 'possible' };
    values.set(next, true);
    const a = solve(depth + 1);
    if (a.status !== 'impossible') { values.delete(next); return a; }
    values.set(next, false);
    const b = solve(depth + 1);
    values.delete(next);
    if (b.status === 'impossible') for (const rule of a.rules) b.rules.add(rule);
    return b;
  }
  return solve();
}
