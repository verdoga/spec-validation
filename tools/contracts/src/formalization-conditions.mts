import { isDeepStrictEqual as equal } from 'node:util';
import { budget, own, unknown } from './expression-values.mjs';

type Scope = ReadonlyMap<string, number>;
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
export function possibleAnswers(expr: unknown, fixedTruths: WeakMap<object, boolean | null>) {
  const meter = budget();

  // Соседние P и not(P) исключают один из ответов даже в длинном списке.
  function opposites(args: readonly unknown[]) {
    const positive = new Set<string>(), negative = new Set<string>();
    for (const arg of args) {
      const inverse = own(arg, 'not');
      const key = meter.key(inverse ? arg.not : arg);
      if (key === unknown) continue;
      if ((inverse ? positive : negative).has(key)) return true;
      (inverse ? negative : positive).add(key);
    }
    return false;
  }

  function answers(x: unknown, vars: Scope, functions: Scope): number {
    if (typeof x === 'boolean') return x ? yes : no;
    if (x === null || typeof x !== 'object') return both;
    const fixed = fixedTruths.get(x);
    if (typeof fixed === 'boolean') return fixed ? yes : no;
    const run = (child: unknown) => answers(child, vars, functions);
    if (Array.isArray(x)) return x.every(run) ? both : 0;
    const [op] = Object.keys(x), a = (x as Record<string, unknown>)[op];
    if (op === 'path' && typeof a === 'string') return vars.get(a) ?? both;
    if (op === 'literal') return typeof a === 'boolean' ? run(a) : both;
    if (op === 'not') {
      const outcome = run(a);
      return possibilities(outcome & no, outcome & yes);
    }
    if (!Array.isArray(a)) return strict.has(op) && !run(a) ? 0 : both;
    const args: unknown[] = a;
    if (op === 'and' || op === 'or') {
      const children = args.map(run);
      const all = op === 'and', excluded = opposites(args);
      const t = all ? !excluded && children.every(v => v & yes) : children.some(v => v & yes);
      const f = all ? children.some(v => v & no) : !excluded && children.every(v => v & no);
      return possibilities(t, f);
    }
    if (op === 'if') {
      const cond = run(args[0]);
      return (cond & yes ? run(args[1]) : 0) | (cond & no ? run(args[2]) : 0);
    }
    if (op === 'let' && typeof args[0] === 'string') {
      const bound = run(args[1]);
      return bound ? answers(args[2], new Map(vars).set(args[0], bound), functions) : 0;
    }
    if (op === 'define') {
      const { name, params, body } = args[0] as Definition, nested = new Map(vars);
      for (const p of params) nested.set(p, both);
      // Не разворачиваем рекурсивных вызовов.
      const local = new Map(functions).set(name, both);
      local.set(name, answers(body, nested, local));
      return answers(args[1], vars, local);
    }
    if (op === 'call' && typeof args[0] === 'string') {
      return args.slice(1).every(run) ? functions.get(args[0]) ?? both : 0;
    }
    if (comparisons.has(op)) {
      if (equal(args[0], args[1])) return reflexive.has(op) ? yes : no;
      const left = run(args[0]), right = run(args[1]);
      if (op === 'implies') return possibilities((left & no) || (right & yes), (left & yes) && (right & no));
      if (!left || !right) return 0;
      if (['xor', 'eq', 'ne'].includes(op) && left !== both && right !== both) {
        return (left === right) === (op === 'eq') ? yes : no;
      }
    }
    if ((op === 'div' || op === 'mod') && zero(args[1])) return 0;
    if (strict.has(op) && !run(args)) return 0;
    return both;
  }
  const mask = answers(expr, new Map(), new Map());
  return { canPass: !!(mask & yes), canFail: !!(mask & no) };
}
