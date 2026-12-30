/** JSON-AST выражений Spec. Не выполняет код проверяемого проекта. */
import { conditionMeasurement, currentLimits } from './compute-limits.mjs';
import { conditionDag } from './condition-dag.mjs';
import { validateCondition } from './expression-check.mjs';
import { evaluateCheckedCondition } from './expression-run.mjs';
import { budget, issue, own, primitive, record, unknown, type Budget, type Primitive } from './expression-values.mjs';
import type { ExpressionOptions, Inspection } from './expression-model.mjs';

export { validateCondition, conditionPaths, expressionType, validateExpression } from './expression-check.mjs';
export { evaluateCondition, evaluateExpression } from './expression-run.mjs';
export { unknown } from './expression-values.mjs';

const reverse = { eq: 'eq', ne: 'ne', gt: 'lt', lt: 'gt', ge: 'le', le: 'ge' } as const;
type Comparison = keyof typeof reverse;
type Bound = string | number;
export type Restriction =
  | { op: 'eq'; value: Primitive }
  | { op: 'ne'; value: Primitive }
  | { op: 'gt' | 'ge' | 'lt' | 'le'; value: Bound };
type Limits = { label: string; rules: Restriction[] };

const unwrap = (x: unknown) => own(x, 'literal') && primitive(x.literal) ? x.literal : x;

function conjuncts(operands: readonly unknown[], meter: Budget, bounded: boolean): unknown[] | undefined {
  const clauses: unknown[] = [], seen = new WeakSet<object>();
  function flatten(part: unknown): boolean {
    const marked = part && typeof part === 'object' && conditionDag(part) ? part : undefined;
    if ((bounded || marked) && !meter.spend()) return false;
    if (marked) {
      if (seen.has(marked)) return true;
      seen.add(marked);
    }
    if (own(part, 'and') && Array.isArray(part.and)) return part.and.every(flatten);
    if (unwrap(part) !== true) clauses.push(part);
    return true;
  }
  if (operands.every(flatten)) return clauses;
}

const comparison = (name: string): name is Comparison => Object.hasOwn(reverse, name);
const ordered = (x: Primitive): x is Bound => typeof x === 'string' || typeof x === 'number';

export function compatibleComparisons(rules: Restriction[]) {
  let value: Primitive | undefined, lower: Bound | undefined, upper: Bound | undefined;
  let strictMin = false, strictMax = false;
  const excluded = new Set<Primitive>();
  for (const { op, value: b } of rules) {
    if (op === 'eq') {
      if (value !== undefined && value !== b) return false;
      value = b;
    } else if (op === 'ne') excluded.add(b);
    else {
      const bound = lower ?? upper;
      if (bound !== undefined && typeof b !== typeof bound) return false;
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
    if (lower > upper || lower === upper && (strictMin || strictMax || excluded.has(lower))) return false;
  }
  if (value === undefined) return true;
  if (excluded.has(value)) return false;
  if (!ordered(value)) return lower === undefined && upper === undefined;
  if (lower !== undefined && (typeof lower !== typeof value || value < lower || (strictMin && value === lower))) return false;
  if (upper !== undefined && (typeof upper !== typeof value || value > upper || (strictMax && value === upper))) return false;
  return true;
}

/** Проверяем совместность ограничений конъюнкции без предположений о неизвестных значениях. */
export function analyzeCondition(expr: unknown, options?: ExpressionOptions): Inspection['diagnostics'] {
  const diagnostics = validateCondition(expr, options);
  return diagnostics.length ? diagnostics : analyzeCheckedCondition(expr);
}

export function analyzeCheckedCondition(expr: unknown): Inspection['diagnostics'] {
  const reason = evaluateCheckedCondition(expr) === false ? 'Условие заведомо ложно'
    : conjunctionConflict([expr], budget());
  return reason === undefined ? [] : [issue('condition.contradiction', '$', reason)];
}

/** Операнды уже проверены по отдельности, включая их собственную совместность. */
export function conditionGroupIssue(operands: readonly unknown[]): Inspection['diagnostics'][number] | undefined {
  const threshold = currentLimits()['condition-work'], meter = budget(threshold);
  const reason = conjunctionConflict(operands, meter, true);
  const path = 'group';
  const diagnostic: Inspection['diagnostics'][number] | undefined = meter.limited() ? {
    ...issue('condition.limit', path, 'Достигнут предел совместной проверки условий (' + threshold + ' шагов)'),
    conditionLimit: { kind: 'work' as const, threshold, observed: threshold, path },
  } : reason === undefined ? undefined : issue('condition.contradiction', path, reason);
  conditionMeasurement()?.(0, meter.used(), 0, diagnostic ? [diagnostic] : []);
  return diagnostic;
}

function conjunctionConflict(operands: readonly unknown[], meter: Budget, bounded = false): string | undefined {
  const clauses = conjuncts(operands, meter, bounded);
  if (!clauses) return;
  const required = new Set<string>(), limits = new Map<string, Limits>();
  const negative: (string | typeof unknown)[][] = [];
  const signature = meter.orderedExpressionKeys(bounded);
  // Ключ всего сравнения нужен для сопоставления с отрицанием. Для
  // ограничений достаточно ключа левой части и самого правого значения.
  const fullKeys = !bounded || clauses.some(part => own(part, 'not'));
  for (const part of clauses) {
    if (bounded && (meter.limited() || !meter.spend())) return;
    // Для not(and(...)) нужны все части отрицаемой группы. Не раскрываем
    // альтернативы и не строим ключ заново для каждого уровня вложенных and.
    if (own(part, 'not')) {
      const group = conjuncts([part.not], meter, bounded);
      if (!group) return;
      const keys: (string | typeof unknown)[] = [];
      for (const item of group) {
        keys.push(signature(item));
        if (bounded && meter.limited()) return;
      }
      negative.push(keys);
    }
    if (fullKeys) {
      const key = signature(part);
      if (key !== unknown) required.add(key);
      else if (!bounded || meter.limited()) continue;
    }
    if (!record(part)) continue;
    const [name] = Object.keys(part);
    if (!comparison(name)) continue;
    const args = part[name];
    if (!Array.isArray(args)) continue;
    let op: Comparison = name;
    let [a, b] = args.map(unwrap);
    if (primitive(a) && record(b)) {
      [a, b] = [b, a];
      op = reverse[op];
    }
    if (!record(a) || !primitive(b)) continue;
    // Сравниваем целые выражения в одном контексте, не их отдельные пути.
    const path = typeof a.path === 'string' ? a.path : undefined;
    if (bounded) {
      if (typeof b === 'number' && (!Number.isFinite(b) || Number.isInteger(b) && !Number.isSafeInteger(b))) continue;
      const length = (path?.length ?? 0) + (typeof b === 'string' ? b.length : 0);
      if (!meter.spend(1 + Math.floor(length / 64))) return;
    }
    const subject = path === undefined ? signature(a) : 'path:' + path;
    if (subject === unknown) continue;
    let entry = limits.get(subject);
    if (!entry) {
      entry = { label: path ?? 'выражения', rules: [] };
      limits.set(subject, entry);
    }
    if (op === 'eq' || op === 'ne') entry.rules.push({ op, value: b });
    else if (ordered(b)) entry.rules.push({ op, value: b });
  }
  if (negative.some(group => group.every(key => key !== unknown && required.has(key)))) {
    return 'Встретились условие и его отрицание';
  }
  for (const { label, rules } of limits.values()) {
    if (!compatibleComparisons(rules)) return 'Нет совместного значения для ' + label;
  }
}
