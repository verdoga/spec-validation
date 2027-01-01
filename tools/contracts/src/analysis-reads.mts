import { pathAnalysis } from './analysis-paths.mjs';
import { currentLimits } from './compute-limits.mjs';
import { conditionDag } from './condition-dag.mjs';
import { inspect } from './expression-check.mjs';
import { useInspectionSchema } from './expression-check-dag.mjs';
import { historyOps, stateOps, stateReadPath } from './expression-operators.mjs';
import { primitive, roots, validPath } from './expression-values.mjs';
import { typeIndex } from './trace-types.mjs';
import type { Operation, Rule, Spec } from './model.mjs';

export const protocolOfState = (name: string) => name.slice(0, name.lastIndexOf('.'));

export interface Reads {
  paths: Map<string, Set<string>>;
  events: Set<string>;
}

export function readAnalysis(ir: Spec, operations: ReadonlyMap<string, Operation>, protocols: ReadonlyMap<string, unknown>,
    call: (owner: string, site: string) => Rule | undefined) {
  const index = typeIndex(ir), snapshots = new Map<string, Rule>();
  for (const rule of ir.rules) if (rule.kind === 'snapshot' && !rule.subject) snapshots.set(rule.owner, rule);
  const { checkPath } = pathAnalysis(index, { ops: operations, protocols, snapshots, call, report() {} });
  const states = new Map<string, Set<string>>();
  return function reads(expression: unknown, rule: Rule): Reads {
    const paths = new Map<string, Set<string>>(), events = new Set<string>();
    if (!expression || typeof expression !== 'object') return { paths, events };
    function addPath(path: string, owner: string) {
      let owners = paths.get(path);
      if (!owners) paths.set(path, owners = new Set());
      owners.add(owner);
    }
    // Схема полного контракта нужна, чтобы восстановить адрес после let,
    // вызова функции, чтения поля и фильтрации по имени события.
    inspect(expression, useInspectionSchema({
      valueOnly: !!rule.subject,
      variantPath: true,
      resolvePath(path, mode, selector = path, outcome, guards, owner = rule.owner) {
        addPath(selector, owner);
        return checkPath(rule, path, mode, selector, outcome, guards, owner);
      },
      validState(name, event, _temporal, op) {
        const protocol = protocolOfState(name);
        addPath(stateReadPath(op, name), op === 'inStateAtEntry' ? event ?? rule.owner : rule.owner);
        if (!protocols.has(protocol)) return false;
        let members = states.get(protocol);
        if (!members) states.set(protocol, members = new Set(index.types.get(protocol)?.members ?? []));
        return members.has(name);
      },
      validEvent(name) {
        if (!operations.has(name)) return false;
        events.add(name);
        return true;
      },
      validType: name => ['number', 'array', 'object'].includes(name) || index.known(name),
    }, () => 0)); // Повторный запрос той же схемы добавляет те же пути и события во множества.
    return { paths, events };
  };
}

// Служебные массивы и описания define входят в обход, но не в число
// узлов DSL. Для помеченного графа повторные рёбра расходуют шаги.
function dependencyBudget(factor: number) {
  const limits = currentLimits();
  let ordinary = factor * Math.min(limits['condition-nodes'], limits['condition-work']);
  let nodes = factor * limits['condition-nodes'], work = factor * limits['condition-work'];
  return {
    available: (marked: boolean) => (marked ? work : ordinary) > 0,
    visit(marked: boolean, fresh: boolean) {
      if (!marked) return --ordinary >= 0;
      return --work >= 0 && (!fresh || --nodes >= 0);
    },
  };
}

// Предварительный отбор соседних правил ищет корни будущих проекций.
export function syntacticPaths(expression: unknown) {
  const paths = new Set<string>(), seen = new WeakSet<object>();
  const meter = dependencyBudget(4), maxDepth = 3 * currentLimits()['condition-depth'] + 3;
  function visit(node: unknown, depth: number, inDag = false) {
    const object = node && typeof node === 'object' ? node : undefined;
    const marked = inDag || !!conditionDag(object), seenBefore = !!object && seen.has(object);
    if (!meter.visit(marked, !seenBefore) || depth > maxDepth || !object || seenBefore) return;
    seen.add(object);
    if (Array.isArray(object)) {
      for (let i = 0; i < object.length && meter.available(marked); i++) visit(ownValue(object, i), depth + 1, marked);
      return;
    }
    if (Object.hasOwn(object, 'literal')) return;
    for (const op in object) {
      if (!meter.available(marked)) break;
      if (op === 'params') continue; // Имена параметров define не являются выражениями.
      const value = ownValue(object, op);
      if (validPath(value)) {
        if (op === 'path' && roots.has(value.split('.', 1)[0])) paths.add(value);
        if (stateOps.has(op) && value.includes('.')) paths.add(stateReadPath(op, value));
        if (historyOps.has(op)) {
          if (op !== 'new') paths.add('old.' + value);
          if (op !== 'old') paths.add('new.' + value);
        }
      }
      visit(value, depth + 1, marked);
    }
  }
  visit(expression, 0);
  return paths;
}

export function* pathAncestors(path: string) {
  if (!roots.has(path.split('.', 1)[0])) return;
  for (let end = path.length; end > 0; end = path.lastIndexOf('.', end - 1)) yield path.slice(0, end);
}

const ownValue = (node: object, key: PropertyKey): unknown => Object.getOwnPropertyDescriptor(node, key)?.value;
export const falseCondition = (node: unknown) => node === false ||
  !!node && typeof node === 'object' && ownValue(node, 'literal') === false && Object.keys(node).length === 1;
const comparisons = ['eq', 'ne', 'lt', 'le', 'gt', 'ge'];
function unwrap(value: unknown) {
  const literal = value && typeof value === 'object' ? ownValue(value, 'literal') : undefined;
  return primitive(literal) ? literal : value;
}

// Совместная проверка сопоставляет конъюнкты, части отрицания конъюнкции
// и левые части ограничений. Этим связям не обязательно соответствуют пути.
export function conditionKeys(expression: unknown, signature: (node: unknown) => number | undefined) {
  const keys = new Set<string>();
  const meter = dependencyBudget(2), maxDepth = currentLimits()['condition-depth'];
  const positive = new WeakSet<object>(), negative = new WeakSet<object>();
  function visit(node: unknown, depth: number, negated = false, inDag = false) {
    const object = node && typeof node === 'object' ? node : undefined;
    const seen = negated ? negative : positive;
    const marked = inDag || !!conditionDag(object), seenBefore = !!object && seen.has(object);
    if (!meter.visit(marked, !seenBefore) || depth > maxDepth || !object || seenBefore) return;
    seen.add(object);
    if (ownValue(object, 'literal') === true) return;
    const conjuncts = ownValue(object, 'and');
    if (Array.isArray(conjuncts)) {
      const markedArgs = marked || !!conditionDag(conjuncts);
      for (let i = 0; i < conjuncts.length && meter.available(markedArgs); i++) {
        visit(ownValue(conjuncts, i), depth + 1, negated, markedArgs);
      }
      return;
    }
    const key = signature(object);
    if (key !== undefined) keys.add('term:' + key);
    if (negated) return;
    const opposite = ownValue(object, 'not');
    if (!marked || opposite !== undefined) visit(opposite, depth + 1, true, marked);
    for (const op of comparisons) {
      const args = ownValue(object, op);
      if (!Array.isArray(args) || args.length !== 2) continue;
      const a = unwrap(ownValue(args, 0)), b = unwrap(ownValue(args, 1));
      const operand = primitive(a) && b && typeof b === 'object' ? b : primitive(b) && a && typeof a === 'object' ? a : undefined;
      if (operand && typeof ownValue(operand, 'path') !== 'string') {
        const key = signature(operand);
        if (key !== undefined) keys.add('operand:' + key);
      }
      break;
    }
  }
  visit(expression, 0);
  return keys;
}
