import { DirectedGraph, MultiDirectedGraph } from 'graphology';
import { isDeepStrictEqual as equal } from 'node:util';
import { analyzeCondition, conditionPaths, evaluateCondition, validateCondition, validateExpression } from './conditions.mjs';
import { predicate } from './coverage.mjs';
import { typeIndex } from './trace-types.mjs';
import { componentsOf, strongComponents } from './termination.mjs';
import { checkTransitionGroup } from './transition-guards.mjs';
import { checkIteration } from './iteration-analysis.mjs';
import { restrictVariants } from './expression-types.mjs';
import { sitePath } from './iterations.mjs';
import { checkParentFlow, parentFlow } from './parent-flow.mjs';
import { checkTiming, timingPolicy } from './timing.mjs';

const annotation = ['requires', 'ensures', 'invariant'];
const optionSchema = new Map([
  ['protocol', [2, 'terminal', 'instances']], ['transition', [3, 'when']],
  ['call', [2, 'after', 'on', 'count', 'always', 'when', 'forEach', 'parameter']],
  ['inputFlow', [3, 'field', 'each', 'when']], ['returnFlow', [3, 'field', 'index', 'when']],
  ['flow', [4, 'field', 'when']], ['derive', [5, 'field', 'when']],
]);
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
  const nodes = graph.nodes(), seen = new Set();
  let components = 0, scc = 0, cyclic = 0, branches = 0, fanIn = 0, fanOut = 0;
  for (const x of nodes) {
    fanIn = Math.max(fanIn, graph.inDegree(x));
    fanOut = Math.max(fanOut, graph.outDegree(x));
    if (graph.outDegree(x) > 1) branches++;
    if (seen.has(x)) continue;
    components++;
    seen.add(x);
    const stack = [x];
    while (stack.length) graph.forEachNeighbor(stack.pop(), child => {
      if (seen.has(child)) return;
      seen.add(child);
      stack.push(child);
    });
  }
  seen.clear();
  for (const group of componentsOf(graph, nodes)) {
    scc++;
    if (group.length > 1 || graph.hasDirectedEdge(group[0], group[0])) cyclic++;
  }
  return { nodes: graph.order, edges: graph.size, components, scc, cyclic, branches, fanIn, fanOut,
    rank: graph.size - graph.order + components };
}

function reachable(graph, start) {
  const seen = new Set();
  if (graph.hasNode(start)) seen.add(start);
  for (const x of seen) graph.forEachOutNeighbor(x, target => seen.add(target));
  return seen;
}

// Компоненты уже расположены топологически. На цепочке одного интервала
// достаточно для ответа о порядке любых двух шагов. Ветвления с разрывами
// проверяем обходом только тех компонент, где цель ещё достижима.
function orderIndex(graph, parts, rank) {
  const nodes = parts.map((_, i) => ({ index: i, through: i, last: i, next: [] }));
  for (let i = nodes.length - 1; i >= 0; i--) {
    const node = nodes[i];
    for (const step of parts[i]) graph.forEachOutNeighbor(step, to => {
      const child = nodes[rank.get(to)];
      if (child === node) return;
      node.next.push(child);
      if (child.index === i + 1) node.through = child.through;
      node.last = Math.max(node.last, child.last);
    });
  }
  return (a, b) => {
    const root = nodes[rank.get(a)], target = rank.get(b);
    if (!root || target === undefined || target < root.index || target > root.last) return false;
    if (target <= root.through) return true;
    const todo = new Set([root]);
    for (const node of todo) for (const child of node.next) {
      if (target < child.index || target > child.last) continue;
      if (target <= child.through) return true;
      todo.add(child);
    }
    return false;
  };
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
        if (schema?.exactBounds?.[k] !== undefined) constraints.push({ [rel]: [path, { integer: schema.exactBounds[k] }] });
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
  for (const r of [...conditions, rule]) {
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

export function analyzeSpec(ir) {
  const behavior = new MultiDirectedGraph(), data = new MultiDirectedGraph();
  const snapshots = new Map(), snapshotScopes = new Map();
  const diagnostics = [], protocols = new Map(), protocolMetrics = new Map(), calls = new Map();
  const transitions = new Map(), rulesByOwner = new Map(), precedences = new Map(), signatures = new Set();
  const ops = new Map(ir.operations.map(op => [op.id, op]));
  const { types, accepts, known, mismatch, properties } = typeIndex(ir);
  const report = (r, code, message, severity = 'error', details = {}) => diagnostics.push({
    ...details, severity, code, message: r.owner + ' — ' + message, owner: r.owner, rule: r.id, source: r.source,
  });
  const missingOwners = new Map();
  function unknownOwner(rule, message) {
    const id = 'rule.owner:' + (missingOwners.size + 1), uncheckedPaths = [];
    report(rule, 'rule.owner', message, 'error', { id, uncheckedPaths });
    // У шагов, снимков и состояний собственные источники типов. Смотрим
    // на корень до перехода от steps.<место>.arg к аргументам потомка.
    const dependent = rule.subject ? /^self(?:\.|$)/ : /^(?:arg|result)(?:\.|$)/;
    missingOwners.set(rule, (path, selector = path) => {
      if (!dependent.test(selector)) return false;
      uncheckedPaths.push({ id: id + ':path:' + (uncheckedPaths.length + 1), status: 'unchecked',
        path, ...(selector !== path && { selector }), dependsOn: [id] });
      return true;
    });
  }
  function checkScope(r, type, code) {
    const inputs = ops.get(r.owner)?.parameters.filter(p => p.type === type) ?? [];
    if (inputs.length !== 1 || inputs[0].optional) {
      report(r, code, 'Нужен один обязательный параметр типа ' + type);
    }
  }
  const put = (g, id, kind, attrs = {}) => g.mergeNode(id, { kind, ...attrs });
  const pendingOrder = new Map(), orderQueries = new Map();
  const callSites = new Map(), resources = { acquires: new Set(), releases: new Set() };
  const sitesOf = (owner, callee) => callSites.get(owner)?.get(callee) ?? [];
  function mappers(owner, via, from, to) {
    return sitesOf(owner, via).filter(q => q.args[0] !== from && q.args[0] !== to).map(q => q.args[0]);
  }
  const orderEdge = (r, a, b, code) => {
    const graph = precedences.get(r.owner);
    if (!graph || !graph.hasNode(a) || !graph.hasNode(b)) return;
    graph.mergeDirectedEdge(a, b);
    list(pendingOrder, r.owner, { r, a, b, code });
  };
  // Одно свидетельство на циклическую компоненту за фазу. Последнее
  // добавленное внутри неё ребро уже имеет обратный путь по остальным.
  const checkOrder = () => {
    for (const [owner, added] of pendingOrder) {
      const membership = new Map(), witnesses = new Map();
      const graph = precedences.get(owner), parts = strongComponents(graph);
      for (const [i, part] of parts.entries()) {
        for (const name of part) membership.set(name, i);
      }
      if (rulesByOwner.get(owner).some(r => r.kind === 'parallel' || r.kind === 'derive')) {
        orderQueries.set(owner, orderIndex(graph, parts, membership));
      }
      for (const edge of added) {
        const from = membership.get(edge.a);
        if (from === membership.get(edge.b)) witnesses.set(from, edge);
      }
      for (const { r, a, b, code } of witnesses.values()) {
        report(r, code, 'Циклический порядок ' + a + ' → ' + b);
      }
    }
    pendingOrder.clear();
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
    if (kind === 'acquires' || kind === 'releases') resources[kind].add(a);
    // У прямого вызова API ограничение глубины ещё не проверено. Не
    // разворачиваем ошибочное условие для сравнения дубликатов. Ниже
    // обычная проверка условия укажет путь и причину отказа.
    const expression = timingPolicy(kind) ? a : predicate(r);
    if (!expression || typeof expression !== 'object' || !validateExpression(expression).length) {
      const signature = JSON.stringify([owner, kind, args]);
      if (signatures.has(signature)) report(r, 'rule.duplicate', 'Повтор правила ' + kind);
      signatures.add(signature);
    }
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
      const members = new Set(types.get(owner)?.members ?? []);
      if (!members.has(a)) report(r, 'protocol.initial', 'Начальное состояние вне протокола ' + a);
      if (c?.instances !== undefined && typeof c.instances !== 'boolean') {
        report(r, 'rule.option', 'instances должен быть логическим');
      }
      if (c?.instances && !b) report(r, 'protocol.scope', 'Для нескольких экземпляров нужен ключ');
      const terminal = c?.terminal ?? [];
      if (!Array.isArray(terminal) || terminal.some(x => !members.has(x)) || new Set(terminal).size !== terminal.length) {
        report(r, 'protocol.terminal', 'Некорректный список конечных состояний');
      }
      const graph = new MultiDirectedGraph();
      protocols.set(owner, { rule: r, graph, terminal: new Set(Array.isArray(terminal) ? terminal : []) });
      for (const state of members) {
        const attrs = { protocol: owner, initial: state === a, terminal: protocols.get(owner).terminal.has(state),
          scope: b, ...(c?.instances && { instances: true }), source: r.source };
        put(behavior, state, 'State', attrs);
        put(graph, state, 'State', attrs);
      }
      continue;
    }
    if (r.subject) {
      const { model, name, type, kind } = r.subject;
      const valid = kind === 'Model' ? owner === type && types.has(type) :
        owner === model + '.' + name && (model?.endsWith('::parameters')
          ? data.hasNode(owner) && data.getNodeAttribute(owner, 'kind') === 'Parameter' &&
            data.getNodeAttribute(owner, 'type') === type
          : properties(model).get(name)?.type === type);
      if (!valid) unknownOwner(r, 'Неизвестный владелец инварианта');
      for (const graph of [behavior, data]) {
        if (!graph.hasNode(owner)) put(graph, owner, kind, { type, source: r.source });
      }
      continue;
    }
    if (!ops.has(owner)) unknownOwner(r, 'Неизвестная операция');
    if (kind === 'snapshot') {
      if (snapshots.has(owner)) report(r, 'snapshot.duplicate', 'Допустим один снимок операции');
      snapshots.set(owner, r);
      const model = types.get(a);
      if (model?.kind !== 'Model' || model.template) report(r, 'snapshot.model', 'Нужна конкретная модель снимка');
      if (b) checkScope(r, b, 'snapshot.scope');
      if (snapshotScopes.has(a) && snapshotScopes.get(a) !== b) {
        report(r, 'snapshot.scope', 'Разные ключи снимков для ' + a);
      }
      if (!snapshotScopes.has(a)) snapshotScopes.set(a, b);
      if (!data.hasNode(a)) put(data, a, 'Model', { source: model?.source });
      put(data, r.id, 'Snapshot', { type: a, scope: b, source: r.source });
      connect(data, a, 'snapshot', r.id, r);
      connect(data, r.id, 'observes', owner, r);
      continue;
    }
    if (kind === 'call') {
      const id = key(owner, a);
      if (calls.has(id)) report(r, 'call.site', 'Повторная привязка шага ' + a);
      calls.set(id, r);
      if (!callSites.has(owner)) callSites.set(owner, new Map());
      list(callSites.get(owner), b, r);
      if (!precedences.has(owner)) precedences.set(owner, new DirectedGraph());
      precedences.get(owner).mergeNode(a);
      for (const g of [data, behavior]) put(g, id, 'CallSite', { step: a, operation: b, owner, source: r.source });
      connect(behavior, owner, 'call', id, r, { options: c, callee: b });
      connect(behavior, id, 'invokes', b, r);
    }
  }

  if (snapshots.size && [...protocols.keys()].some(n => n === 'data' || n.startsWith('data.'))) {
    for (const r of snapshots.values()) report(r, 'snapshot.name', 'Путь data уже занят протоколом');
  }
  // Узкое статическое знание. Объединение с разными допустимыми типами оставляем динамическим.
  const base = type => {
    const seen = new Set();
    while (type && !seen.has(type)) {
      seen.add(type);
      const t = types.get(type);
      if (['string', 'boolean', 'null'].includes(type)) return type;
      if (/^(?:numeric|integer|safeint|u?int\d+|float\d*|decimal\d*|-?\d+(?:\.\d+)?)$/.test(type)) return 'number';
      if (type.startsWith('"')) return 'string';
      if (type === 'true' || type === 'false') return 'boolean';
      if (t?.kind === 'Array' || t?.kind === 'Tuple') return 'array';
      if (t?.kind === 'Model' || t?.kind === 'Record') return 'object';
      type = t?.base;
    }
    return 'dynamic';
  };
  const projection = { base, properties, accepts, types };
  function project(type, parts, mode, guards) {
    let current = new Set([type]);
    // Каждую пару (тип, позиция в пути) посещаем один раз. Варианты
    // объединения могут иметь общие подтипы или циклические ссылки.
    for (let i = 0; i <= parts.length && current.size; i++) {
      const part = parts[i], next = new Set();
      const index = /^(0|[1-9]\d*)$/.test(part) && Number(part) < 0xffffffff;
      const restricted = guards?.filter(g => g.tail === parts.length - i);
      for (const id of current) {
        if (id === 'unknown') return ['dynamic'];
        const t = types.get(id);
        if (t?.variants) {
          for (const variant of t.variants) current.add(variant);
          continue;
        }
        if (restricted?.length && !restrictVariants(current, id, t, mode, restricted, projection)) continue;
        if (part === undefined) {
          next.add(mode === 'probe' ? id : mode === 'record' && t?.kind === 'Record' ? 'record' : base(id));
        } else if (t?.kind === 'Tuple') {
          if (part === '*') {
            if (!t.elements.length) return ['dynamic'];
            for (const element of t.elements) next.add(element);
          } else if (index && Number(part) < t.elements.length) next.add(t.elements[part]);
        } else {
          const field = properties(id).get(part);
          if (field) next.add(field.type);
          else if (t?.element && (t.kind === 'Record' || index || part === '*')) next.add(t.element);
        }
      }
      current = next;
    }
    return [...current];
  }
  function checkPath(rule, path, mode, selector = path, outcome, guards) {
    const invalid = () => {
      if (mode === 'probe') return;
      report(rule, 'condition.path', 'Неизвестный путь ' + path);
      return 'dynamic';
    };
    let op = ops.get(rule.owner);
    let [root, ...parts] = selector.split('.');
    if (root === 'parent' || (root === 'self') !== !!rule.subject) return invalid();
    if (root === 'time' || root === 'index' || root === 'event') {
      if (parts.length) return invalid();
      return root === 'event' ? 'string' : 'number';
    }
    if (root === 'iteration') return path === 'iteration.index' ? 'number' : invalid();
    if (root === 'steps' || root === 'history') {
      const lookup = name => calls.get(key(rule.owner, name));
      const match = sitePath(selector, lookup);
      if (!match) return invalid();
      op = ops.get(lookup(match.site).args[1]);
      if (root === 'history') {
        if (!match.parts.length) return 'array';
        const index = match.parts.shift();
        if (index !== '*' && (!/^(0|[1-9]\d*)$/.test(index) || Number(index) >= 0xffffffff)) return invalid();
      }
      [root, ...parts] = match.parts;
      if (!root) return 'object';
      if (root === 'type' && !parts.length) return 'string';
      if (root !== 'arg' && root !== 'result') return invalid();
    }
    const dataPath = (root === 'old' || root === 'new') && parts[0] === 'data' && snapshots.has(rule.owner);
    if (!dataPath && ['state', 'old', 'new'].includes(root) && parts.length) {
      const name = parts.join('.');
      if (protocols.has(name)) return 'string';
      if ([...protocols.keys()].some(n => n.startsWith(name + '.'))) return 'object';
      return invalid();
    }
    let candidates;
    if (dataPath) {
      candidates = project(snapshots.get(rule.owner).args[0], parts.slice(1), mode, guards);
    } else if (root === 'self' && rule.subject) {
      candidates = project(rule.subject.type, parts, mode, guards);
    } else if (root === 'arg') {
      if (!parts.length) return 'object';
      const p = op?.parameters.find(p => p.name === parts[0]);
      candidates = p ? project(p.type, parts.slice(1), mode, guards) : [];
    } else if (root === 'result') {
      candidates = op?.returns.flatMap(t => outcome === undefined || outcome === t ? project(t, parts, mode, guards) : []) ?? [];
    } else return 'dynamic';
    if (mode === 'probe') return candidates;
    if (mode === 'kinds') return [...new Set(candidates)];
    if (mode === 'record') return candidates.length > 0 && candidates.every(t => t === 'record');
    if (!candidates.length) return invalid();
    const kinds = new Set(candidates);
    return kinds.size === 1 ? candidates[0] : [...kinds];
  }

  function iteration(rule) {
    const { owner } = rule;
    const snapshot = snapshots.get(owner);
    checkIteration(rule, {
      ops, lookup: name => calls.get(key(owner, name)), snapshot, types, properties, base, accepts, mismatch, report,
      skipPath: missingOwners.get(rule),
      link({ origin, path, name, operation, results }, { parameter, site, ...details }) {
        if (origin) {
          if (path) {
            if (!data.hasNode(origin)) put(data, origin, 'Path', { path, source: rule.source });
            connect(data, snapshot.id, 'snapshotValue', origin, rule);
          }
          connect(data, origin, 'forEach', parameter, rule, { site, ...details });
          return;
        }
        const from = key(owner, name), to = key(owner, site);
        for (const result of results) if (result !== 'void') {
          connect(data, operation + '::result:' + result, 'produces', from, rule);
        }
        connect(data, from, 'forEach', to, rule, { ...details, target: parameter });
        connect(data, to, 'supplies', parameter, rule);
        orderEdge(rule, name, site, 'call.cycle');
        connect(behavior, from, 'precedes', to, rule, { forEach: true });
      },
    });
  }

  const contextByOwner = new Map(), annotations = new Map(), impossible = new Set();
  for (const [owner, rules] of rulesByOwner) {
    annotations.set(owner, rules.filter(r => annotation.includes(r.kind)));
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
    if (kind === 'protocol' || kind === 'snapshot') continue;
    const policy = timingPolicy(kind);
    const expr = policy ? a : predicate(r);
    let valid = !impossible.has(owner);
    if (expr !== undefined || policy) {
      const before = diagnostics.length;
      const events = new Set();
      const options = {
        valueOnly: !!r.subject,
        variantPath: true,
        skipPath: missingOwners.get(r),
        resolvePath: (path, mode, selector, outcome, guards) => checkPath(r, path, mode, selector, outcome, guards),
        validState: name => protocols.get(parent(name))?.graph.hasNode(name),
        validEvent: name => ops.has(name) && events.add(name),
        validType: name => ['number', 'array', 'object'].includes(name) || !!known(name),
      };
      const issues = policy ? [] : analyzeCondition(expr, options);
      const paths = policy ? checkTiming(r, options, report) : conditionPaths(expr);
      const clauses = contextByOwner.get(owner);
      if (!issues.length && valid && ['transition', 'call', 'flow', 'derive', 'inputFlow', 'returnFlow'].includes(kind) && clauses?.length) {
        const gap = contradiction([...clauses, expr]);
        if (gap) issues.push(gap);
      }
      valid &&= !issues.length && diagnostics.length === before;
      for (const diag of issues) report(r, diag.code, diag.path + ' ' + diag.message);
      const target = kind === 'call' ? key(owner, a) : owner;
      for (const g of [behavior, data]) {
        if (policy) {
          put(g, r.id, 'Policy', { policy: kind, args, source: r.source });
          connect(g, owner, kind, r.id, r);
        } else {
          put(g, r.id, 'Condition', { expr, source: r.source });
          connect(g, r.id, annotation.includes(kind) ? kind : 'guards', target, r);
        }
      }
      for (const name of events) connect(behavior, name, 'event', r.id, r);
      for (const path of paths) {
        const id = owner + '::' + (path.startsWith('arg.') ? 'parameters.' + path.slice(4) : path);
        if (!data.hasNode(id)) put(data, id, 'Path', { path, source: r.source });
        if (snapshots.has(owner) && /^(old|new)\.data(\.|$)/.test(path)) {
          connect(data, snapshots.get(owner).id, 'snapshotValue', id, r);
        }
        connect(data, id, 'operand', r.id, r);
      }
    }
    if (policy || annotation.includes(kind)) continue;
    if (kind === 'transition') {
      const protocol = protocols.get(parent(a));
      if (!protocol || !protocol.graph.hasNode(a) || !protocol.graph.hasNode(b)) {
        report(r, 'transition.protocol', 'Переход между разными или незаданными протоколами ' + a + ' → ' + b);
        continue;
      }
      if (protocol.rule.args[2]?.instances) {
        const scope = protocol.rule.args[1];
        checkScope(r, scope, 'protocol.scope');
        if (snapshots.has(owner) && snapshots.get(owner).args[1] !== scope) {
          report(r, 'snapshot.scope', 'Ключ снимка должен совпадать с ключом ' + parent(a));
        }
      }
      if (protocol.terminal.has(a)) report(r, 'transition.terminal', 'Переход из конечного состояния ' + a);
      if (!ops.get(owner)?.returns.includes(c)) {
        report(r, 'transition.outcome', 'Отсутствует исход ' + c);
        valid = false;
      }
      const conflict = valid && contradictsState(r, annotations.get(owner));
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
      if (c?.forEach !== undefined || c?.parameter !== undefined) iteration(r);
      if (count !== undefined && !isPositive(count)) report(r, 'call.count', 'count должен быть целым положительным числом');
      if (always !== undefined && typeof always !== 'boolean') report(r, 'rule.option', 'always должен быть логическим');
      if (on !== undefined && (always || !after)) report(r, 'call.on', 'on требует after и несовместим с always');
      if (after !== undefined) {
        const before = calls.get(key(owner, after));
        if (!before) report(r, 'call.after', 'Неизвестный предшествующий шаг ' + after);
        else {
          if (on !== undefined && !ops.get(before.args[1])?.returns.includes(on)) report(r, 'call.on', 'Нет исхода ' + on + ' у ' + after);
          orderEdge(r, after, a, 'call.cycle');
          connect(behavior, key(owner, after), 'precedes', key(owner, a), r, { on, always });
        }
      }
      continue;
    }
    if (parentFlow(kind)) {
      checkParentFlow(r, {
        ops, lookup: name => calls.get(key(owner, name)), types, properties, accepts, report,
        link(name, details) {
          const site = key(owner, name), input = kind === 'inputFlow';
          const fromSite = input ? owner : site, toSite = input ? site : owner;
          connect(behavior, fromSite, kind, toSite, r);
          if (input) connect(data, site, 'supplies', details.target, r);
          else connect(data, details.origin, 'produces', site, r);
          connect(data, input ? details.origin : site, kind, input ? site : details.target, r,
            { ...details, fromSite, toSite });
        },
      });
      continue;
    }
    if (kind === 'flow' || kind === 'derive') continue;
    if (flags.has(kind) || kind === 'delivers') {
      if (kind === 'delivers' && !isPositive(args.at(-1))) report(r, 'rule.argument', 'Число в ' + kind + ' должно быть положительным');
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
      if (kind === 'finally' && !sitesOf(owner, a).length) {
        report(r, 'call.finally', 'Не объявлен шаг обязательного завершения ' + a);
      }
      if (kind === 'forbids' && valid) {
        for (const call of sitesOf(owner, a)) {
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
      if (!resources[match].has(a)) {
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

  checkOrder();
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
    orderEdge(r, from, to, 'flow.order');
    let provided = result;
    if (field !== undefined) {
      if (typeof field !== 'string' || !field.length) provided = undefined;
      else for (const name of field.split('.')) {
        provided = properties(provided).get(name)?.type;
        if (!provided) break;
      }
      if (!provided) {
        report(r, 'flow.field', 'Неизвестный путь результата ' + result + '.' + field);
        continue;
      }
    }
    if (via) {
      const mapper = ops.get(via);
      const sites = mappers(owner, via, from, to);
      if (!sites.length) report(r, 'flow.mapper', 'Нет отдельного шага для преобразования ' + via);
      if (sites.length === 1) {
        orderEdge(r, from, sites[0], 'flow.order');
        orderEdge(r, sites[0], to, 'flow.order');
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

  checkOrder();
  for (const [owner, rules] of rulesByOwner) {
    const order = precedences.get(owner);
    const precedes = orderQueries.get(owner) ?? ((a, b) => a === b && order.hasNode(a));
    for (const r of rules) {
      if (r.kind === 'derive' && order) {
        const [from, , to, , via] = r.args;
        const candidates = mappers(owner, via, from, to);
        if (candidates.length > 1 && !candidates.some(id =>
          !precedes(id, from) && !precedes(to, id))) {
          report(r, 'flow.order', 'Ни один вызов ' + via + ' не может находиться между ' + from + ' и ' + to);
        }
      }
      if (r.kind !== 'parallel' || !order) continue;
      const [a, b] = r.args;
      if (precedes(a, b) || precedes(b, a)) {
        report(r, 'call.parallel', 'Параллельные шаги имеют последовательную зависимость');
      }
    }
  }
  for (const rules of transitions.values()) {
    const { owner, args } = rules[0];
    const required = annotations.get(owner).filter(r => r.kind !== 'ensures').map(predicate);
    const operation = ops.get(owner), invariants = new Map();
    for (const p of operation?.parameters ?? []) {
      const rows = rulesByOwner.get(owner + '::parameters.' + p.name);
      if (rows) invariants.set(p.name, rows.filter(r => r.subject && r.kind === 'invariant').map(predicate));
    }
    checkTransitionGroup(rules, report, operation, types, required, snapshot(args[0]), mismatch, invariants);
  }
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
