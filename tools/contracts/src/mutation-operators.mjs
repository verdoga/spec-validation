import { predicate } from './coverage.mjs';
import { validateCondition } from './conditions.mjs';
import { replayChange } from './trace-relations.mjs';
import { collectionSources, repeating } from './iterations.mjs';
import { inputElements, parameterName, parentFlow } from './parent-flow.mjs';

export const mutationKinds = Object.freeze([
  'transitionTarget', 'invertCondition', 'removeCall', 'replaceSource', 'reverseOrder', 'changeCount',
]);

const guards = new Set([
  'requires', 'ensures', 'invariant', 'call', 'transition', 'flow', 'derive', 'inputFlow', 'returnFlow',
  'consumes', 'forbids', 'finally', 'waitsFor',
]);

function inverted(rule, before) {
  const { kind } = rule;
  const args = rule.args.slice();
  const after = { not: before };
  if (!guards.has(kind)) return { before, after, skip: 'unmodeled-effect' };
  if (validateCondition(after).length) return { before, after, skip: 'condition-limit' };
  const index = { transition: 3, call: 2, flow: 4, derive: 5, inputFlow: 3, returnFlow: 3 }[kind];
  if (index === undefined) args[['requires', 'ensures', 'invariant'].includes(kind) ? 0 : 1] = after;
  else if (args[index + 1] !== undefined) args[index + 1] = after;
  else args[index] = { ...args[index], when: after };
  return { before, after, args };
}

// Для проверки альтернативы достаточно зависимостей внутри одного владельца.
// Удаление проверяемой дуги не снимает независимые ограничения того же направления.
function dependencies(group) {
  const calls = group.filter(r => r.kind === 'call');
  const links = new Map(), sites = new Map(), byOperation = new Map();
  for (const call of calls) {
    const [name, op] = call.args;
    links.set(name, []);
    sites.set(name, call);
    if (!byOperation.has(op)) byOperation.set(op, []);
    byOperation.get(op).push(name);
  }
  const parallel = [];
  function add(from, to, rule) {
    links.get(from)?.push({ to, rule });
  }
  for (const rule of group) {
    const [a, b, c] = rule.args;
    if (rule.kind === 'call' && c?.after) add(c.after, a, rule);
    if (rule.kind === 'call' && c?.forEach !== undefined) {
      // Обращение after не меняет источник массива.
      for (const site of collectionSources(c.forEach, name => links.has(name))) add(site, a);
    }
    if (rule.kind === 'parallel') parallel.push([a, b]);
    if (rule.kind !== 'flow' && rule.kind !== 'derive') continue;
    add(a, c, rule);
    if (rule.kind !== 'derive') continue;
    const possible = byOperation.get(rule.args[4]) ?? [];
    if (possible.length > 3) continue; // Исключаем не более двух мест.
    const via = possible.filter(name => name !== a && name !== c);
    if (via.length === 1) {
      add(a, via[0], rule);
      add(via[0], c, rule);
    }
  }

  function allows(excluded, edges) {
    const reaches = (start, end) => {
      const seen = new Set([start]);
      for (const current of seen) {
        if (current === end) return true;
        for (const { to, rule } of links.get(current) ?? []) if (rule !== excluded) seen.add(to);
        for (const [from, to] of edges) if (from === current) seen.add(to);
      }
      return false;
    };
    return !edges.some(([a, b]) => reaches(b, a)) &&
      !parallel.some(([a, b]) => reaches(a, b) || reaches(b, a));
  }
  return { calls, allows, sites, byOperation };
}

function substitute(rule, { calls, allows, sites, byOperation }, ops) {
  const [before, result, to, , via] = rule.args;
  const consumer = sites.get(to)?.args[2];
  const derived = rule.kind === 'derive';
  const mappers = byOperation.get(via) ?? [];
  // Выбор только по спецификации. Два набора примеров проверяют один и тот же вариант.
  for (const { args: [site, operation] } of calls) {
    if (site === before || site === to || !ops.get(operation)?.returns.includes(result)) continue;
    if (consumer?.after === site && consumer.on !== undefined && consumer.on !== result) continue;
    if (derived) {
      if (!mappers.some(mapper => mapper !== site && mapper !== to &&
          allows(rule, [[site, mapper], [mapper, to]]))) continue;
    } else if (!allows(rule, [[site, to]])) continue;
    return { before, after: site, args: [site, ...rule.args.slice(1)] };
  }
  return { before, after: null, skip: 'no-alternative' };
}

function substituteParent(rule, order, ops) {
  const [before, outcome, , options] = rule.args;
  const change = after => ({ before, after, args: [after, ...rule.args.slice(1)] });
  if (rule.kind === 'inputFlow') {
    if (!order.parameters) {
      order.parameters = new Map();
      order.byType = new Map();
      for (const p of ops.get(rule.owner)?.parameters ?? []) {
        order.parameters.set(p.name, p);
        if (!order.byType.has(p.type)) order.byType.set(p.type, []);
        order.byType.get(p.type).push(p);
      }
    }
    const source = order.parameters.get(parameterName(before));
    const call = order.sites.get(outcome);
    const candidate = order.byType.get(source?.type)?.find(p => p !== source);
    if (candidate && call) {
      const result = change(rule.owner + '::parameters.' + candidate.name);
      if (inputElements(rule, call)) result.args[3] = { ...options, each: true };
      return result;
    }
  } else {
    for (const { args: [site, operation, repeat] } of order.calls) {
      if (site === before || !ops.get(operation)?.returns.includes(outcome)) continue;
      if (options?.index === undefined && repeating(repeat)) continue;
      if (repeat?.forEach === undefined && (options?.index ?? 0) >= (repeat?.count ?? 1)) continue;
      return change(site);
    }
  }
  return { before, after: null, skip: 'no-alternative' };
}

// Для одного протокола проверяем принадлежность состояний по общему индексу.
export function transitionAlternatives(ir) {
  const types = new Map(ir.types?.map(t => [t.id, t])), sets = new Map();
  return ([from, to]) => {
    const name = from.slice(0, from.lastIndexOf('.'));
    if (!sets.has(name)) sets.set(name, new Set(types.get(name)?.members));
    const members = sets.get(name);
    let alternate = from;
    if (from === to) {
      alternate = undefined;
      for (const id of members) if (id !== to) { alternate = id; break; }
    }
    return { alternate, valid: members.has(alternate) && members.has(to) };
  };
}

function target(rule, alternatives) {
  const [from, before] = rule.args;
  const { alternate: after, valid } = alternatives(rule.args);
  if (!valid) {
    return { before, after: null, skip: 'no-alternative' };
  }
  return { before, after, args: [from, after, ...rule.args.slice(2)] };
}

function change(kind, rule, ops, alternatives, order) {
  const { args } = rule;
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
        return { metric: 'flows', ...substitute(rule, order(), ops) };
      }
      break;
    default: {
      if (rule.kind !== 'call') break;
      const [site, , options = {}] = args;
      const before = options.forEach ? { length: options.forEach } : options.count ?? 1;
      if (kind === 'removeCall') return { metric: 'calls', before, after: 0 };
      if (kind === 'changeCount') {
        if (before === Number.MAX_SAFE_INTEGER) {
          return { metric: 'counts', before, after: null, skip: 'count-limit' };
        }
        const after = options.forEach ? { ...before, plus: 1 } : before + 1;
        return { metric: 'counts', before, after };
      }
      if (kind === 'reverseOrder' && options.after) {
        const after = [site, options.after];
        const skip = order().allows(rule, [after]) ? undefined : 'order-conflict';
        return { metric: 'calls', before: [options.after, site], after, skip };
      }
    }
  }
}

export function* plans(ir, kinds) {
  const ops = new Map(ir.operations?.map(op => [op.id, op]));
  const alternatives = transitionAlternatives(ir);
  const groups = new Map(), orders = new Map();
  for (const rule of ir.rules) {
    if (!groups.has(rule.owner)) groups.set(rule.owner, []);
    groups.get(rule.owner).push(rule);
  }
  for (const rule of ir.rules) {
    const order = () => {
      if (!orders.has(rule.owner)) orders.set(rule.owner, dependencies(groups.get(rule.owner)));
      return orders.get(rule.owner);
    };
    for (const kind of mutationKinds) {
      if (!kinds.includes(kind)) continue;
      const modification = change(kind, rule, ops, alternatives, order);
      if (!modification) continue;
      const { metric, before, after, args, skip } = modification;
      const replacement = { ...rule, args: args ?? rule.args, [replayChange]: kind };
      yield { kind, rule, metric, before, after, replacement, skip };
    }
  }
}
