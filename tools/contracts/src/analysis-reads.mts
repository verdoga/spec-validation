import { pathAnalysis } from './analysis-paths.mjs';
import { currentLimits } from './compute-limits.mjs';
import { inspect } from './expression-check.mjs';
import { historyOps, stateOps } from './expression-operators.mjs';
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
    inspect(expression, {
      valueOnly: !!rule.subject,
      variantPath: true,
      resolvePath(path, mode, selector = path, outcome, guards, owner = rule.owner) {
        addPath(selector, owner);
        return checkPath(rule, path, mode, selector, outcome, guards, owner);
      },
      validState(name) {
        const protocol = protocolOfState(name);
        addPath('state.' + protocol, rule.owner);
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
    });
    return { paths, events };
  };
}

// Предварительный отбор соседних правил ищет корни будущих проекций.
// Предел учитывает служебные массивы операндов и описание define.
export function syntacticPaths(expression: unknown) {
  const paths = new Set<string>(), seen = new WeakSet<object>();
  const limits = currentLimits();
  let left = 4 * Math.min(limits['condition-nodes'], limits['condition-work']);
  const maxDepth = 3 * limits['condition-depth'] + 3;
  function visit(node: unknown, depth: number) {
    if (--left < 0 || depth > maxDepth || !node || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length && left > 0; i++) visit(Object.getOwnPropertyDescriptor(node, i)?.value, depth + 1);
      return;
    }
    if (Object.hasOwn(node, 'literal')) return;
    for (const op in node) {
      if (left <= 0) break;
      if (op === 'params') continue; // Имена параметров define не являются выражениями.
      const value: unknown = Object.getOwnPropertyDescriptor(node, op)?.value;
      if (validPath(value)) {
        if (op === 'path' && roots.has(value.split('.', 1)[0])) paths.add(value);
        if (stateOps.has(op) && value.includes('.')) paths.add('state.' + protocolOfState(value));
        if (historyOps.has(op)) {
          if (op !== 'new') paths.add('old.' + value);
          if (op !== 'old') paths.add('new.' + value);
        }
      }
      visit(value, depth + 1);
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
  const limits = currentLimits();
  let left = 2 * Math.min(limits['condition-nodes'], limits['condition-work']);
  const positive = new WeakSet<object>(), negative = new WeakSet<object>();
  function visit(node: unknown, depth: number, negated = false) {
    if (--left < 0 || depth > limits['condition-depth'] || !node || typeof node !== 'object') return;
    const seen = negated ? negative : positive;
    if (seen.has(node)) return;
    seen.add(node);
    if (ownValue(node, 'literal') === true) return;
    const conjuncts = ownValue(node, 'and');
    if (Array.isArray(conjuncts)) {
      for (let i = 0; i < conjuncts.length && left > 0; i++) visit(ownValue(conjuncts, i), depth + 1, negated);
      return;
    }
    const key = signature(node);
    if (key !== undefined) keys.add('term:' + key);
    if (negated) return;
    visit(ownValue(node, 'not'), depth + 1, true);
    for (const op of comparisons) {
      const args = ownValue(node, op);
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
