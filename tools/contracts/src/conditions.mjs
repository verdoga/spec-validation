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
  const clauses = [], positive = new Set(), negative = new Set(), limits = new Map();
  function flatten(part) {
    if (part?.and) part.and.forEach(flatten);
    else clauses.push(part);
  }
  flatten(expr);
  const meter = budget();
  for (const part of clauses) {
    const inverse = own(part, 'not');
    const key = meter.key(inverse ? part.not : part);
    if (key === unknown) continue;
    (inverse ? negative : positive).add(key);
    if (positive.has(key) && negative.has(key)) return impossible('Встретились условие и его отрицание');
    if (!record(part)) continue;
    let [op] = Object.keys(part);
    if (!['eq', 'ne', 'gt', 'ge', 'lt', 'le'].includes(op)) continue;
    let [a, b] = part[op];
    if (primitive(a) && b?.path) {
      [a, b] = [b, a];
      op = { eq: 'eq', ne: 'ne', gt: 'lt', lt: 'gt', ge: 'le', le: 'ge' }[op];
    }
    if (!a?.path || !primitive(b)) continue;
    if (!limits.has(a.path)) limits.set(a.path, []);
    limits.get(a.path).push({ op, b });
  }
  for (const [path, rules] of limits) {
    const fail = () => impossible('Нет совместного значения для ' + path);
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
