import { DirectedGraph, type MultiDirectedGraph } from 'graphology';
import { contractGraph, prepareGraph, traversalGraph } from './contract-graph.mjs';
import { isDeepStrictEqual as equal } from 'node:util';
import { analyzeCheckedCondition, conditionGroupIssue, conditionPaths, validateCondition, validateExpression } from './conditions.mjs';
import { useInspectionSchema } from './expression-check-dag.mjs';
import { conditionOrigin } from './condition-origin.mjs';
import { prepareCondition } from './expression-run.mjs';
import { stateReadPath } from './expression-operators.mjs';
import { predicate } from './coverage.mjs';
import { typeIndex } from './trace-types.mjs';
import { componentsOf, reachable, strongComponents } from './termination.mjs';
import { checkTransitionGroup } from './transition-guards.mjs';
import { outcomeCheck, outcomePolicy, requiredStates, type TransitionOutcome } from './transition-outcomes.mjs';
import { resultBooleans } from './outcome-conditions.mjs';
import { checkIteration } from './iteration-analysis.mjs';
import { checkSequences } from './sequence-analysis.mjs';
import { checkRecoveryPlans, type RecoveryPlanResult } from './recovery-analysis.mjs';
import { pathAnalysis } from './analysis-paths.mjs';
import { checkStateFlows } from './state-flow-analysis.mjs';
import { argumentDestinations, checkParentFlow, destinationTypes, dynamicReturnIndex, parentFlow, returnDestinations } from './parent-flow.mjs';
import { checkTiming, timingPolicy } from './timing.mjs';
import { behavioralRule } from './formalization.mjs';
import { receiverRules } from './receiver.mjs';
import { acceptsOutcome } from './call-outcomes.mjs';
import { acceptsFlowOutcomes, flowOutcomes, flowSelector } from './flow-outcomes.mjs';
import { planFocus, type AnalysisFocus, type FocusReport } from './analysis-focus.mjs';
import { ruleSignatures } from './analysis-signatures.mjs';
import { currentLimits, measureComputation, withRule, type ComputeLimits, type ComputeUsage } from './compute-limits.mjs';
import { progressGroup } from './validation-progress.mjs';

import type { ExpressionOptions, SkipPath } from './expression-model.mjs';
import type { Constraints, Diagnostic, Operation, ReportRule, Rule, Spec, SpecType,
  UncheckedPath } from './model.mjs';

export interface GraphMetrics {
  nodes: number;
  edges: number;
  components: number;
  scc: number;
  cyclic: number;
  branches: number;
  fanIn: number;
  fanOut: number;
  rank: number;
}

export interface ProtocolMetrics extends GraphMetrics {
  unreachable: string[];
  deadEnds: string[];
}

export interface Analysis {
  diagnostics: Diagnostic[];
  focus?: FocusReport;
  usage?: ComputeUsage;
  transitionOutcomes?: TransitionOutcome[];
  recoveryPlans?: RecoveryPlanResult[];
  data: MultiDirectedGraph;
  behavior: MultiDirectedGraph;
  metrics: {
    structural: GraphMetrics | null;
    data: GraphMetrics;
    behavior: GraphMetrics;
    protocols: Record<string, ProtocolMetrics>;
  };
}

const appliedLimits = new WeakMap<Analysis, ComputeLimits>();
export const limitsOfAnalysis = (analysis: Analysis) => appliedLimits.get(analysis);

interface Protocol {
  rule: Rule;
  graph: MultiDirectedGraph;
  terminal: Set<string>;
}
type OrderEdge = { r: Rule; a: string; b: string; code: string };
type OrderQuery = (first: string, second: string) => boolean;
type Attributes = Record<string, unknown>;

const annotation = ['requires', 'ensures', 'invariant'];
const optionSchema = new Map<string, [number, ...string[]]>([
  ['protocol', [2, 'terminal', 'instances']], ['transition', [3, 'when']],
  ['stateFlow', [0, 'mode', 'state', 'value', 'key', 'when']],
  ['call', [2, 'after', 'on', 'count', 'always', 'when', 'forEach', 'parameter',
    'sequence', 'key', 'stopOn', 'pauseOn', 'observed']],
  ['inputFlow', [3, 'field', 'targetField', 'each', 'when']], ['returnFlow', [3, 'field', 'targetField', 'index', 'when']],
  ['flow', [4, 'field', 'targetField', 'when']], ['derive', [5, 'field', 'when']],
]);
const flags = new Set(['async', 'cancellable', 'idempotent']);
const effect = new Set(['reads', 'writes', 'creates', 'invalidates', 'consumes', 'emits', 'handles', 'trigger']);
const relations = new Set(['waitsFor', 'finally', 'compensates', 'forbids']);
const isPositive = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
const key = (owner: string, site: string) => owner + '#' + site;
const parent = (name: string) => name.slice(0, name.lastIndexOf('.'));
function list<T>(index: Map<string, T[]>, id: string, value: T) {
  const rows = index.get(id);
  if (rows) rows.push(value);
  else index.set(id, [value]);
}
function connect(graph: MultiDirectedGraph, x: string, kind: string, y: string, rule?: Rule, details: Attributes = {}, outcome?: string) {
  const edge = { kind, ...details };
  if (rule) Object.assign(edge, { rule: rule.id, owner: rule.owner, source: rule.source });
  const key = [x, kind, y, rule?.id];
  if (outcome !== undefined) key.push(outcome);
  graph.mergeDirectedEdgeWithKey(JSON.stringify(key), x, y, edge);
}

/** Итеративный обход Коса́райю. Параллельные дуги учитываются в степени и ранге. */
export function graphMetrics(source: MultiDirectedGraph): GraphMetrics {
  const graph = traversalGraph(source), nodes = graph.nodes(), seen = new Set<string>();
  let components = 0, scc = 0, cyclic = 0, branches = 0, fanIn = 0, fanOut = 0;
  for (const x of nodes) {
    fanIn = Math.max(fanIn, graph.inDegree(x));
    fanOut = Math.max(fanOut, graph.outDegree(x));
    if (graph.outDegree(x) > 1) branches++;
    if (seen.has(x)) continue;
    components++;
    seen.add(x);
    const stack = [x];
    while (stack.length) graph.forEachNeighbor(stack.pop()!, child => {
      if (seen.has(child)) return;
      seen.add(child);
      stack.push(child);
    });
  }
  seen.clear();
  for (const group of componentsOf<string>(graph, nodes)) {
    scc++;
    if (group.length > 1 || graph.hasDirectedEdge(group[0], group[0])) cyclic++;
  }
  return { nodes: graph.order, edges: graph.size, components, scc, cyclic, branches, fanIn, fanOut,
    rank: graph.size - graph.order + components };
}

// Компоненты уже расположены топологически. На цепочке одного интервала
// достаточно для ответа о порядке любых двух шагов. Ветвления с разрывами
// проверяем обходом только тех компонент, где цель ещё достижима.
function orderIndex(graph: DirectedGraph, parts: string[][], rank: Map<string, number>): OrderQuery {
  interface Component { index: number; through: number; last: number; next: Component[] }
  const nodes: Component[] = parts.map((_, i) => ({ index: i, through: i, last: i, next: [] }));
  for (let i = nodes.length - 1; i >= 0; i--) {
    const node = nodes[i];
    for (const step of parts[i]) graph.forEachOutNeighbor(step, to => {
      const child = nodes[rank.get(to)!];
      if (child === node) return;
      node.next.push(child);
      if (child.index === i + 1) node.through = child.through;
      node.last = Math.max(node.last, child.last);
    });
  }
  return (a, b) => {
    const start = rank.get(a), target = rank.get(b);
    const root = start === undefined ? undefined : nodes[start];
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

function argumentBounds(op: Operation | undefined, types: Map<string, SpecType>) {
  const constraints: unknown[] = [];
  if (!op) return constraints;
  for (const p of op.parameters) {
    const path = { path: 'arg.' + p.name };
    const seen = new Set<string>();
    function bounds(schema?: Constraints) {
      for (const [k, rel] of [['minValue', 'ge'], ['minValueExclusive', 'gt'], ['maxValue', 'le'], ['maxValueExclusive', 'lt']] as const) {
        if (schema?.[k] !== undefined) constraints.push({ [rel]: [path, schema[k]] });
        if (schema?.exactBounds?.[k] !== undefined) constraints.push({ [rel]: [path, { integer: schema.exactBounds[k] }] });
      }
    }
    bounds(p);
    for (let id: string | undefined = p.type; id && !seen.has(id); id = types.get(id)?.base) {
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

function snapshot(member: string) {
  const keys = member.split('.');
  const tail = keys.pop()!;
  return keys.reduceRight<unknown>((value, part) => ({ [part]: value }), tail);
}

// Не делаем предположений о других протоколах этой же операции.
function stateCondition(rule: Rule) {
  const expr = predicate(rule);
  if (expr === undefined) return;
  const condition = withRule(rule.id, () => prepareCondition(expr));
  const protocol = condition?.paths.find(p => p.startsWith('state.'))?.slice('state.'.length);
  if (!condition || !protocol || condition.paths.some(p =>
    /^(old|new|state)(\.|$)/.test(p) && p.slice(p.indexOf('.') + 1) !== protocol)) return;
  return { rule, protocol, test: condition.test };
}

function stateConflicts(annotations: ReadonlyMap<string, Rule[]>) {
  type Condition = NonNullable<ReturnType<typeof stateCondition>>;
  const index = new Map<string, Map<string, Condition[]>>();
  return function contradictsState(rule: Rule) {
    const [from, to] = rule.args, protocol = parent(from);
    let byProtocol = index.get(rule.owner);
    if (!byProtocol) {
      index.set(rule.owner, byProtocol = new Map());
      for (const annotation of annotations.get(rule.owner)!) {
        const condition = stateCondition(annotation);
        if (condition) list(byProtocol, condition.protocol, condition);
      }
    }
    const old = snapshot(from), after = snapshot(to);
    const conflicts = ({ rule: { kind }, test }: Condition) =>
      kind !== 'ensures' && test({ old, state: old }) === false ||
      (kind === 'ensures' || kind === 'invariant') && test({ old, new: after, state: after }) === false;
    const first = byProtocol.get(protocol)?.find(conflicts);
    if (first) return first.rule;
    // Охрана принадлежит только данному переходу и проверяется последней.
    const guard = stateCondition(rule);
    if (guard?.protocol === protocol && conflicts(guard)) return rule;
  };
}

export function analyzeSpec(ir: Spec, input?: AnalysisFocus): Analysis {
  if (input) progressGroup('отбор зависимостей')?.(0, ir.operations.find(op => op.id === input.operation)?.id,
    input.state, input.rule);
  const focus = input === undefined ? undefined : planFocus(ir, input);
  const limits = currentLimits();
  const { value, usage } = measureComputation(() => {
    const result = analyzeSelectedSpec(ir, focus);
    if (focus) {
      const dependencies = new Set(focus.report.dependencies.rules);
      focus.report.dependencyErrors = [...new Set(result.diagnostics.flatMap(diagnostic =>
        diagnostic.severity === 'error' && diagnostic.rule && dependencies.has(diagnostic.rule) ? [diagnostic.rule] : []))];
      result.focus = focus.report;
    }
    return result;
  });
  const analysis = { ...value, usage };
  appliedLimits.set(analysis, limits);
  return analysis;
}

function analyzeSelectedSpec(ir: Spec, focus?: ReturnType<typeof planFocus>): Analysis {
  progressGroup('подготовка статического анализа')?.(0);
  const rulesToCheck = focus?.rules ?? ir.rules;
  const ruleSignature = ruleSignatures(), receivers = receiverRules(rulesToCheck);
  const invalidReceivers = new Set<string>();
  const behavior = contractGraph(), data = contractGraph();
  const snapshots = new Map<string, Rule>(), snapshotScopes = new Map<string, string | undefined>();
  const diagnostics: Diagnostic[] = [], protocols = new Map<string, Protocol>();
  const protocolMetrics = new Map<string, ProtocolMetrics>(), calls = new Map<string, Rule>();
  const transitions = new Map<string, Rule[]>(), rulesByOwner = new Map<string, Rule[]>();
  const declaredTransitions = new Map<string, Rule[]>(), outcomeDeclarations = new Map<string, Rule[]>();
  const precedences = new Map<string, DirectedGraph>(), signatures = new Set<number>();
  const ops = new Map(ir.operations.map(op => [op.id, op]));
  const index = typeIndex(ir);
  const { types, accepts, known, mismatch, properties, flowTypes } = index;
  const report: ReportRule = (r, code, message, severity = 'error', { expressionPath, ...details } = {}) => {
    const origin = expressionPath === undefined ? undefined : conditionOrigin(ir.conditionSources, r, expressionPath);
    diagnostics.push({
      ...(severity === 'error' && behavioralRule(r) && { id: 'rule-error:' + (diagnostics.length + 1) }),
      ...details, severity, code, message: r.owner + ' — ' + message, owner: r.owner, rule: r.id, source: r.source,
      ...(origin && { conditionOrigin: origin }),
    });
  };
  const missingOwners = new Map<Rule, SkipPath>();
  const returnDestination = returnDestinations(report);
  const argumentDestination = argumentDestinations(report);
  function unknownOwner(rule: Rule, message: string) {
    const id = 'rule.owner:' + (missingOwners.size + 1), uncheckedPaths: UncheckedPath[] = [];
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
  function checkScope(r: Rule, type: string, code: string, owner = r.owner, defer = report, expressionPath?: string) {
    if (typeof type === 'string' && receivers.get(owner)?.args[0] === type) return true;
    const inputs = ops.get(owner)?.parameters.filter(p => p.type === type) ?? [];
    if (inputs.length === 1 && !inputs[0].optional) return true;
    defer(r, code, 'Нужен получатель или один обязательный параметр типа ' + type, 'error', { expressionPath });
    return false;
  }
  const put = (g: MultiDirectedGraph, id: string, kind: string, attrs: Attributes = {}) =>
    g.mergeNode(id, { kind, ...attrs });
  const pendingOrder = new Map<string, OrderEdge[]>(), orderQueries = new Map<string, OrderQuery>();
  const callSites = new Map<string, Map<string, Rule[]>>();
  const resources = { acquires: new Set<string>(), releases: new Set<string>() };
  for (const rule of focus?.resourceFacts ?? []) {
    if (rule.kind === 'acquires' || rule.kind === 'releases') resources[rule.kind].add(rule.args[0]);
  }
  const sitesOf = (owner: string, callee: string) => callSites.get(owner)?.get(callee) ?? [];
  function* mappers(owner: string, via: string, from: string, to: string): Generator<string> {
    for (const call of sitesOf(owner, via)) {
      const site: string = call.args[0];
      if (site !== from && site !== to) yield site;
    }
  }
  const orderEdge = (r: Rule, a: string, b: string, code: string) => {
    const graph = precedences.get(r.owner);
    if (!graph || !graph.hasNode(a) || !graph.hasNode(b)) return;
    graph.mergeDirectedEdge(a, b);
    list(pendingOrder, r.owner, { r, a, b, code });
  };
  // Одно свидетельство на циклическую компоненту за фазу. Последнее
  // добавленное внутри неё ребро уже имеет обратный путь по остальным.
  const checkOrder = () => {
    const progress = progressGroup('порядок вызовов', 'операций', pendingOrder.size);
    let completed = 0;
    for (const [owner, added] of pendingOrder) {
      progress?.(completed++, ops.has(owner) ? owner : undefined);
      const membership = new Map<string, number>(), witnesses = new Map<number, OrderEdge>();
      const graph = precedences.get(owner)!, parts = strongComponents(graph);
      for (const [i, part] of parts.entries()) {
        for (const name of part) membership.set(name, i);
      }
      if (rulesByOwner.get(owner)!.some(r => r.kind === 'parallel' || r.kind === 'derive')) {
        orderQueries.set(owner, orderIndex(graph, parts, membership));
      }
      for (const edge of added) {
        const from = membership.get(edge.a)!;
        if (from === membership.get(edge.b)) witnesses.set(from, edge);
      }
      for (const { r, a, b, code } of witnesses.values()) {
        report(r, code, 'Циклический порядок ' + a + ' → ' + b);
      }
    }
    pendingOrder.clear();
  };

  const operationsProgress = progressGroup('регистрация операций', 'операций', ir.operations.length);
  let operationsProcessed = 0;
  for (const op of ir.operations) {
    operationsProgress?.(operationsProcessed++, op.id);
    if (focus && !focus.operations.has(op.id)) continue;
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

  const declarationsProgress = progressGroup('регистрация правил', 'правил', rulesToCheck.length);
  let declarationsProcessed = 0;
  for (const r of rulesToCheck) {
    declarationsProgress?.(declarationsProcessed++, ops.has(r.owner) ? r.owner : undefined, undefined, r.id);
    const { owner, kind, args } = r, [a, b, c] = args;
    list(rulesByOwner, owner, r);
    if (kind === 'acquires' || kind === 'releases') resources[kind].add(a);
    // У прямого вызова API ограничение глубины ещё не проверено. Не
    // разворачиваем ошибочное условие для сравнения дубликатов. Ниже
    // обычная проверка условия укажет путь и причину отказа.
    const expression = timingPolicy(kind) ? a : predicate(r);
    if (kind !== 'recoveryPlan' && (!expression || typeof expression !== 'object' ||
      !withRule(r.id, () => validateExpression(expression)).length)) {
      const signature = ruleSignature(r);
      if (signature !== undefined) {
        if (signatures.has(signature)) report(r, 'rule.duplicate', 'Повтор правила ' + kind);
        signatures.add(signature);
      }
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
      const { terminal = [] } = c ?? {};
      if (!Array.isArray(terminal) || terminal.some(x => !members.has(x)) || new Set(terminal).size !== terminal.length) {
        report(r, 'protocol.terminal', 'Некорректный список конечных состояний');
      }
      const graph = contractGraph();
      const endings = new Set<string>(Array.isArray(terminal) ? terminal : []);
      protocols.set(owner, { rule: r, graph, terminal: endings });
      for (const state of members) {
        const attrs = { protocol: owner, initial: state === a, terminal: endings.has(state),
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
    if (kind === 'receiver') {
      if (receivers.get(owner) !== r) {
        report(r, 'receiver.duplicate', 'Допустим один получатель операции');
        invalidReceivers.add(owner);
      }
      if (args.length !== 1 || !index.scalar(a)) {
        report(r, 'receiver.type', 'Нужен скалярный тип ключа получателя');
        invalidReceivers.add(owner);
      } else if (ops.has(owner) && receivers.get(owner) === r) {
        for (const graph of [behavior, data]) graph.setNodeAttribute(owner, 'receiverType', a);
      }
      continue;
    }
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
      list(callSites.get(owner)!, b, r);
      if (!precedences.has(owner)) precedences.set(owner, prepareGraph(new DirectedGraph()));
      precedences.get(owner)!.mergeNode(a);
      for (const g of [data, behavior]) put(g, id, 'CallSite', { step: a, operation: b, owner, source: r.source });
      connect(behavior, owner, 'call', id, r, { options: c, callee: b });
      connect(behavior, id, 'invokes', b, r);
    }
  }

  if (snapshots.size && [...protocols.keys()].some(n => n === 'data' || n.startsWith('data.'))) {
    for (const r of snapshots.values()) report(r, 'snapshot.name', 'Путь data уже занят протоколом');
  }
  const { base, checkPath } = pathAnalysis(index, {
    ops, protocols, snapshots, call: (owner, name) => calls.get(key(owner, name)), report,
  });

  function iteration(rule: Rule) {
    const { owner } = rule;
    const snapshot = snapshots.get(owner);
    checkIteration(rule, {
      ops, lookup: name => calls.get(key(owner, name)), snapshot, types, properties, base, accepts, mismatch,
      memberValue: index.memberValue, report,
      skipPath: missingOwners.get(rule),
      link({ origin, path, name, operation, results }, { parameter, site, ...details }) {
        if (origin !== undefined) {
          if (path) {
            if (!data.hasNode(origin)) put(data, origin, 'Path', { path, source: rule.source });
            connect(data, snapshot!.id, 'snapshotValue', origin, rule);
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

  function inspectCondition(r: Rule, expr: unknown, policy = false) {
    const events = new Set<string>(), pathOwners = new Map<string, Set<string>>();
    const checkedScopes = new Map<string, Set<string>>();
    const pending: Parameters<ReportRule>[] = [];
    const defer: ReportRule = (...args) => { pending.push(args); };
    function requireStateKey(owner: string, name: string, entryPath?: string) {
      const definition = protocols.get(name)?.rule;
      if (definition?.args[2]?.instances !== true || entryPath === undefined && !receivers.has(owner)) return;
      if (!checkedScopes.has(owner)) checkedScopes.set(owner, new Set());
      const checked = checkedScopes.get(owner)!;
      if (checked.has(name)) return;
      checked.add(name);
      checkScope(r, definition.args[1], entryPath === undefined ? 'protocol.scope' : 'condition.path', owner, defer, entryPath);
    }
    const options: ExpressionOptions = useInspectionSchema({
      valueOnly: !!r.subject,
      variantPath: true,
      skipPath: missingOwners.get(r),
      resolvePath(path, mode, selector, outcome, guards, event = r.owner, expressionPath) {
        if (mode === undefined) {
          if (!pathOwners.has(path)) pathOwners.set(path, new Set());
          pathOwners.get(path)!.add(event);
          const [root, ...parts] = (selector ?? path).split('.');
          if (root === 'state' || root === 'old' || root === 'new') {
            requireStateKey(event, parts.join('.'));
          }
        }
        return checkPath(r, path, mode, selector, outcome, guards, event, expressionPath, defer);
      },
      validState(name, event, temporal, op, expressionPath) {
        const protocol = parent(name);
        const valid = protocols.get(protocol)?.graph.hasNode(name);
        if (valid && (event || !temporal)) {
          const owner = event ?? r.owner;
          if (op === 'inStateAtEntry') {
            requireStateKey(owner, protocol, expressionPath);
            const path = stateReadPath(op, name);
            if (!pathOwners.has(path)) pathOwners.set(path, new Set());
            pathOwners.get(path)!.add(owner);
          } else {
            requireStateKey(owner, protocol);
          }
        }
        return valid;
      },
      validEvent(name) {
        if (!ops.has(name)) return false;
        events.add(name);
        return true;
      },
      validType: name => ['number', 'array', 'object'].includes(name) || !!known(name),
    }, () => pending.length);
    return withRule(r.id, () => {
      const validation = policy ? [] : validateCondition(expr, options);
      const issues = policy || validation.length || pending.length || missingOwners.has(r)
        ? validation : analyzeCheckedCondition(expr);
      const paths = policy ? checkTiming(r, options, defer) : conditionPaths(expr);
      const valid = !issues.length && !pending.length && !missingOwners.has(r);
      const contradictory = issues.some(issue => issue.code === 'condition.contradiction');
      return { issues, pending, paths, events, pathOwners, valid, contradictory };
    });
  }
  // Аннотации и охраны вызовов могут потребоваться до обработки их правила.
  // Диагностики самого предиката публикуем в порядке обработки правил.
  const checkedPredicates = new Map<Rule, ReturnType<typeof inspectCondition>>();
  function inspectPredicate(r: Rule, expr: unknown) {
    let checked = checkedPredicates.get(r);
    if (!checked) {
      checked = inspectCondition(r, expr);
      checkedPredicates.set(r, checked);
    }
    return checked;
  }
  function groupIssue(r: Rule, operands: readonly unknown[]) {
    if (operands.length < 2) return;
    return withRule(r.id, () => conditionGroupIssue(operands));
  }
  function reportGroupLimit(r: Rule, gap: ReturnType<typeof groupIssue>, context: string, otherRule?: string) {
    if (gap?.conditionLimit) report(r, gap.code, context + ' — ' + gap.message, 'error', {
      conditionLimit: gap.conditionLimit, ...(otherRule !== undefined && { otherRule }),
    });
  }
  function checkGroup(r: Rule, operands: readonly unknown[], context: string, otherRule?: string) {
    const gap = groupIssue(r, operands);
    reportGroupLimit(r, gap, context, otherRule);
    return gap;
  }

  const contextByOwner = new Map<string, unknown[]>(), annotations = new Map<string, Rule[]>();
  const callContexts = new Map<Rule, ReturnType<typeof groupIssue>>();
  function callContextIssue(r: Rule, guard: unknown) {
    const clauses = contextByOwner.get(r.owner);
    if (!clauses?.length) return;
    if (!callContexts.has(r)) {
      callContexts.set(r, groupIssue(r, [...clauses, guard]));
    }
    return callContexts.get(r);
  }
  const validAnnotations = new Map<string, Rule[]>();
  const invalidAnnotations = new Map<string, Rule[]>(), contradictoryAnnotations = new Map<string, Rule[]>();
  const annotationProtocols = new Map<Rule, Set<string>>();
  const contradictsState = stateConflicts(validAnnotations);
  const impossible = new Set<string>();
  const annotationsProgress = progressGroup('условия и инварианты владельцев', 'групп', rulesByOwner.size);
  let annotationsProcessed = 0;
  for (const [owner, rules] of rulesByOwner) {
    const operation = ops.has(owner) ? owner : undefined;
    annotationsProgress?.(annotationsProcessed, operation, undefined, rules[0]?.id);
    const snapshot = snapshots.get(owner);
    checkSequences(rules, {
      index, ops, lookup: name => calls.get(key(owner, name)), snapshot, report,
      link(rule, operation, path, results) {
        const [site, , { sequence: plan, key: command, observed, after }] = rule.args;
        const to = key(owner, site);
        const from = path.name === undefined ? owner + '::parameters.' + path.parameter : key(owner, path.name);
        if (path.name !== undefined) {
          const source = calls.get(from)!.args[1];
          for (const result of results) connect(data, source + '::result:' + result, 'produces', from, rule);
          if (after !== path.name) orderEdge(rule, path.name, site, 'call.cycle');
          connect(behavior, from, 'precedes', to, rule, { sequence: plan });
        }
        const details = { site, plan, key: command };
        if (!operation.parameters.length) connect(data, from, 'sequence', to, rule, details);
        for (const { name } of operation.parameters) {
          const parameter = operation.id + '::parameters.' + name;
          const field = [...path.fields, '*', 'args', name].join('.');
          connect(data, from, 'sequence', parameter, rule, { ...details, parameter, field });
          connect(data, to, 'supplies', parameter, rule);
        }
        if (observed) {
          const target = owner + '::' + observed;
          if (!data.hasNode(target)) put(data, target, 'Path', { path: observed, source: rule.source });
          connect(data, snapshot!.id, 'snapshotValue', target, rule);
          connect(data, to, 'observed', target, rule, details);
        }
      },
    });
    const declared = rules.filter(r => annotation.includes(r.kind));
    annotations.set(owner, declared);
    const checked: { rule: Rule; expr: unknown }[] = [];
    const subjectInvariants = new Map<string, typeof checked>();
    for (const rule of declared) {
      annotationsProgress?.(annotationsProcessed, operation, rule.subject?.name, rule.id);
      const expr = predicate(rule);
      if (expr === undefined || missingOwners.has(rule)) continue;
      const { valid, contradictory } = inspectPredicate(rule, expr);
      if (rule.subject) {
        const { kind, model, name, type } = rule.subject;
        if (valid && rule.kind === 'invariant') list(subjectInvariants, JSON.stringify([kind, model, name, type]), { rule, expr });
        continue;
      }
      if (valid) checked.push({ rule, expr });
      else if (contradictory && rule.kind !== 'ensures') impossible.add(owner);
    }
    for (const group of subjectInvariants.values()) {
      const anchor = group[0].rule;
      const gap = checkGroup(anchor, group.map(({ expr }) => expr), 'Инварианты одного значения');
      if (gap?.code === 'condition.contradiction') report(anchor, gap.code, gap.message);
    }
    validAnnotations.set(owner, checked.map(({ rule }) => rule));
    const required = checked.filter(({ rule }) => rule.kind !== 'ensures');
    const clauses = [...argumentBounds(ops.get(owner), types), ...required.map(({ expr }) => expr)];
    contextByOwner.set(owner, clauses);
    if (required.length) {
      const anchor = required[0].rule;
      const gap = checkGroup(anchor, clauses, 'Предусловия, инварианты и ограничения параметров');
      if (gap?.code === 'condition.contradiction') {
        report(anchor, gap.code, gap.message);
        impossible.add(owner);
        for (const { rule } of required) list(contradictoryAnnotations, owner, rule);
      }
    }
    const post = checked.filter(({ rule }) => rule.kind !== 'requires');
    if (post.length > 1) {
      const anchor = post[0].rule;
      const gap = checkGroup(anchor, post.map(({ expr }) => expr), 'Постусловия и инварианты');
      if (gap?.code === 'condition.contradiction') {
        report(anchor, gap.code, gap.message);
        for (const { rule } of post) list(contradictoryAnnotations, owner, rule);
      }
    }
    annotationsProcessed++;
  }
  const rulesProgress = progressGroup('условия и связи правил', 'правил', rulesToCheck.length);
  let rulesProcessed = 0;
  for (const r of rulesToCheck) {
    rulesProgress?.(rulesProcessed++, ops.has(r.owner) ? r.owner : undefined, r.subject?.name, r.id);
    const { owner, kind, args } = r, [a, b, c, d] = args;
    if (kind === 'protocol' || kind === 'snapshot' || kind === 'receiver' || kind === 'recoveryPlan') continue;
    if (kind === 'outcome') {
      const declaration = outcomePolicy(r);
      if (!declaration) {
        report(r, 'outcome.declaration', 'Укажите состояние, исход и значение allowed либо forbidden');
        continue;
      }
      const { state, outcome, mode } = declaration, name = parent(state), protocol = protocols.get(name);
      const before = diagnostics.length;
      if (!protocol?.graph.hasNode(state)) report(r, 'outcome.state', 'Неизвестное состояние ' + state);
      if (!ops.get(owner)?.returns.includes(outcome)) report(r, 'outcome.type', 'Отсутствует исход ' + outcome);
      if (mode === 'allowed' && protocol?.terminal.has(state)) {
        report(r, 'outcome.state', 'Исход разрешён в конечном состоянии ' + state);
      }
      if (protocol?.rule.args[2]?.instances) checkScope(r, protocol.rule.args[1], 'protocol.scope');
      if (diagnostics.length === before) {
        list(outcomeDeclarations, key(owner, state), r);
        connect(behavior, owner, 'outcome', state, r, { outcome, mode });
      }
      continue;
    }
    const policy = timingPolicy(kind);
    const expr = policy ? a : predicate(r);
    let valid = !impossible.has(owner);
    if (expr !== undefined || policy) {
      const checked = annotation.includes(kind) || kind === 'call' ? inspectPredicate(r, expr)
        : inspectCondition(r, expr, policy);
      const { issues, pending, paths, events, pathOwners, contradictory } = checked;
      for (const args of pending) report(...args);
      if (annotation.includes(kind) && !r.subject) {
        const used = new Set<string>();
        for (const path of paths) {
          const name = /^(?:state|old|new)\.(.+)$/.exec(path)?.[1];
          if (name && protocols.has(name)) used.add(name);
        }
        if (used.size) annotationProtocols.set(r, used);
      }
      const clauses = contextByOwner.get(owner);
      valid &&= checked.valid;
      if (valid && ['transition', 'call', 'flow', 'derive', 'inputFlow', 'returnFlow', 'stateFlow'].includes(kind) && clauses?.length) {
        const gap = kind === 'call' ? callContextIssue(r, expr) : groupIssue(r, [...clauses, expr]);
        reportGroupLimit(r, gap, 'Охрана ' + kind + ' и предусловия операции');
        if (gap?.code === 'condition.contradiction') {
          report(r, gap.code, gap.message);
          valid = false;
        }
      }
      if (annotation.includes(kind) && !r.subject) {
        if (contradictory) list(contradictoryAnnotations, owner, r);
        else if (!checked.valid) list(invalidAnnotations, owner, r);
      }
      for (const { code, path, message, conditionLimit } of issues) {
        if (conditionLimit) report(r, code, message, 'error', { path, conditionLimit, expressionPath: conditionLimit.path });
        else report(r, code, path + ' ' + message, 'error', { expressionPath: path });
      }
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
      for (const path of paths) for (const source of pathOwners.get(path) ?? [owner]) {
        const id = source + '::' + (path.startsWith('arg.') ? 'parameters.' + path.slice(4) : path);
        if (!data.hasNode(id)) put(data, id, 'Path', { path, source: r.source });
        if (snapshots.has(source) && /^(old|new)\.data(\.|$)/.test(path)) {
          connect(data, snapshots.get(source)!.id, 'snapshotValue', id, r);
        }
        connect(data, id, 'operand', r.id, r);
      }
    }
    if (policy || annotation.includes(kind) || kind === 'stateFlow') continue;
    if (kind === 'transition') {
      const protocol = protocols.get(parent(a));
      if (!protocol || !protocol.graph.hasNode(a) || !protocol.graph.hasNode(b)) {
        report(r, 'transition.protocol', 'Переход между разными или незаданными протоколами ' + a + ' → ' + b);
        continue;
      }
      if (protocol.rule.args[2]?.instances) {
        const scope = protocol.rule.args[1];
        if (!checkScope(r, scope, 'protocol.scope')) valid = false;
        if (snapshots.has(owner) && snapshots.get(owner)!.args[1] !== scope) {
          report(r, 'snapshot.scope', 'Ключ снимка должен совпадать с ключом ' + parent(a));
          valid = false;
        }
      }
      if (protocol.terminal.has(a)) report(r, 'transition.terminal', 'Переход из конечного состояния ' + a);
      if (!ops.get(owner)?.returns.includes(c)) {
        report(r, 'transition.outcome', 'Отсутствует исход ' + c);
        valid = false;
      } else list(declaredTransitions, key(owner, a), r);
      const conflict = valid && contradictsState(r);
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
      if (c?.sequence === undefined && (c?.forEach !== undefined || c?.parameter !== undefined)) iteration(r);
      if (count !== undefined && !isPositive(count)) report(r, 'call.count', 'count должен быть целым положительным числом');
      if (always !== undefined && typeof always !== 'boolean') report(r, 'rule.option', 'always должен быть логическим');
      const outcome = typeof on === 'string' || typeof on === 'boolean';
      if (on !== undefined && !outcome) report(r, 'call.on', 'В on нужен исход шага');
      else if (on !== undefined && (always || !after)) report(r, 'call.on', 'on требует after и несовместим с always');
      if (after !== undefined) {
        if (typeof after !== 'string') {
          report(r, 'call.after', 'В after нужен один предшествующий шаг');
          continue;
        }
        const before = calls.get(key(owner, after));
        if (!before) report(r, 'call.after', 'Неизвестный предшествующий шаг ' + after);
        else {
          if (outcome && !ops.get(before.args[1])?.returns.some(type => acceptsOutcome(on, type))) {
            report(r, 'call.on', 'Нет исхода ' + on + ' у ' + after);
          }
          orderEdge(r, after, a, 'call.cycle');
          connect(behavior, key(owner, after), 'precedes', key(owner, a), r, { on, always });
        }
      }
      continue;
    }
    if (parentFlow(kind)) {
      checkParentFlow(r, {
        ops, lookup: name => calls.get(key(owner, name)), flowTypes, targetTypes: index.targetTypes, accepts, report,
        link(name, details) {
          const site = key(owner, name), input = kind === 'inputFlow';
          const attach = () => {
            const fromSite = input ? owner : site, toSite = input ? site : owner;
            connect(behavior, fromSite, kind, toSite, r, { ...(details.targetField !== undefined && { targetField: details.targetField }),
              ...(dynamicReturnIndex(details.index) && { index: details.index }) });
            if (input) connect(data, site, 'supplies', details.target, r,
              { ...(details.targetField !== undefined && { targetField: details.targetField }) });
            else connect(data, details.origin, 'produces', site, r);
            connect(data, input ? details.origin : site, kind, input ? site : details.target, r,
              { ...details, fromSite, toSite });
          };
          if (input) argumentDestination.add(r, name, details.target, details.targetField, attach);
          else if (returnDestination(r, details.targetField)) attach();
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
      if (kind === 'forbids' && valid && !missingOwners.has(r)) {
        for (const call of sitesOf(owner, a)) {
          const guard = predicate(call);
          if (guard !== undefined && (!inspectPredicate(call, guard).valid || callContextIssue(call, guard))) continue;
          const gap = checkGroup(r, [expr, guard].filter(part => part !== undefined),
            'Запрет вызова ' + a + ' и охрана шага ' + call.args[0], call.id);
          if (!gap) {
            report(r, 'call.forbidden', 'Операция ' + a + ' вызывается и запрещена',
              expr === undefined || equal(expr, guard ?? true) ? 'error' : 'warning');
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

  const stateRules = rulesToCheck.filter(rule => rule.kind === 'stateFlow');
  if (stateRules.length) {
    const invalidRules = new Set(diagnostics.filter(d => d.severity === 'error').map(d => d.rule));
    checkStateFlows(stateRules.filter(rule => !invalidRules.has(rule.id)), {
      index, ops, snapshots, receivers, call: (owner, site) => calls.get(key(owner, site)), report,
      link({ rule, flow, slot, snapshot, access, target }) {
        const owner = rule.owner, store = flow.mode === 'store';
        const kind = store ? 'stateFlowStore' : 'stateFlowClose';
        const endpoint = access.site === undefined ? owner : key(owner, access.site);
        for (const graph of [data, behavior]) {
          put(graph, slot, 'StateFlowSlot', { type: snapshot.args[0], field: flow.state.slice('old.data.'.length) });
        }
        const attrs = { key: flow.key, path: flow.value, state: flow.state, operation: target.id };
        connect(behavior, store ? endpoint : slot, kind, store ? slot : endpoint, rule, attrs);
        const value = owner + '::' + flow.value;
        put(data, value, 'Path', { path: flow.value, source: rule.source });
        connect(data, store ? endpoint : value, store ? 'produces' : 'supplies', store ? value : endpoint, rule);
        connect(data, store ? value : slot, kind, store ? slot : value, rule, attrs);
        connect(data, store ? slot : snapshot.id, 'stateFlowSnapshot', store ? snapshot.id : slot, rule, { state: flow.state });
        for (const path of flow.key) {
          const source = owner + '::' + path;
          const type = path === 'receiver' ? receivers.get(owner)?.args[0] : undefined;
          put(data, source, 'Path', { path, source: rule.source, ...(type && { type }) });
          connect(data, source, 'stateFlowKey', slot, rule);
        }
      },
    });
  }

  checkOrder();
  // После регистрации всех шагов и порядка проверяем происхождение и направление данных.
  const flowProgress = progressGroup('проверка происхождения данных', 'правил просмотрено', rulesToCheck.length);
  let flowProcessed = 0;
  const flowReturns = new Map<Operation, ReadonlySet<string>>();
  for (const r of rulesToCheck) {
    flowProgress?.(flowProcessed++, ops.has(r.owner) ? r.owner : undefined, undefined, r.id);
    const { owner, kind, args } = r;
    if (kind !== 'flow' && kind !== 'derive') continue;
    const [from, result, to, target] = args;
    const via = kind === 'derive' ? args[4] : undefined;
    const { field } = args[via ? 5 : 4] ?? {};
    const targetField = kind === 'flow' ? args[4]?.targetField : undefined;
    if (field !== undefined && typeof field !== 'string') {
      report(r, 'flow.field', 'В field нужен путь в виде строки');
      continue;
    }
    const producer = calls.get(key(owner, from)), consumer = calls.get(key(owner, to));
    if (!producer || !consumer || from === to) {
      report(r, 'flow.site', 'Нужны два разных шага одного вызова');
      continue;
    }
    const sourceOp = ops.get(producer.args[1]), targetOp = ops.get(consumer.args[1]);
    if (sourceOp && !flowReturns.has(sourceOp)) flowReturns.set(sourceOp, new Set(sourceOp.returns));
    const selection = sourceOp && flowOutcomes(index, r, flowReturns.get(sourceOp)!);
    if (!sourceOp || !selection) {
      report(r, 'flow.result', 'Шаг ' + from + ' не возвращает значение ' + result);
      continue;
    }
    const param = targetOp?.parameters.find(p => targetOp.id + '::parameters.' + p.name === target);
    if (!param) {
      report(r, 'flow.parameter', 'Параметр ' + target + ' не принадлежит операции ' + consumer.args[1]);
      continue;
    }
    const on = flowSelector(from, consumer);
    const wrongOutcome = !acceptsFlowOutcomes(on, selection.outcomes);
    if (wrongOutcome) {
      report(r, 'flow.outcome', 'Исход потока не соответствует условию запуска ' + to);
    }
    const provided = flowTypes(result, field);
    if (!provided) {
      report(r, 'flow.field', 'Неизвестный или необязательный путь результата ' + result + '.' + field);
      continue;
    }
    const targets = destinationTypes(index.targetTypes, param.type, targetField);
    if (!targets?.length) {
      report(r, 'flow.target-field', 'Неизвестный путь назначения ' + String(targetField) + ' в ' + param.type);
      continue;
    }
    if (!via && !provided.every(id => targets.every(type => accepts(type, id)))) {
      report(r, 'flow.type', 'Нельзя передать ' + provided.join(' | ') + ' в ' + target +
        (targetField === undefined ? ' типа ' + param.type : '.' + targetField + ' типа ' + targets.join(' | ')));
      continue;
    }
    let singleMapper: string | undefined;
    if (via) {
      const mapper = ops.get(via);
      const sites = mappers(owner, via, from, to), first = sites.next();
      if (first.done) report(r, 'flow.mapper', 'Нет отдельного шага для преобразования ' + via);
      else if (sites.next().done) singleMapper = first.value;
      const required = mapper?.parameters.filter(p => !p.optional);
      if (!mapper || required?.length !== 1 || !provided.every(id => accepts(required[0].type, id)) ||
          !mapper.returns.some(t => t !== 'void' && accepts(param.type, t))) {
        report(r, 'flow.via', 'Операция ' + via + ' не связывает ' + provided.join(' | ') + ' и ' + param.type);
      }
    }
    if (wrongOutcome) continue;
    argumentDestination.add(r, to, target, targetField, () => {
      orderEdge(r, from, to, 'flow.order');
      if (singleMapper !== undefined) {
        orderEdge(r, from, singleMapper, 'flow.order');
        orderEdge(r, singleMapper, to, 'flow.order');
      }
      for (const outcome of selection.outcomes) {
        const origin = sourceOp.id + '::result:' + outcome;
        connect(data, origin, 'produces', key(owner, from), r);
        const details = { origin, result: outcome, target, via, field, ...(targetField !== undefined && { targetField }),
          ...(selection.grouped && { conditional: true }) };
        connect(data, key(owner, from), kind, key(owner, to), r, details, selection.grouped ? outcome : undefined);
      }
      connect(data, key(owner, to), 'supplies', target, r, { ...(targetField !== undefined && { targetField }) });
      if (via) {
        connect(data, key(owner, from), 'transform', via, r);
        connect(data, via, 'transformed', key(owner, to), r);
      }
    }, selection.grouped ? { source: from, outcomes: selection.outcomes } : undefined);
  }

  argumentDestination.finish(rulesToCheck);
  checkOrder();
  const precedenceProgress = progressGroup('проверка последовательностей', 'групп', rulesByOwner.size);
  let precedenceProcessed = 0;
  for (const [owner, rules] of rulesByOwner) {
    precedenceProgress?.(precedenceProcessed++, ops.has(owner) ? owner : undefined, undefined, rules[0]?.id);
    const order = precedences.get(owner);
    const precedes: OrderQuery = orderQueries.get(owner) ?? ((a, b) => a === b && !!order?.hasNode(a));
    for (const r of rules) {
      if (r.kind === 'derive' && order) {
        const [from, , to, , via] = r.args;
        let rejected = 0, found = false;
        for (const candidate of mappers(owner, via, from, to)) {
          if (!precedes(candidate, from) && !precedes(to, candidate)) {
            found = true;
            break;
          }
          rejected++;
        }
        if (!found && rejected > 1) {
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
  const transitionOutcomes: TransitionOutcome[] = [];
  progressGroup('подготовка групп переходов')?.(0);
  const outcomeGroups = new Map<string, { owner: string; state: string; anchor: Rule; applicable: boolean }>();
  for (const rule of focus?.outcomeFacts ?? []) list(outcomeDeclarations, key(rule.owner, rule.args[0]), rule);
  function addOutcomeGroup(owner: string, state: string, anchor: Rule, applicable: boolean) {
    if (focus && !focus.checkOutcomeGroup(owner, state)) return;
    const group = key(owner, state), previous = outcomeGroups.get(group);
    if (!previous || applicable && !previous.applicable) outcomeGroups.set(group, { owner, state, anchor, applicable });
  }
  for (const [group, rules] of declaredTransitions) {
    if (transitions.has(group)) addOutcomeGroup(rules[0].owner, rules[0].args[0], transitions.get(group)![0], true);
  }
  for (const rules of outcomeDeclarations.values()) {
    const allowed = rules.find(r => outcomePolicy(r)?.mode === 'allowed');
    const first = allowed ?? rules[0];
    addOutcomeGroup(first.owner, first.args[0], first, !!allowed);
  }
  for (const [owner, rules] of annotations) {
    const invalid = new Set(invalidAnnotations.get(owner));
    for (const r of rules) {
      if (invalid.has(r)) continue;
      for (const state of requiredStates(r)) {
        const protocol = protocols.get(parent(state));
        if (!protocol?.graph.hasNode(state) || protocol.terminal.has(state)) continue;
        addOutcomeGroup(owner, state, r, true);
      }
    }
  }
  if (focus?.outcomeAnchor) {
    const { operation, state } = focus.report.scope;
    addOutcomeGroup(operation!, state!, focus.outcomeAnchor, true);
  }
  const booleans = new Map<string, Map<string, boolean>>();
  const assess = outcomeCheck(index, (rule, path, outcome) => {
    if (!booleans.has(rule.owner)) booleans.set(rule.owner, new Map());
    const cache = booleans.get(rule.owner)!, slot = path.startsWith('result') ? outcome + ':' + path : path;
    let answer = cache.get(slot);
    if (answer === undefined) {
      const types = checkPath(rule, path, 'probe', path, outcome);
      answer = Array.isArray(types) && types.length > 0 && types.every(type => resultBooleans(index, type));
      cache.set(slot, answer);
    }
    return answer;
  }, ir);
  const protocolStates = new Map([...protocols].map(([name, protocol]) => [name, protocol.graph.nodes()]));
  const groupCounts = new Map<string, number>();
  const relevantAnnotations = new Map<string, Map<string, { outcomes: Rule[]; entries: Rule[] }>>();
  for (const { owner } of outcomeGroups.values()) groupCounts.set(owner, (groupCounts.get(owner) ?? 0) + 1);
  const outcomeProgress = progressGroup('исходы и охраны переходов', 'групп', outcomeGroups.size);
  let outcomesProcessed = 0;
  for (const [group, { owner, state, anchor, applicable }] of outcomeGroups) {
    const operation = ops.get(owner);
    outcomeProgress?.(outcomesProcessed++, operation?.id, state, anchor.id);
    if (!operation) continue;
    const name = parent(state), rules = transitions.get(group) ?? [];
    if (!relevantAnnotations.has(owner)) relevantAnnotations.set(owner, new Map());
    const byProtocol = relevantAnnotations.get(owner)!;
    if (!byProtocol.has(name)) {
      const outcomes: Rule[] = [], entries: Rule[] = [];
      let requiresState = false;
      for (const rule of annotations.get(owner) ?? []) {
        const dependencies = annotationProtocols.get(rule);
        if (!dependencies || dependencies.size === 1 && dependencies.has(name)) outcomes.push(rule);
        if (rule.kind !== 'ensures') entries.push(rule);
        requiresState ||= rule.kind === 'requires' && !!dependencies?.has(name);
      }
      byProtocol.set(name, { outcomes, entries: requiresState && !(snapshots.has(owner) && /^data(?:\.|$)/.test(name)) ? entries : [] });
    }
    const { outcomes, entries } = byProtocol.get(name)!;
    const { rule, terminal } = protocols.get(name)!;
    const outcome = focus?.report.scope.outcome;
    const { rows, rejected } = assess({ operation, state, outcome, states: protocolStates.get(name)!, anchor, applicable,
      declarations: outcomeDeclarations.get(group) ?? [], annotations: outcomes,
      entryConditions: entries, entryProtocol: invalidReceivers.has(owner) ? undefined :
        { rule, terminal, snapshot: snapshots.get(owner), receiver: receivers.get(owner) },
      invalid: invalidAnnotations.get(owner) ?? [], contradictory: contradictoryAnnotations.get(owner) ?? [],
      transitions: rules, declaredTransitions: declaredTransitions.get(group) ?? [], report,
      limit: operation.returns.length * groupCounts.get(owner)! > 25_000 });
    for (const row of rows) transitionOutcomes.push(row);
    // Топология описывает объявленные дуги. Конфликт исхода учитывается
    // при проверке полноты и охран, а симуляция сверяет сам вызов.
    const required = (validAnnotations.get(owner) ?? []).filter(r => r.kind !== 'ensures').map(predicate);
    const invariants = new Map<string, unknown[]>();
    for (const p of operation?.parameters ?? []) {
      const rows = rulesByOwner.get(owner + '::parameters.' + p.name);
      if (rows) invariants.set(p.name, rows.filter(r => r.subject && r.kind === 'invariant').map(predicate));
    }
    checkTransitionGroup(rules.filter(rule => !rejected.has(rule) && (outcome === undefined || rule.args[2] === outcome)),
      report, operation, types, required, snapshot(state), mismatch, invariants);
  }
  const protocolProgress = progressGroup('метрики протоколов', 'протоколов просмотрено', protocols.size);
  let protocolsProcessed = 0;
  for (const [name, { rule, graph, terminal }] of protocols) {
    protocolProgress?.(protocolsProcessed++, undefined, name, rule.id);
    if (focus && focus.topology !== name) continue;
    const visited = reachable(graph, [rule.args[0]], 'out', 'skip');
    const unreachable: string[] = [], deadEnds: string[] = [];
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
  progressGroup('планы восстановления')?.(0);
  const recoveryRules = rulesToCheck.filter(rule => rule.kind === 'recoveryPlan');
  const recoveryPlans = recoveryRules.length ? checkRecoveryPlans(recoveryRules, {
    index, ops, snapshots, behavior, report, call: (owner, site) => calls.get(key(owner, site)),
    invalid: new Set(diagnostics.filter(d => d.severity === 'error').map(d => d.rule)),
  }) : undefined;
  progressGroup('метрики графов')?.(0);
  const metrics = {
    structural: !focus && ir.structural ? graphMetrics(ir.structural) : null,
    data: graphMetrics(data), behavior: graphMetrics(behavior), protocols: Object.fromEntries(protocolMetrics),
  };
  return { diagnostics, data, behavior, metrics, ...(transitionOutcomes.length && { transitionOutcomes }),
    ...(recoveryPlans && { recoveryPlans }) };
}
