import { isDeepStrictEqual as equal } from 'node:util';
import { currentLimits } from './compute-limits.mjs';
import { conditionDag } from './condition-dag.mjs';
import type { AssertionInspection, AssertionTruth } from './expression-check-dag.mjs';
import { operation } from './expression-operators.mjs';
import { budget, own, unknown } from './expression-values.mjs';

interface Scope {
  vars: ReadonlyMap<string, number>;
  functions: ReadonlyMap<string, number>;
}
type Definition = { name: string; params: string[]; body: unknown };

// Верхняя оценка возможных определённых ответов. У неизвестности нет
// определённого ответа, у непрозрачного выражения допускаем оба ответа.
const yes = 1, no = 2, both = yes | no;
const possibilities = (t: boolean | number, f: boolean | number) => (t ? yes : 0) | (f ? no : 0);
const reflexive = new Set(['eq', 'le', 'ge', 'implies']);
const comparisons = new Set(['eq', 'ne', 'le', 'ge', 'lt', 'gt', 'implies', 'xor']);
const strict = new Set(['add', 'sub', 'mul', 'div', 'mod', 'round', 'trunc', 'fixed', 'isNull', 'exists', 'absent']);
const zero = (x: unknown) => x === 0 || own(x, 'literal') && x.literal === 0;

/** Вызывается для условия, уже проверенного validateCondition. */
export function possibleAnswers(expr: unknown, fixedTruths: WeakMap<object, boolean | null>, assertion?: AssertionInspection) {
  const meter = budget();
  const ordered = meter.orderedExpressionKeys(true);
  const cache = new WeakMap<object, WeakMap<Scope, Map<AssertionTruth | undefined, number>>>();
  let left = currentLimits()['condition-work'], markedVisits = 0;

  // Соседние P и not(P) исключают один из ответов даже в длинном списке.
  function opposites(args: readonly unknown[], marked: boolean) {
    const positive = new Set<string>(), negative = new Set<string>();
    const signature = marked ? ordered : meter.key;
    for (const arg of args) {
      const inverse = own(arg, 'not');
      const key = signature(inverse ? arg.not : arg);
      if (key === unknown) continue;
      if ((inverse ? positive : negative).has(key)) return true;
      (inverse ? negative : positive).add(key);
    }
    return false;
  }

  function answers(x: unknown, scope: Scope, truth?: AssertionTruth): number {
    if (typeof x === 'boolean') return x ? yes : no;
    if (x === null || typeof x !== 'object') return both;
    const marked = conditionDag(x);
    const fixed = marked && assertion?.checked ? truth?.fixed : fixedTruths.get(x);
    if (marked) markedVisits++;
    if (typeof fixed === 'boolean') return fixed ? yes : no;
    if (!marked) return classify(x, scope, truth);
    if (--left < 0) return both;
    let scopes = cache.get(x);
    if (!scopes) cache.set(x, scopes = new WeakMap());
    let facts = scopes.get(scope);
    if (!facts) scopes.set(scope, facts = new Map());
    const previous = facts.get(truth);
    if (previous !== undefined) return previous;
    const result = classify(x, scope, truth);
    facts.set(truth, result);
    return result;
  }

  function sameOperands(operator: object, left: unknown, right: unknown) {
    if (!conditionDag(operator) && !conditionDag(left) && !conditionDag(right)) return equal(left, right);
    if (Object.is(left, right)) return true;
    const key = ordered(left);
    return key !== unknown && key === ordered(right);
  }

  function classify(x: object, scope: Scope, truth?: AssertionTruth): number {
    const { vars, functions } = scope;
    const facts = (index: number) => truth?.children?.get(index);
    const run = (child: unknown, index: number) => answers(child, scope, facts(index));
    if (Array.isArray(x)) return x.every(run) ? both : 0;
    const [op] = Object.keys(x), a = (x as Record<string, unknown>)[op];
    if (op === 'path' && typeof a === 'string') return vars.get(a) ?? both;
    if (op === 'literal') return typeof a === 'boolean' ? run(a, 0) : both;
    if (op === 'not') {
      const outcome = run(a, 0);
      return possibilities(outcome & no, outcome & yes);
    }
    if (!Array.isArray(a)) return strict.has(op) && !run(a, 0) ? 0 : both;
    const args: unknown[] = a;
    if (op === 'and' || op === 'or') {
      const before = markedVisits;
      const children = args.map(run);
      const all = op === 'and', excluded = opposites(args, before !== markedVisits || !!conditionDag(args));
      const t = all ? !excluded && children.every(v => v & yes) : children.some(v => v & yes);
      const f = all ? children.some(v => v & no) : !excluded && children.every(v => v & no);
      return possibilities(t, f);
    }
    if (op === 'if') {
      const cond = run(args[0], 0);
      return (cond & yes ? run(args[1], 1) : 0) | (cond & no ? run(args[2], 2) : 0);
    }
    if (op === 'let' && typeof args[0] === 'string') {
      const bound = run(args[1], 1);
      return bound ? answers(args[2], { vars: new Map(vars).set(args[0], bound), functions }, facts(2)) : 0;
    }
    if (op === 'define') {
      const { name, params, body } = args[0] as Definition, nested = new Map(vars);
      for (const p of params) nested.set(p, both);
      // Не разворачиваем рекурсивных вызовов.
      const local = new Map(functions).set(name, both);
      local.set(name, answers(body, { vars: nested, functions: local }, facts(0)));
      return answers(args[1], { vars, functions: local }, facts(1));
    }
    if (op === 'call' && typeof args[0] === 'string') {
      return args.slice(1).every((arg, i) => run(arg, i + 1)) ? functions.get(args[0]) ?? both : 0;
    }
    if (comparisons.has(op)) {
      if (sameOperands(x, args[0], args[1])) return reflexive.has(op) ? yes : no;
      const left = run(args[0], 0), right = run(args[1], 1);
      if (op === 'implies') return possibilities((left & no) || (right & yes), (left & yes) && (right & no));
      if (!left || !right) return 0;
      if (['xor', 'eq', 'ne'].includes(op) && left !== both && right !== both) {
        return (left === right) === (op === 'eq') ? yes : no;
      }
    }
    if ((op === 'div' || op === 'mod') && zero(args[1])) return 0;
    if (strict.has(op)) {
      const defined = operation(op)?.args.length === 1 ? run(a, 0) : args.every(run);
      if (!defined) return 0;
    }
    return both;
  }
  const mask = answers(expr, { vars: new Map(), functions: new Map() }, assertion?.root);
  return { canPass: !!(mask & yes), canFail: !!(mask & no) };
}
