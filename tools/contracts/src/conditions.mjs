/** JSON-AST выражений Spec. Не выполняет код проверяемого проекта. */
import { validateCondition } from './expression-check.mjs';
import { evaluateCondition } from './expression-run.mjs';
import { budget, issue, own, primitive, record, unknown } from './expression-values.mjs';

export { validateCondition, conditionPaths, expressionType, validateExpression } from './expression-check.mjs';
export { evaluateCondition, evaluateExpression } from './expression-run.mjs';
export { unknown } from './expression-values.mjs';

/** Проверяем совместность ограничений конъюнкции без предположений о неизвестных значениях. */
export function analyzeCondition(expr, options) {
  const diagnostics = validateCondition(expr, options);
  if (diagnostics.length) return diagnostics;
  const impossible = reason => [issue('condition.contradiction', '$', reason)];
  if (evaluateCondition(expr) === false) return impossible('Условие заведомо ложно');
  const clauses = [], required = new Set(), negative = [], limits = new Map();
  function flatten(part, target) {
    if (own(part, 'and')) for (const child of part.and) flatten(child, target);
    else target.push(part);
  }
  flatten(expr, clauses);
  const meter = budget();
  const signature = part => meter.key(part, { preserveOrder: true });
  const unwrap = x => own(x, 'literal') && primitive(x.literal) ? x.literal : x;
  for (const part of clauses) {
    // Для not(and(...)) нужны все части отрицаемой группы. Не раскрываем
    // альтернативы и не строим ключ заново для каждого уровня вложенных and.
    if (own(part, 'not')) {
      const group = [];
      flatten(part.not, group);
      negative.push(group.map(signature));
    }
    const key = signature(part);
    if (key === unknown) continue;
    required.add(key);
    if (!record(part)) continue;
    let [op] = Object.keys(part);
    if (!['eq', 'ne', 'gt', 'ge', 'lt', 'le'].includes(op)) continue;
    let [a, b] = part[op].map(unwrap);
    if (primitive(a) && record(b)) {
      [a, b] = [b, a];
      op = { eq: 'eq', ne: 'ne', gt: 'lt', lt: 'gt', ge: 'le', le: 'ge' }[op];
    }
    if (!record(a) || !primitive(b)) continue;
    // Сравниваем целые выражения в одном контексте, не их отдельные пути.
    const subject = a.path ?? signature(a);
    if (subject === unknown) continue;
    if (!limits.has(subject)) limits.set(subject, { label: a.path ?? 'выражения', rules: [] });
    limits.get(subject).rules.push({ op, b });
  }
  if (negative.some(group => group.every(key => required.has(key)))) {
    return impossible('Встретились условие и его отрицание');
  }
  for (const { label, rules } of limits.values()) {
    const fail = () => impossible('Нет совместного значения для ' + label);
    let value, lower, upper, strictMin = false, strictMax = false;
    const excluded = new Set();
    for (const { op, b } of rules) {
      if (op === 'eq') {
        if (value !== undefined && value !== b) return fail();
        value = b;
      } else if (op === 'ne') excluded.add(b);
      else {
        const bound = lower ?? upper;
        if (bound !== undefined && typeof b !== typeof bound) return fail();
        if (op === 'ge' || op === 'gt') {
          if (lower === undefined || lower < b) { lower = b; strictMin = false; }
          if (b === lower && op === 'gt') strictMin = true;
        } else {
          if (upper === undefined || upper > b) { upper = b; strictMax = false; }
          if (b === upper && op === 'lt') strictMax = true;
        }
      }
    }
    if (lower !== undefined && upper !== undefined) {
      if (lower > upper || lower === upper && (strictMin || strictMax || excluded.has(lower))) return fail();
    }
    if (value !== undefined) {
      if (excluded.has(value)) return fail();
      if (lower !== undefined && (typeof lower !== typeof value || value < lower || (strictMin && value === lower))) return fail();
      if (upper !== undefined && (typeof upper !== typeof value || value > upper || (strictMax && value === upper))) return fail();
    }
  }
  return [];
}
