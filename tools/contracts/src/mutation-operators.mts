import { predicate } from './coverage.mjs';
import { acceptsFlowOutcomes, flowOutcomeIndex, flowSelector } from './flow-outcomes.mjs';
import { validateCondition } from './conditions.mjs';
import { replayChange } from './trace-relations.mjs';
import { collectionSources, repeating, sequencePath, type CallOptions } from './iterations.mjs';
import { inputElements, parameterName, parentFlow, validReturnIndex } from './parent-flow.mjs';
import type { Operation, Parameter, Rule, Spec } from './model.mjs';
import type { Replay } from './scenario-model.mjs';

export const mutationKinds = Object.freeze([
  'transitionTarget', 'invertCondition', 'removeCall', 'replaceSource', 'reverseOrder', 'changeCount',
] as const);

export type MutationKind = typeof mutationKinds[number];
export type MutationMetric = 'conditions' | 'calls' | 'counts' | 'flows' | 'transitions';
export type Skip = 'unmodeled-effect' | 'condition-limit' | 'no-alternative' | 'count-limit' | 'order-conflict';
interface Modification {
  before: unknown;
  after: unknown;
  args?: unknown[];
  skip?: Skip;
}
export interface MutationPlan extends Replay, Omit<Modification, 'args'> {
  kind: MutationKind;
  metric: MutationMetric;
  replacement: Rule & { [replayChange]: MutationKind };
}

type Operations = ReadonlyMap<string, Operation>;
type Edge = [from: string, to: string];
interface CallRule extends Rule {
  kind: 'call';
  args: [site: string, operation: string, options?: CallOptions, when?: unknown];
}
// В проверенной модели вид правила задаёт позиции аргументов декоратора.
const isCall = (rule: Rule): rule is CallRule => rule.kind === 'call';

interface Dependencies {
  calls: CallRule[];
  sites: ReadonlyMap<string, CallRule>;
  byOperation: ReadonlyMap<string, string[]>;
  allows(excluded: Rule, edges: Edge[]): boolean;
  parameters?: { names: Map<string, Parameter>; byType: Map<string, Parameter[]> };
}

const guardPositions = new Map([
  ['transition', 3], ['call', 2], ['flow', 4], ['derive', 5], ['inputFlow', 3], ['returnFlow', 3],
]);

const guards = new Set([
  'requires', 'ensures', 'invariant', 'call', 'transition', 'flow', 'derive', 'inputFlow', 'returnFlow',
  'consumes', 'forbids', 'finally', 'waitsFor',
]);

function inverted(rule: Rule, before: unknown): Modification {
  const { kind } = rule;
  const args = rule.args.slice();
  const after = { not: before };
  if (!guards.has(kind)) return { before, after, skip: 'unmodeled-effect' };
  if (validateCondition(after).length) return { before, after, skip: 'condition-limit' };
  const index = guardPositions.get(kind);
  if (index === undefined) args[['requires', 'ensures', 'invariant'].includes(kind) ? 0 : 1] = after;
  else if (args[index + 1] !== undefined) args[index + 1] = after;
  else args[index] = { ...args[index], when: after };
  return { before, after, args };
}

// Для проверки альтернативы достаточно зависимостей внутри одного владельца.
// Удаление проверяемой дуги не снимает независимые ограничения того же направления.
function dependencies(group: Rule[]): Dependencies {
  const calls = group.filter(isCall);
  const links = new Map<string, { to: string; rule?: Rule }[]>();
  const sites = new Map<string, CallRule>(), byOperation = new Map<string, string[]>();
  for (const call of calls) {
    const [name, op] = call.args;
    links.set(name, []);
    sites.set(name, call);
    if (!byOperation.has(op)) byOperation.set(op, []);
    byOperation.get(op)!.push(name);
  }
  const parallel: Edge[] = [], choices: Rule[] = [];
  function add(from: string, to: string, rule?: Rule) {
    links.get(from)?.push({ to, rule });
  }
  for (const rule of group) {
    if (isCall(rule)) {
      const [name, , options] = rule.args;
      if (options?.after) add(options.after, name, rule);
      if (options?.forEach !== undefined) {
        // Обращение after не меняет источник массива.
        for (const site of collectionSources(options.forEach, key => links.has(key))) add(site, name);
      }
      if (options?.sequence !== undefined) {
        const source = sequencePath(options.sequence, key => links.has(key));
        if (source?.name) add(source.name, name);
      }
      continue;
    }
    const [a, b, c] = rule.args;
    if (rule.kind === 'parallel') parallel.push([a, b]);
    if (rule.kind !== 'flow' && rule.kind !== 'derive') continue;
    add(a, c, rule);
    if (rule.kind !== 'derive') continue;
    const possible = byOperation.get(rule.args[4]) ?? [];
    // Два места могут быть концами потока. Не копируем весь список
    // вызовов преобразователя для каждого правила с несколькими вариантами.
    const via = possible.length > 3 ? possible : possible.filter(name => name !== a && name !== c);
    if (via.length > 1) choices.push(rule);
    else if (via.length === 1) {
      add(a, via[0], rule);
      add(via[0], c, rule);
    }
  }

  // Для всех кандидатов одного @derive достаточно двух обходов, даже
  // если для преобразователя объявлены тысячи мест вызова.
  const incoming: typeof links = new Map();
  if (choices.length) for (const [from, outgoing] of links) for (const { to, rule } of outgoing) {
    if (!incoming.has(to)) incoming.set(to, []);
    incoming.get(to)!.push({ to: from, rule });
  }
  function allows(excluded: Rule, edges: Edge[]) {
    const reachable = (start: string, reverse: boolean, end?: string) => {
      const graph = reverse ? incoming : links;
      const seen = new Set([start]);
      for (const current of seen) {
        if (current === end) break;
        for (const { to, rule } of graph.get(current) ?? []) if (rule !== excluded) seen.add(to);
        for (const [from, to] of edges) if ((reverse ? to : from) === current) seen.add(reverse ? from : to);
      }
      return seen;
    };
    const reaches = (start: string, end: string) => reachable(start, false, end).has(end);
    if (edges.some(([a, b]) => reaches(b, a)) ||
        parallel.some(([a, b]) => reaches(a, b) || reaches(b, a))) return false;
    // Как и в analyzeSpec, достаточно одного места между концами @derive.
    // Для заменяемого потока вызывающий код уже выбрал конкретное место.
    for (const rule of choices) {
      if (rule === excluded) continue;
      const [from, , to, , via] = rule.args;
      const before = reachable(from, true), after = reachable(to, false);
      if (!byOperation.get(via)!.some(site => !before.has(site) && !after.has(site))) return false;
    }
    return true;
  }
  return { calls, allows, sites, byOperation };
}

type FlowOutcomeIndex = ReturnType<typeof flowOutcomeIndex>;

function substitute(rule: Rule, { calls, allows, sites, byOperation }: Dependencies, ops: Operations,
    selectionOf: FlowOutcomeIndex): Modification {
  const [before, , to, , via] = rule.args;
  const consumer = sites.get(to);
  const derived = rule.kind === 'derive';
  const mappers = byOperation.get(via) ?? [];
  // Выбор только по спецификации. Два набора примеров проверяют один и тот же вариант.
  for (const { args: [site, operation] } of calls) {
    if (site === before || site === to) continue;
    const producer = ops.get(operation);
    const selection = producer && selectionOf(rule, producer);
    if (!selection || !acceptsFlowOutcomes(flowSelector(site, consumer), selection.outcomes)) continue;
    if (derived) {
      if (!mappers.some(mapper => mapper !== site && mapper !== to &&
          allows(rule, [[site, mapper], [mapper, to]]))) continue;
    } else if (!allows(rule, [[site, to]])) continue;
    return { before, after: site, args: [site, ...rule.args.slice(1)] };
  }
  return { before, after: null, skip: 'no-alternative' };
}

function substituteParent(rule: Rule, order: Dependencies, ops: Operations): Modification {
  const [before, outcome, , options] = rule.args;
  const change = (after: string) => ({ before, after, args: [after, ...rule.args.slice(1)] });
  if (rule.kind === 'inputFlow') {
    if (!order.parameters) {
      const names = new Map<string, Parameter>(), byType = new Map<string, Parameter[]>();
      for (const p of ops.get(rule.owner)?.parameters ?? []) {
        names.set(p.name, p);
        if (!byType.has(p.type)) byType.set(p.type, []);
        byType.get(p.type)!.push(p);
      }
      order.parameters = { names, byType };
    }
    const source = order.parameters.names.get(parameterName(before));
    const call = order.sites.get(outcome);
    const candidate = source && order.parameters.byType.get(source.type)?.find(p => p !== source);
    if (candidate && call) {
      const result = change(rule.owner + '::parameters.' + candidate.name);
      if (inputElements(rule, call)) result.args[3] = { ...options, each: true };
      return result;
    }
  } else {
    for (const { args: [site, operation, repeat] } of order.calls) {
      if (site === before || !ops.get(operation)?.returns.includes(outcome)) continue;
      if (!validReturnIndex(options?.index, repeat)) continue;
      return change(site);
    }
  }
  return { before, after: null, skip: 'no-alternative' };
}

// Для одного протокола проверяем принадлежность состояний по общему индексу.
export function transitionAlternatives(ir: Spec) {
  const types = new Map(ir.types?.map(t => [t.id, t])), sets = new Map<string, Set<string>>();
  return (args: Rule['args']) => {
    const from: string = args[0], to: string = args[1];
    const name = from.slice(0, from.lastIndexOf('.'));
    if (!sets.has(name)) sets.set(name, new Set(types.get(name)?.members));
    const members = sets.get(name)!;
    let alternate: string | undefined = from;
    if (from === to) {
      alternate = undefined;
      for (const id of members) if (id !== to) { alternate = id; break; }
    }
    return { alternate, valid: alternate !== undefined && members.has(alternate) && members.has(to) };
  };
}

type Alternatives = ReturnType<typeof transitionAlternatives>;

function target(rule: Rule, alternatives: Alternatives): Modification {
  const [from, before] = rule.args;
  const { alternate: after, valid } = alternatives(rule.args);
  if (!valid) {
    return { before, after: null, skip: 'no-alternative' };
  }
  return { before, after, args: [from, after, ...rule.args.slice(2)] };
}

function change(kind: MutationKind, rule: Rule, ops: Operations, alternatives: Alternatives,
    order: () => Dependencies, flowSelection: FlowOutcomeIndex): (Modification & { metric: MutationMetric }) | undefined {
  switch (kind) {
    case 'transitionTarget':
      if (rule.kind === 'transition') return { metric: 'transitions', ...target(rule, alternatives) };
      break;
    case 'invertCondition': {
      const expr = predicate(rule);
      if (expr !== undefined) return { metric: 'conditions', ...inverted(rule, expr) };
      break;
    }
    case 'replaceSource':
      if (parentFlow(rule.kind)) return { metric: 'flows', ...substituteParent(rule, order(), ops) };
      if (rule.kind === 'flow' || rule.kind === 'derive') {
        return { metric: 'flows', ...substitute(rule, order(), ops, flowSelection) };
      }
      break;
    default: {
      if (!isCall(rule)) break;
      const [site, , options = {}] = rule.args;
      const { sequence, key, forEach, stopOn } = options;
      const before = sequence !== undefined ? { sequence, key }
        : forEach ? { length: forEach, ...(stopOn !== undefined && { stopOn }) } : options.count ?? 1;
      if (kind === 'removeCall') return { metric: 'calls', before, after: 0 };
      if (kind === 'changeCount') {
        if (before === Number.MAX_SAFE_INTEGER) {
          return { metric: 'counts', before, after: null, skip: 'count-limit' };
        }
        const after = typeof before === 'number' ? before + 1 : { ...before, plus: 1 };
        return { metric: 'counts', before, after };
      }
      if (kind === 'reverseOrder' && options.after) {
        const after: Edge = [site, options.after];
        const skip = order().allows(rule, [after]) ? undefined : 'order-conflict';
        return { metric: 'calls', before: [options.after, site], after, skip };
      }
    }
  }
}

export function* plans(ir: Spec, kinds: readonly MutationKind[]): Generator<MutationPlan> {
  const ops = new Map(ir.operations?.map(op => [op.id, op]));
  const alternatives = transitionAlternatives(ir);
  const flowSelection = flowOutcomeIndex(ir);
  const groups = Map.groupBy(ir.rules, rule => rule.owner);
  const orders = new Map<string, Dependencies>();
  // Группы нужны только для индекса зависимостей. Порядок выдачи остаётся исходным.
  for (const rule of ir.rules) {
    const order = () => {
      let index = orders.get(rule.owner);
      if (!index) orders.set(rule.owner, index = dependencies(groups.get(rule.owner)!));
      return index;
    };
    for (const kind of mutationKinds) {
      if (!kinds.includes(kind)) continue;
      const modification = change(kind, rule, ops, alternatives, order, flowSelection);
      if (!modification) continue;
      const { metric, before, after, args, skip } = modification;
      const replacement = { ...rule, args: args ?? rule.args, [replayChange]: kind };
      yield { kind, rule, metric, before, after, replacement, skip };
    }
  }
}
