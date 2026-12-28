import { predicate } from './coverage.mjs';
import { validateCondition } from './conditions.mjs';
import { replayChange } from './trace-relations.mjs';

export const mutationKinds = Object.freeze([
  'transitionTarget', 'invertCondition', 'removeCall', 'replaceSource', 'reverseOrder', 'changeCount',
]);

const guards = new Set([
  'requires', 'ensures', 'invariant', 'call', 'transition', 'flow', 'derive',
  'consumes', 'forbids', 'finally', 'waitsFor',
]);

function inverted(rule, before) {
  const { kind } = rule;
  const args = rule.args.slice();
  const after = { not: before };
  if (!guards.has(kind)) return { before, after, skip: 'unmodeled-effect' };
  if (validateCondition(after).length) return { before, after, skip: 'condition-limit' };
  const index = { transition: 3, call: 2, flow: 4, derive: 5 }[kind];
  if (index === undefined) args[['requires', 'ensures', 'invariant'].includes(kind) ? 0 : 1] = after;
  else if (args[index + 1] !== undefined) args[index + 1] = after;
  else args[index] = { ...args[index], when: after };
  return { before, after, args };
}

// Для проверки альтернативы достаточно зависимостей внутри одного владельца.
// Удаление проверяемой дуги не снимает независимые ограничения того же направления.
function dependencies(group) {
  const calls = group.filter(r => r.kind === 'call');
  const links = new Map(calls.map(r => [r.args[0], []]));
  const parallel = [];
  function add(from, to, rule) {
    links.get(from)?.push({ to, rule });
  }
  for (const rule of group) {
    const [a, b, c] = rule.args;
    if (rule.kind === 'call' && c?.after) add(c.after, a, rule);
    if (rule.kind === 'parallel') parallel.push([a, b]);
    if (rule.kind !== 'flow' && rule.kind !== 'derive') continue;
    add(a, c, rule);
    if (rule.kind !== 'derive') continue;
    const sites = calls.filter(r => r.args[1] === rule.args[4] && ![a, c].includes(r.args[0]));
    if (sites.length === 1) {
      add(a, sites[0].args[0], rule);
      add(sites[0].args[0], c, rule);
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
  return { calls, allows };
}

function substitute(rule, { calls, allows }, ops) {
  const [before, result, to, , via] = rule.args;
  const consumer = calls.find(c => c.args[0] === to)?.args[2];
  const derived = rule.kind === 'derive';
  const mappers = derived ? calls.filter(r => r.args[1] === via && r.args[0] !== to) : [];
  // Выбор только по спецификации. Два набора примеров проверяют один и тот же вариант.
  for (const { args: [site, operation] } of calls) {
    if (site === before || site === to || !ops.get(operation)?.returns.includes(result)) continue;
    if (consumer?.after === site && consumer.on !== undefined && consumer.on !== result) continue;
    if (derived) {
      if (!mappers.some(({ args: [mapper] }) => mapper !== site &&
          allows(rule, [[site, mapper], [mapper, to]]))) continue;
    } else if (!allows(rule, [[site, to]])) continue;
    return { before, after: site, args: [site, ...rule.args.slice(1)] };
  }
  return { before, after: null, skip: 'no-alternative' };
}

function target(rule, types) {
  const [from, before] = rule.args;
  const members = types.get(from.slice(0, from.lastIndexOf('.')))?.members ?? [];
  const after = from === before ? members.find(m => m !== before) : from;
  if (!members.includes(before) || !members.includes(after)) {
    return { before, after: null, skip: 'no-alternative' };
  }
  return { before, after, args: [from, after, ...rule.args.slice(2)] };
}

function change(kind, rule, ops, types, order) {
  const { args } = rule;
  switch (kind) {
    case 'transitionTarget':
      if (rule.kind === 'transition') return { metric: 'transitions', ...target(rule, types) };
      break;
    case 'invertCondition': {
      const expr = predicate(rule);
      if (expr !== undefined) return { metric: 'conditions', ...inverted(rule, expr) };
      break;
    }
    case 'replaceSource':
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
  const types = new Map(ir.types?.map(t => [t.id, t]));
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
      const modification = change(kind, rule, ops, types, order);
      if (!modification) continue;
      const { metric, before, after, args, skip } = modification;
      const replacement = { ...rule, args: args ?? rule.args, [replayChange]: kind };
      yield { kind, rule, metric, before, after, replacement, skip };
    }
  }
}
