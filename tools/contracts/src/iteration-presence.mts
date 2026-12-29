import { predicate } from './coverage.mjs';
import { record } from './expression-values.mjs';
import type { Operation, Rule } from './model.mjs';

// Только входы и исходный снимок родителя неизменны между условиями
// шагов и вычислением forEach. Не переносим факты из steps, history и item.
function path(value: unknown) {
  if (!record(value)) return;
  const name = typeof value.old === 'string' ? 'old.' + value.old : value.path;
  if (typeof name === 'string' && /^(?:arg|old\.data)\./.test(name)) return name;
}

function term(value: unknown) {
  if (!record(value)) return;
  const not = Object.hasOwn(value, 'not');
  const atom = not ? value.not : value;
  if (!record(atom)) return;
  const field = path(atom.exists ?? atom.absent);
  if (field) return { field, value: Object.hasOwn(atom, 'exists') !== not };
  if (Array.isArray(atom.eq) && atom.eq.length === 2) {
    const [a, b] = atom.eq, field = path(a) ?? path(b);
    const text = typeof a === 'string' ? a : b;
    if (field && typeof text === 'string') return { field, value: text, not };
  }
}

// Ограничиваем и обход ещё не проверенного условия предшествующего шага.
function conjunction(value: unknown, visit: (part: unknown) => boolean) {
  const stack = [value];
  let left = 2048;
  while (stack.length) {
    const part = stack.pop();
    if (--left < 0) return false;
    if (record(part) && Array.isArray(part.and)) {
      if (part.and.length > left - stack.length) return false;
      stack.push(...part.and);
    } else if (!visit(part)) return false;
  }
  return true;
}

// Один предшественник может запускать много обходов. Таблица операций
// создаётся заново при каждом анализе, даже при повторном использовании IR.
type Facts = Map<string, string | boolean>;
const known = new WeakMap<ReadonlyMap<string, Operation>, WeakMap<Rule, Facts>>();

export function iterationPresence(ops: ReadonlyMap<string, Operation>, rule: Rule, previous?: Rule) {
  function facts(source: Rule) {
    let cache = known.get(ops);
    if (!cache) known.set(ops, cache = new WeakMap());
    const existing = cache.get(source);
    if (existing) return existing;
    const result: Facts = new Map();
    conjunction(predicate(source), part => {
      const test = term(part);
      if (test && !test.not && (test.value !== true || !result.has(test.field))) result.set(test.field, test.value);
      return true;
    });
    cache.set(source, result);
    return result;
  }
  const guards = previous?.owner === rule.owner ? [rule, previous] : [rule];
  return (test: unknown, yes: boolean, branch: unknown) => {
    const name = path(branch);
    if (!name) return false;
    let checked = false;
    const proven = conjunction(test, part => {
      const condition = term(part);
      if (condition?.field === name && condition.value === yes) {
        checked = true;
        return true;
      }
      // Истина and требует всех частей. Из лжи and отсутствие поля
      // исключается лишь тогда, когда остальные части заведомо истинны.
      if (yes || part === true) return true;
      if (!condition) return false;
      return guards.some(source => {
        const actual = facts(source).get(condition.field);
        if (typeof condition.value === 'boolean') return actual !== undefined && (actual !== false) === condition.value;
        return typeof actual === 'string' && (actual === condition.value) !== condition.not;
      });
    });
    return checked && proven;
  };
}
