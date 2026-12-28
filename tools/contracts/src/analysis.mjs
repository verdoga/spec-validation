import { DirectedGraph, MultiDirectedGraph } from 'graphology';
import { isDeepStrictEqual as equal } from 'node:util';
import { analyzeCondition, conditionPaths, evaluateCondition, validateCondition } from './conditions.mjs';
import { predicate } from './coverage.mjs';
import { typeIndex } from './trace-types.mjs';

const annotation = ['requires', 'ensures', 'invariant'];
const optionSchema = new Map([
  ['protocol', [2, 'terminal']], ['transition', [3, 'when']],
  ['call', [2, 'after', 'on', 'count', 'always', 'when', 'forEach', 'parameter']],
  ['flow', [4, 'field', 'when']], ['derive', [5, 'field', 'when']],
]);
const numeric = new Set(['timeout', 'retry', 'scheduled', 'delivers']);
const flags = new Set(['async', 'cancellable', 'idempotent']);
const effect = new Set(['reads', 'writes', 'creates', 'invalidates', 'consumes', 'emits', 'handles', 'trigger']);
const relations = new Set(['waitsFor', 'finally', 'compensates', 'forbids']);
const isPositive = n => Number.isSafeInteger(n) && n > 0;
const key = (owner, site) => owner + '#' + site;
const parent = name => name.slice(0, name.lastIndexOf('.'));
const list = (index, id, value) => {
  if (!index.has(id)) index.set(id, []);
  index.get(id).push(value);
};
function connect(graph, x, kind, y, rule, details = {}) {
  const edge = { kind, ...details };
  if (rule) Object.assign(edge, { rule: rule.id, owner: rule.owner, source: rule.source });
  graph.mergeDirectedEdgeWithKey(JSON.stringify([x, kind, y, rule?.id]), x, y, edge);
}

/** Итеративный обход Коса́райю. Параллельные дуги учитываются в степени и ранге. */
export function graphMetrics(graph) {
  const nodes = graph.nodes(), seen = new Set(), order = [];
  let components = 0, scc = 0, cyclic = 0, branches = 0, fanIn = 0, fanOut = 0;
  function walk(start, neighbours, finish) {
    const stack = [[start, false]];
    let count = 0;
    while (stack.length) {
      const [x, ended] = stack.pop();
      if (ended) { finish(x); continue; }
      if (seen.has(x)) continue;
      seen.add(x);
      count++;
      if (finish) stack.push([x, true]);
      for (const y of neighbours(x)) if (!seen.has(y)) stack.push([y, false]);
    }
    return count;
  }
  for (const x of nodes) {
    fanIn = Math.max(fanIn, graph.inDegree(x));
    fanOut = Math.max(fanOut, graph.outDegree(x));
    if (graph.outDegree(x) > 1) branches++;
    if (!seen.has(x)) {
      components++;
      walk(x, n => graph.neighbors(n));
    }
  }
  seen.clear();
  for (const x of nodes) if (!seen.has(x)) walk(x, n => graph.outNeighbors(n), n => order.push(n));
  seen.clear();
  for (const x of order.reverse()) {
    if (seen.has(x)) continue;
    scc++;
    if (walk(x, n => graph.inNeighbors(n)) > 1 || graph.hasDirectedEdge(x, x)) cyclic++;
  }
  return { nodes: graph.order, edges: graph.size, components, scc, cyclic, branches, fanIn, fanOut,
    rank: graph.size - graph.order + components };
}

function reachable(graph, start) {
  const seen = new Set(), todo = [start];
  while (todo.length) {
    const x = todo.pop();
    if (seen.has(x) || !graph.hasNode(x)) continue;
    seen.add(x);
    for (const target of graph.outNeighbors(x)) todo.push(target);
  }
  return seen;
}

function argumentBounds(op, types) {
  const constraints = [];
  if (!op) return constraints;
  for (const p of op.parameters) {
    const path = { path: 'arg.' + p.name };
    const seen = new Set();
    function bounds(schema) {
      for (const [k, rel] of [['minValue', 'ge'], ['minValueExclusive', 'gt'], ['maxValue', 'le'], ['maxValueExclusive', 'lt']]) {
        if (schema?.[k] !== undefined) constraints.push({ [rel]: [path, schema[k]] });
      }
    }
    bounds(p);
    for (let id = p.type; id && !seen.has(id); id = types.get(id)?.base) {
      seen.add(id);
      bounds(types.get(id));
      const match = /^(u?)int(8|16|32|64)$/.exec(id);
      if (!match) continue;
      const bits = Number(match[2]) - (match[1] ? 0 : 1);
      if (bits <= 32 || match[1]) constraints.push({ ge: [path, match[1] ? 0 : -(2 ** bits)] });
      if (bits <= 32) constraints.push({ le: [path, 2 ** bits - 1] });
    }
  }
  return constraints;
}

function contradiction(clauses) {
  return analyzeCondition({ and: clauses }).find(d => d.code === 'condition.contradiction');
}

function snapshot(member) {
  const keys = member.split('.');
  const tail = keys.pop();
  return keys.reduceRight((value, part) => ({ [part]: value }), tail);
}

// Не делаем предположений о других протоколах этой же операции.
function contradictsState(rule, conditions) {
  const [from, to] = rule.args;
  const old = snapshot(from), after = snapshot(to);
  for (const r of [...conditions.filter(r => annotation.includes(r.kind)), rule]) {
    const expr = predicate(r);
    if (expr === undefined || validateCondition(expr).length) continue;
    const paths = conditionPaths(expr);
    if (!paths.some(p => p === 'state.' + parent(from))) continue;
    if (paths.some(p => /^(old|new|state)(\.|$)/.test(p) && p.slice(p.indexOf('.') + 1) !== parent(from))) continue;
    if (r.kind !== 'ensures' && evaluateCondition(expr, { old, state: old }) === false) return r;
    if ((r.kind === 'ensures' || r.kind === 'invariant') &&
      evaluateCondition(expr, { old, new: after, state: after }) === false) return r;
  }
}

// Ищем свидетельство пропущенной ветви вокруг границ сравнений, без перебора int32.
function gapWitness(group, op, types, clauses) {
  if (group.length < 2 || !op) return;
  const guards = group.map(predicate);
  if (guards.some(g => g === undefined)) return;
  const paths = new Set(guards.flatMap(conditionPaths));
  if (paths.size !== 1) return;
  const [path] = paths;
  const param = op.parameters.find(p => 'arg.' + p.name === path);
  if (!param || param.optional) return;
  let name = param.type;
  for (let i = 0; i < 64 && types.get(name)?.base && !/^(?:u?int\d+|integer|safeint)$/.test(name); i++) {
    name = types.get(name).base;
  }
  if (!/^(?:u?int\d+|integer|safeint)$/.test(name)) return;
  const candidates = new Set([0]);
  if (clauses.some(c => conditionPaths(c).some(p => /^arg\./.test(p) && p !== path))) return;
  const relevant = clauses;
  if ([...relevant, ...guards].some(c => validateCondition(c).length)) return;
  function collect(tree) {
    if (candidates.size > 256) return;
    if (Number.isSafeInteger(tree)) {
      for (const n of [tree, tree - 1, tree + 1]) if (Number.isSafeInteger(n)) candidates.add(n);
    } else if (tree && typeof tree === 'object') Object.values(tree).forEach(collect);
  }
  [...relevant, ...guards].forEach(collect);
  const old = snapshot(group[0].args[0]);
  for (const n of candidates) {
    const ctx = { arg: { [param.name]: n }, old, state: old };
    if (relevant.every(c => evaluateCondition(c, ctx) === true) &&
        guards.every(c => evaluateCondition(c, ctx) === false)) {
      return { path, value: n };
    }
  }
}

function checkTransitionGroup(rules, report, ops, types, clauses) {
  const sample = rules[0];
  const operation = ops.get(sample.owner);
  const uncovered = operation?.returns.filter(name => !rules.some(r => r.args[2] === name)) ?? [];
  if (uncovered.length) report(sample, 'transition.missing',
    'Нет явного перехода из ' + sample.args[0] + ' для ' + uncovered.join(', '), 'warning');
  const byOutcome = new Map();
  for (const rule of rules) list(byOutcome, rule.args[2], rule);
  for (const group of byOutcome.values()) {
    const witness = gapWitness(group, operation, types, clauses);
    if (witness) report(group[0], 'transition.gap', 'Ни одна охрана не действует при ' +
      witness.path + '=' + witness.value + ', исход ' + group[0].args[2], 'warning', { witness });
  }
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i];
    for (const second of rules.slice(i + 1)) {
      if (rule.args[2] !== second.args[2]) continue;
      const a = predicate(rule) ?? true, b = predicate(second) ?? true;
      if (analyzeCondition({ and: [a, b] }).length) continue;
      const certain = equal(a, b) || a === true || b === true;
      report(second, 'transition.overlap', 'Ветви для ' + rule.args[0] + ' и ' + rule.args[2] +
        (certain ? ' имеют совпадающую или безусловную охрану' : ' могут пересекаться'),
      certain ? 'error' : 'warning');
    }
  }
}

export function analyzeSpec(ir) {
  const behavior = new MultiDirectedGraph(), data = new MultiDirectedGraph();
  const diagnostics = [], protocols = new Map(), protocolMetrics = new Map(), calls = new Map();
  const transitions = new Map(), rulesByOwner = new Map(), precedences = new Map(), signatures = new Set();
  const ops = new Map(ir.operations.map(op => [op.id, op]));
  const types = new Map(ir.types.map(t => [t.id, t])), { accepts, known } = typeIndex(ir);
  const report = (r, code, message, severity = 'error', details = {}) => diagnostics.push({
    ...details, severity, code, message: r.owner + ' — ' + message, rule: r.id, source: r.source,
  });
  const put = (g, id, kind, attrs = {}) => g.mergeNode(id, { kind, ...attrs });
  const cycle = (r, a, b, code) => {
    const graph = precedences.get(r.owner);
    if (!graph || !graph.hasNode(a) || !graph.hasNode(b)) return;
    if (reachable(graph, b).has(a)) report(r, code, 'Циклический порядок ' + a + ' → ' + b);
    graph.mergeDirectedEdge(a, b);
  };

  for (const op of ir.operations) {
    put(behavior, op.id, 'Operation', { source: op.source });
    put(data, op.id, 'Operation', { source: op.source });
    for (const p of op.parameters) {
      const id = op.id + '::parameters.' + p.name;
      put(data, id, 'Parameter', { ...p, source: op.source });
      connect(data, id, 'input', op.id);
    }
    for (const type of op.returns) {
      if (type === 'void') continue;
      const id = op.id + '::result:' + type;
      put(data, id, 'Result', { type, source: op.source });
      connect(data, op.id, 'output', id);
    }
  }

  for (const r of ir.rules) {
    const { owner, kind, args } = r, [a, b, c] = args;
    list(rulesByOwner, owner, r);
    const signature = JSON.stringify([owner, kind, args]);
    if (signatures.has(signature)) report(r, 'rule.duplicate', 'Повтор правила ' + kind);
    signatures.add(signature);
    const schema = optionSchema.get(kind);
    if (schema) {
      const [index, ...allowed] = schema;
      const options = args[index] ?? {};
      for (const name of Object.keys(options)) {
        if (!allowed.includes(name)) report(r, 'rule.option', 'Неизвестный параметр ' + kind + '.' + name);
      }
      if (options.when !== undefined && args[index + 1] !== undefined) {
        report(r, 'rule.option', 'Условие задано двумя способами');
      }
    }
    if (kind === 'protocol') {
      if (protocols.has(owner)) report(r, 'protocol.duplicate', 'Начальное состояние уже объявлено');
      const members = types.get(owner)?.members ?? [];
      if (!members.includes(a)) report(r, 'protocol.initial', 'Начальное состояние вне протокола ' + a);
      const terminal = c?.terminal ?? [];
      if (!Array.isArray(terminal) || terminal.some(x => !members.includes(x)) || new Set(terminal).size !== terminal.length) {
        report(r, 'protocol.terminal', 'Некорректный список конечных состояний');
      }
      const graph = new MultiDirectedGraph();
      protocols.set(owner, { rule: r, graph, terminal: new Set(Array.isArray(terminal) ? terminal : []) });
      for (const state of members) {
        const attrs = { protocol: owner, initial: state === a, terminal: protocols.get(owner).terminal.has(state),
          scope: b, source: r.source };
        put(behavior, state, 'State', attrs);
        put(graph, state, 'State', attrs);
      }
      continue;
    }
    if (!ops.has(owner)) report(r, 'rule.owner', 'Неизвестная операция');
    if (kind === 'call') {
      const id = key(owner, a);
      if (calls.has(id)) report(r, 'call.site', 'Повторная привязка шага ' + a);
      calls.set(id, r);
      if (!precedences.has(owner)) precedences.set(owner, new DirectedGraph());
      precedences.get(owner).mergeNode(a);
      for (const g of [data, behavior]) put(g, id, 'CallSite', { step: a, operation: b, owner, source: r.source });
      connect(behavior, owner, 'call', id, r, { options: c, callee: b });
      connect(behavior, id, 'invokes', b, r);
    }
  }

  // Узкое статическое знание. Объединение с разными допустимыми типами оставляем динамическим.
  const base = (type, seen = new Set()) => {
    if (seen.has(type)) return 'dynamic';
    seen.add(type);
    const t = types.get(type);
    if (['string', 'boolean', 'null'].includes(type)) return type;
    if (/^(?:numeric|integer|safeint|u?int\d+|float\d*|decimal\d*|-?\d+(?:\.\d+)?)$/.test(type)) return 'number';
    if (type?.startsWith('"')) return 'string';
    if (type === 'true' || type === 'false') return 'boolean';
    if (t?.kind === 'Array' || t?.kind === 'Tuple') return 'array';
    if (t?.kind === 'Model' || t?.kind === 'Record') return 'object';
    return t?.base ? base(t.base, seen) : 'dynamic';
  };
  function project(type, parts, depth = 0) {
    if (depth > 64 || type === 'unknown') return ['dynamic'];
    const t = types.get(type);
    if (t?.variants) return t.variants.flatMap(v => project(v, parts, depth + 1));
    if (!parts.length) return [base(type)];
    if (t?.element && (t.kind === 'Record' || /^\d+$/.test(parts[0]))) return project(t.element, parts.slice(1), depth + 1);
    const field = t?.properties?.find(p => p.name === parts[0]);
    return field ? project(field.type, parts.slice(1), depth + 1) : [];
  }
  function checkPath(rule, path) {
    const invalid = () => { report(rule, 'condition.path', 'Неизвестный путь ' + path); return 'dynamic'; };
    let op = ops.get(rule.owner);
    let [root, ...parts] = path.split('.');
    if (root === 'steps' && parts.length) {
      const match = rulesByOwner.get(rule.owner).find(r => r.kind === 'call' &&
        (path === 'steps.' + r.args[0] || path.startsWith('steps.' + r.args[0] + '.')));
      if (!match) return invalid();
      op = ops.get(match.args[1]);
      [root, ...parts] = parts.slice(match.args[0].split('.').length);
      if (!root) return 'object';
      if (root === 'type' && !parts.length) return 'string';
      if (root !== 'arg' && root !== 'result') return invalid();
    }
    if (['state', 'old', 'new'].includes(root) && parts.length) {
      const name = parts.join('.');
      if (protocols.has(name)) return 'string';
      if ([...protocols.keys()].some(n => n.startsWith(name + '.'))) return 'object';
      return invalid();
    }
    let candidates;
    if (root === 'arg') {
      if (!parts.length) return 'object';
      const p = op?.parameters.find(p => p.name === parts[0]);
      candidates = p ? project(p.type, parts.slice(1)) : [];
    } else if (root === 'result') {
      candidates = op?.returns.flatMap(t => project(t, parts)) ?? [];
    } else return 'dynamic';
    if (!candidates.length) return invalid();
    return new Set(candidates).size === 1 ? candidates[0] : 'dynamic';
  }

  function checkIteration(rule, source, target, { forEach, parameter, count }) {
    if (count !== undefined) report(rule, 'call.count', 'Нельзя совместить count и forEach');
    const parts = typeof forEach === 'string' ? forEach.split('.') : [];
    const [root, first, ...rest] = parts;
    let field = source?.parameters.find(p => p.name === first);
    for (const name of rest) {
      if (!field || field.optional) break;
      field = types.get(field.type)?.properties?.find(p => p.name === name);
    }
    const collection = field && !field.optional && types.get(field.type);
    const validPath = root === 'arg' && parts.length > 1 &&
      !parts.some(name => !name || ['constructor', 'prototype', '__proto__'].includes(name));
    const input = target?.parameters.find(p => target.id + '::parameters.' + p.name === parameter);
    if (!input) report(rule, 'call.parameter', 'В forEach нужен параметр вызываемой операции');
    if (!validPath || collection?.kind !== 'Array' || !collection.element) {
      report(rule, 'call.collection', 'В forEach нужен путь к обязательному массиву аргументов');
      return;
    }
    if (!input) return;
    if (!accepts(input.type, collection.element)) {
      report(rule, 'call.element', 'Элемент ' + collection.element + ' несовместим с ' + input.type);
    }
    const origin = source.id + '::parameters.' + first;
    connect(data, origin, 'forEach', parameter, rule, { path: forEach, element: collection.element,
      site: rule.args[0] });
  }

  const contextByOwner = new Map(), impossible = new Set();
  for (const [owner, rules] of rulesByOwner) {
    const required = rules.filter(r => ['requires', 'invariant'].includes(r.kind));
    const clauses = [...argumentBounds(ops.get(owner), types), ...required.map(predicate)];
    contextByOwner.set(owner, clauses);
    if (required.length && clauses.length > 1) {
      const gap = contradiction(clauses);
      if (gap) {
        report(required[0], gap.code, gap.message);
        impossible.add(owner);
      }
    }
    const post = rules.filter(r => r.kind === 'ensures' || r.kind === 'invariant');
    if (post.length > 1) {
      const gap = contradiction(post.map(predicate));
      if (gap) report(post[0], gap.code, gap.message);
    }
  }
  for (const r of ir.rules) {
    const { owner, kind, args } = r, [a, b, c, d] = args;
    if (kind === 'protocol') continue;
    const expr = predicate(r);
    let valid = !impossible.has(owner);
    if (expr !== undefined) {
      const before = diagnostics.length;
      const issues = analyzeCondition(expr, {
        resolvePath: path => checkPath(r, path),
        validState: name => protocols.get(parent(name))?.graph.hasNode(name),
        validEvent: name => ops.has(name),
        validType: name => ['number', 'array', 'object'].includes(name) || !!known(name),
      });
      const clauses = contextByOwner.get(owner);
      if (!issues.length && valid && ['transition', 'call', 'flow', 'derive'].includes(kind) && clauses?.length) {
        const gap = contradiction([...clauses, expr]);
        if (gap) issues.push(gap);
      }
      valid &&= !issues.length && diagnostics.length === before;
      for (const diag of issues) report(r, diag.code, diag.path + ' ' + diag.message);
      const target = kind === 'call' ? key(owner, a) : owner;
      for (const g of [behavior, data]) {
        put(g, r.id, 'Condition', { expr, source: r.source });
        connect(g, r.id, annotation.includes(kind) ? kind : 'guards', target, r);
      }
      for (const path of conditionPaths(expr)) {
        const id = owner + '::' + (path.startsWith('arg.') ? 'parameters.' + path.slice(4) : path);
        if (!data.hasNode(id)) put(data, id, 'Path', { path, source: r.source });
        connect(data, id, 'operand', r.id, r);
      }
    }
    if (annotation.includes(kind)) continue;
    if (kind === 'transition') {
      const protocol = protocols.get(parent(a));
      if (!protocol || !protocol.graph.hasNode(a) || !protocol.graph.hasNode(b)) {
        report(r, 'transition.protocol', 'Переход между разными или незаданными протоколами ' + a + ' → ' + b);
        continue;
      }
      if (protocol.terminal.has(a)) report(r, 'transition.terminal', 'Переход из конечного состояния ' + a);
      if (!ops.get(owner)?.returns.includes(c)) {
        report(r, 'transition.outcome', 'Отсутствует исход ' + c);
        valid = false;
      }
      const conflict = valid && contradictsState(r, rulesByOwner.get(owner));
      if (conflict) {
        report(r, 'condition.contradiction', 'Переход ' + a + ' → ' + b + ' противоречит ' + conflict.id);
        valid = false;
      }
      const attrs = { operation: owner, outcome: c, condition: expr === undefined ? undefined : r.id };
      connect(behavior, a, 'transition', b, r, attrs);
      if (valid) {
        list(transitions, key(owner, a), r);
        connect(protocol.graph, a, 'transition', b, r, attrs);
      }
      continue;
    }
    if (kind === 'call') {
      if (!ops.has(b)) report(r, 'call.callee', 'Отсутствует операция ' + b);
      const { after, on, count, always } = c ?? {};
      if (c?.forEach !== undefined || c?.parameter !== undefined) checkIteration(r, ops.get(owner), ops.get(b), c);
      if (count !== undefined && !isPositive(count)) report(r, 'call.count', 'count должен быть целым положительным числом');
      if (always !== undefined && typeof always !== 'boolean') report(r, 'rule.option', 'always должен быть логическим');
      if (on !== undefined && (always || !after)) report(r, 'call.on', 'on требует after и несовместим с always');
      if (after !== undefined) {
        const before = calls.get(key(owner, after));
        if (!before) report(r, 'call.after', 'Неизвестный предшествующий шаг ' + after);
        else {
          if (on !== undefined && !ops.get(before.args[1])?.returns.includes(on)) report(r, 'call.on', 'Нет исхода ' + on + ' у ' + after);
          cycle(r, after, a, 'call.cycle');
          connect(behavior, key(owner, after), 'precedes', key(owner, a), r, { on, always });
        }
      }
      continue;
    }
    if (kind === 'flow' || kind === 'derive') continue;
    if (flags.has(kind) || numeric.has(kind)) {
      if (numeric.has(kind) && !isPositive(args.at(-1))) report(r, 'rule.argument', 'Число в ' + kind + ' должно быть положительным');
      put(behavior, r.id, 'Policy', { policy: kind, args, source: r.source });
      connect(behavior, owner, kind, r.id, r);
      continue;
    }
    if (kind === 'parallel' || kind === 'join') {
      if (a === b || !calls.has(key(owner, a)) || !calls.has(key(owner, b))) {
        report(r, 'call.site', 'Ожидались два разных известных шага у ' + kind);
      } else connect(behavior, key(owner, a), kind, key(owner, b), r);
      continue;
    }
    if (relations.has(kind)) {
      if (!ops.has(a)) report(r, 'rule.argument', 'Неизвестная операция ' + a);
      if (kind === 'finally' && !rulesByOwner.get(owner).some(child => child.kind === 'call' && child.args[1] === a)) {
        report(r, 'call.finally', 'Не объявлен шаг обязательного завершения ' + a);
      }
      if (kind === 'forbids' && valid) {
        for (const call of rulesByOwner.get(owner).filter(x => x.kind === 'call' && x.args[1] === a)) {
          const guard = predicate(call) ?? true;
          if (!analyzeCondition({ and: [expr ?? true, guard] }).length) {
            report(r, 'call.forbidden', 'Операция ' + a + ' вызывается и запрещена',
              expr === undefined || equal(expr, guard) ? 'error' : 'warning');
          }
        }
      }
      connect(behavior, owner, kind, a, r);
      continue;
    }
    if (typeof a !== 'string' || !a || a === '""' || ['void', 'null', 'never'].includes(a)) {
      report(r, 'rule.argument', 'Не определён ресурс ' + kind);
      continue;
    }
    if (kind === 'acquires' || kind === 'releases') {
      const match = kind === 'acquires' ? 'releases' : 'acquires';
      if (!ir.rules.some(other => other.kind === match && other.args[0] === a)) {
        report(r, 'resource.unpaired', 'У ресурса ' + a + ' нет @' + match, 'warning');
      }
    }
    const resource = 'resource:' + a;
    for (const graph of effect.has(kind) ? [data, behavior] : [behavior]) {
      put(graph, resource, 'Resource', { ref: a, source: r.source });
      if (['reads', 'consumes', 'handles', 'trigger', 'authorizedBy', 'releases'].includes(kind)) {
        connect(graph, resource, kind, owner, r);
      } else connect(graph, owner, kind, resource, r);
    }
  }

  // После регистрации всех шагов и порядка проверяем происхождение и направление данных.
  for (const r of ir.rules) {
    const { owner, kind, args } = r;
    if (kind !== 'flow' && kind !== 'derive') continue;
    const [from, result, to, target] = args;
    const via = kind === 'derive' ? args[4] : undefined;
    const { field } = args[via ? 5 : 4] ?? {};
    const producer = calls.get(key(owner, from)), consumer = calls.get(key(owner, to));
    if (!producer || !consumer || from === to) {
      report(r, 'flow.site', 'Нужны два разных шага одного вызова');
      continue;
    }
    const sourceOp = ops.get(producer.args[1]), targetOp = ops.get(consumer.args[1]);
    if (!sourceOp?.returns.includes(result) || result === 'void') {
      report(r, 'flow.result', 'Шаг ' + from + ' не возвращает значение ' + result);
      continue;
    }
    const param = targetOp?.parameters.find(p => targetOp.id + '::parameters.' + p.name === target);
    if (!param) {
      report(r, 'flow.parameter', 'Параметр ' + target + ' не принадлежит операции ' + consumer.args[1]);
      continue;
    }
    if (consumer.args[2]?.after === from && consumer.args[2]?.on !== undefined && consumer.args[2].on !== result) {
      report(r, 'flow.outcome', 'Исход потока не соответствует условию запуска ' + to);
    }
    cycle(r, from, to, 'flow.order');
    let provided = result;
    if (field !== undefined) {
      if (typeof field !== 'string' || !field.length) provided = undefined;
      else for (const name of field.split('.')) {
        provided = types.get(provided)?.properties?.find(p => p.name === name)?.type;
        if (!provided) break;
      }
      if (!provided) {
        report(r, 'flow.field', 'Неизвестный путь результата ' + result + '.' + field);
        continue;
      }
    }
    if (via) {
      const mapper = ops.get(via);
      const sites = rulesByOwner.get(owner).filter(q => q.kind === 'call' && q.args[1] === via &&
        q.args[0] !== from && q.args[0] !== to).map(q => q.args[0]);
      if (!sites.length) report(r, 'flow.mapper', 'Нет отдельного шага для преобразования ' + via);
      if (sites.length === 1) {
        cycle(r, from, sites[0], 'flow.order');
        cycle(r, sites[0], to, 'flow.order');
      }
      const required = mapper?.parameters.filter(p => !p.optional);
      if (required?.length !== 1 || !accepts(required[0].type, provided) ||
          !mapper.returns.some(t => t !== 'void' && accepts(param.type, t))) {
        report(r, 'flow.via', 'Операция ' + via + ' не связывает ' + provided + ' и ' + param.type);
      }
    } else if (!accepts(param.type, provided)) {
      report(r, 'flow.type', 'Нельзя передать ' + provided + ' в ' + target + ' типа ' + param.type);
    }
    const origin = sourceOp.id + '::result:' + result;
    connect(data, origin, 'produces', key(owner, from), r);
    connect(data, key(owner, from), kind, key(owner, to), r, { origin, result, target, via, field });
    connect(data, key(owner, to), 'supplies', target, r);
    if (via) {
      connect(data, key(owner, from), 'transform', via, r);
      connect(data, via, 'transformed', key(owner, to), r);
    }
  }

  for (const [owner, rules] of rulesByOwner) {
    const order = precedences.get(owner);
    for (const r of rules) {
      if (r.kind === 'derive' && order) {
        const [from, , to, , via] = r.args;
        const candidates = rules.filter(q => q.kind === 'call' && q.args[1] === via &&
          q.args[0] !== from && q.args[0] !== to).map(q => q.args[0]);
        if (candidates.length > 1 && !candidates.some(id =>
          !reachable(order, id).has(from) && !reachable(order, to).has(id))) {
          report(r, 'flow.order', 'Ни один вызов ' + via + ' не может находиться между ' + from + ' и ' + to);
        }
      }
      if (r.kind !== 'parallel' || !order) continue;
      const [a, b] = r.args;
      if (reachable(order, a).has(b) || reachable(order, b).has(a)) {
        report(r, 'call.parallel', 'Параллельные шаги имеют последовательную зависимость');
      }
    }
  }
  for (const rules of transitions.values()) checkTransitionGroup(rules, report, ops, types, contextByOwner.get(rules[0].owner));
  for (const [name, { rule, graph, terminal }] of protocols) {
    const visited = reachable(graph, rule.args[0]);
    const unreachable = [], deadEnds = [];
    for (const state of graph.nodes()) {
      if (!visited.has(state)) {
        unreachable.push(state);
        report(rule, 'protocol.unreachable', 'Недостижимое состояние ' + state, 'warning');
      } else if (!terminal.has(state) && graph.outDegree(state) === 0) {
        deadEnds.push(state);
        report(rule, 'protocol.dead-end', 'Нет перехода из ' + state + ' и нет terminal', 'warning');
      }
    }
    protocolMetrics.set(name, { ...graphMetrics(graph), unreachable, deadEnds });
  }
  const metrics = {
    structural: ir.structural ? graphMetrics(ir.structural) : null,
    data: graphMetrics(data), behavior: graphMetrics(behavior), protocols: Object.fromEntries(protocolMetrics),
  };
  return { diagnostics, data, behavior, metrics };
}
