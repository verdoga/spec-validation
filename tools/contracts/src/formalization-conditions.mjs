import { isDeepStrictEqual as equal } from 'node:util';
import { budget, unknown } from './expression-values.mjs';

// Верхняя оценка возможных определённых ответов. У неизвестности нет
// определённого ответа, у непрозрачного выражения допускаем оба ответа.
const yes = 1, no = 2, both = yes | no;
const possibilities = (t, f) => (t ? yes : 0) | (f ? no : 0);
const reflexive = new Set(['eq', 'le', 'ge', 'implies']);
const comparisons = new Set(['eq', 'ne', 'le', 'ge', 'lt', 'gt', 'implies', 'xor']);
const strict = new Set(['add', 'sub', 'mul', 'div', 'mod', 'round', 'trunc', 'fixed', 'isNull', 'exists', 'absent']);
const zero = x => x === 0 || x?.literal === 0;

export function possibleAnswers(expr) {
  const meter = budget();

  // Соседние P и not(P) исключают один из ответов даже в длинном списке.
  function opposites(args) {
    const positive = new Set(), negative = new Set();
    for (const arg of args) {
      const inverse = arg && Object.hasOwn(arg, 'not');
      const key = meter.key(inverse ? arg.not : arg);
      if (key === unknown) continue;
      if ((inverse ? positive : negative).has(key)) return true;
      (inverse ? negative : positive).add(key);
    }
    return false;
  }

  function answers(x, vars, functions) {
    if (typeof x === 'boolean') return x ? yes : no;
    if (x === null || typeof x !== 'object') return both;
    const run = child => answers(child, vars, functions);
    if (Array.isArray(x)) return x.every(run) ? both : 0;
    const [op] = Object.keys(x), a = x[op];
    if (op === 'path') return vars.get(a) ?? both;
    if (op === 'literal') return typeof a === 'boolean' ? run(a) : both;
    if (op === 'not') {
      const outcome = run(a);
      return possibilities(outcome & no, outcome & yes);
    }
    if (op === 'and' || op === 'or') {
      const children = a.map(run);
      const all = op === 'and', excluded = opposites(a);
      const t = all ? !excluded && children.every(v => v & yes) : children.some(v => v & yes);
      const f = all ? children.some(v => v & no) : !excluded && children.every(v => v & no);
      return possibilities(t, f);
    }
    if (op === 'if') {
      const cond = run(a[0]);
      return (cond & yes ? run(a[1]) : 0) | (cond & no ? run(a[2]) : 0);
    }
    if (op === 'let') {
      const bound = run(a[1]);
      return bound ? answers(a[2], new Map(vars).set(a[0], bound), functions) : 0;
    }
    if (op === 'define') {
      const { name, params, body } = a[0], nested = new Map(vars);
      for (const p of params) nested.set(p, both);
      // Не разворачиваем рекурсивных вызовов.
      const local = new Map(functions).set(name, both);
      local.set(name, answers(body, nested, local));
      return answers(a[1], vars, local);
    }
    if (op === 'call') return a.slice(1).every(run) ? functions.get(a[0]) ?? both : 0;
    if (comparisons.has(op)) {
      if (equal(a[0], a[1])) return reflexive.has(op) ? yes : no;
      const left = run(a[0]), right = run(a[1]);
      if (op === 'implies') return possibilities((left & no) || (right & yes), (left & yes) && (right & no));
      if (!left || !right) return 0;
      if (['xor', 'eq', 'ne'].includes(op) && left !== both && right !== both) {
        return (left === right) === (op === 'eq') ? yes : no;
      }
    }
    if ((op === 'div' || op === 'mod') && zero(a[1])) return 0;
    if (strict.has(op) && !run(a)) return 0;
    return both;
  }
  const mask = answers(expr, new Map(), new Map());
  return { canPass: !!(mask & yes), canFail: !!(mask & no) };
}
