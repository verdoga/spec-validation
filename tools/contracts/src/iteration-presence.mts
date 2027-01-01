import { predicate } from './coverage.mjs';
import { record, validPath } from './expression-values.mjs';
import type { Operation, Rule } from './model.mjs';
import type { PresencePath } from './expression-model.mjs';

// Только входы и исходный снимок родителя неизменны между условиями
// шагов и вычислением forEach. Не переносим факты из steps, history и item.
function path(value: unknown) {
  if (!record(value) || Object.keys(value).length !== 1) return;
  const name = typeof value.old === 'string' ? 'old.' + value.old : value.path;
  if (validPath(name) && /^(?:arg|old\.data)\./.test(name)) return name;
}

function term(value: unknown) {
  if (!record(value) || Object.keys(value).length !== 1) return;
  const not = Object.hasOwn(value, 'not');
  const atom = not ? value.not : value;
  if (!record(atom) || Object.keys(atom).length !== 1) return;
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
    if (record(part) && Array.isArray(part.and) && Object.keys(part).length === 1) {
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
  const guards = (previous?.owner === rule.owner ? [rule, previous] : [rule]).map(facts);
  const initialPresence: PresencePath[] = [];
  for (const [selector, value] of guards[0]) if (value !== false) initialPresence.push({ selector });
  return {
    initialPresence,
    additionalPresence(test: unknown, yes: boolean): PresencePath[] {
      if (yes || !record(test) || !Array.isArray(test.and)) return [];
      const remaining = new Set<string>();
      const excluded = new Set<string>();
      // Из лжи and следует наличие поля, когда остальные части заведомо
      // истинны, а оставшиеся проверки проверяют отсутствие этого поля.
      const proven = conjunction(test, part => {
        if (part === true) return true;
        const condition = term(part);
        if (!condition) return false;
        if (guards.some(guard => {
          const actual = guard.get(condition.field);
          if (typeof condition.value === 'boolean') return actual !== undefined && (actual !== false) === condition.value;
          return typeof actual === 'string' && (actual === condition.value) !== condition.not;
        })) {
          if (condition.value === false) excluded.add(condition.field);
          return true;
        }
        if (condition.value !== false) return false;
        remaining.add(condition.field);
        return remaining.size === 1;
      });
      if (!proven) return [];
      // Если все части истинны, сохраняем проверку адресов этих полей
      // по исходной схеме даже в исключённой ветви.
      const fields = remaining.size ? remaining : excluded;
      return [...fields].map(selector => ({ selector }));
    },
  };
}
