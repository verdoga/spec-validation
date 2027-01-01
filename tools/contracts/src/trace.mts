import { contractGraph, prepareGraph } from './contract-graph.mjs';
import { evaluateCondition } from './conditions.mjs';
import { branchId, byMetric, hasBranches, outcomeId, predicate, type Hits } from './coverage.mjs';
import { typeIndex, type SelectFixtureSubtype, type TypeIndex } from './trace-types.mjs';
import { canonicalScenarioTypes, scenarioTypeResolver } from './scenario-type-aliases.mjs';
import { invariantIndex, valueInvariants } from './value-invariants.mjs';
import { fixtureLabel } from './named-fixtures.mjs';
import { verifyRelations } from './trace-relations.mjs';
import { registerCall, variables } from './trace-children.mjs';
import { argumentPort, argumentReference, argumentReferences, hasReturnReferences, returnEdges, returnReferences } from './trace-references.mjs';
import { fieldTemplate } from './field-bindings.mjs';
import { transferOrigin } from './trace-origin.mjs';
import { protocolIndex, traceState } from './trace-state.mjs';
import { snapshotEdges, violationTarget } from './trace-snapshots.mjs';
import { stateFlowOpenIssues } from './state-flow-assertion.mjs';
import { stateFlowEdges, stateFlowFailures, verifyStateFlows } from './state-flow-trace.mjs';
import { recoveryTrace } from './recovery-trace.mjs';
import { protocolOf } from './termination.mjs';
import { outcomePolicy } from './transition-outcomes.mjs';
import { orderCache, type EvaluationContext, type OrderCache } from './expression-time.mjs';
import { observeOccurrences } from './expression-run-dag.mjs';
import { evaluationThreshold, type ConditionEvaluation } from './expression-run.mjs';
import { observeTiming, timingEdges, timingFailures, timingPolicy, verifyTiming } from './timing.mjs';
import type { Numeric } from './exact.mjs';
import type { FixtureValue } from './fixture-values.mjs';
import type { Diagnostic, Operation, Parameter, Rule, Spec } from './model.mjs';
import type {
  AddEdge, Call, CallContext, CallStep, Comparisons, EvaluatedScenario, ExpectedResult, Hit, Metadata,
  Rejection, Replay, Scenario, ScenarioGraph, ScenarioResult, Signature, SimulationStatus, Step, Stop,
  TestRule, Trace, TransitionGroup, Unavailable, Values, VerifyValue,
} from './scenario-model.mjs';

type Runtime = ReturnType<typeof buildRuntime>;
type States = ReturnType<typeof traceState>;
type Fail = (code: string, message: string) => never;
type Copies = Map<Parameter, { type: string; value: FixtureValue }>;
interface Inputs {
  values: Values;
  index: TypeIndex;
  unavailable: Unavailable;
  awaitingResult: (name: string) => boolean;
  cache: WeakMap<object, Copies>;
}

const emptyHits = (): Hits => byMetric(() => []);

// Один узел условия может исполниться много раз внутри цикла или функции.
// Храним значения обеих сторон в пределах конкретного правила и вызова.
class ComparedValues extends Map<object, [Set<Numeric>, Set<Numeric>]> implements Comparisons {
  readonly occurrences = new Map<string, [Set<Numeric>, Set<Numeric>]>();

  constructor() {
    super();
    observeOccurrences(this, (path, expr, left, right) => {
      this.add(expr, left, right);
      let values = this.occurrences.get(path);
      if (!values) this.occurrences.set(path, values = [new Set(), new Set()]);
      values[0].add(left);
      values[1].add(right);
    });
  }

  add(expression: object, left: Numeric, right: Numeric) {
    let values = this.get(expression);
    if (!values) this.set(expression, values = [new Set(), new Set()]);
    values[0].add(left);
    values[1].add(right);
  }
}

export function comparedAt(comparisons: Trace['comparisons'], rule: string, expr: object, path?: string) {
  const values = comparisons.get(rule);
  return path === undefined ? values?.get(expr) : values instanceof ComparedValues ? values.occurrences.get(path) : undefined;
}

class SimulationFailure extends Error {
  readonly diagnostic: Diagnostic;
  readonly step: Step | ExpectedResult;

  constructor(diagnostic: Diagnostic, step: Step | ExpectedResult) {
    super(diagnostic.message);
    this.diagnostic = diagnostic;
    this.step = step;
  }
}

const rejectable = new Set([
  'PRECONDITION_FAILED', 'POSTCONDITION_FAILED', 'INVARIANT_FAILED',
  'TRANSITION_FORBIDDEN', 'CALL_FORBIDDEN', 'RESOURCE_REUSED', 'WAIT_REQUIRED',
  ...timingFailures, ...stateFlowFailures,
]);
const isLiteral = (type: string) => /^(?:true|false|null|-?\d+(?:\.\d+)?|".*")$/.test(type);

function params(step: CallStep, { fields, required }: Signature, { values, index, unavailable, awaitingResult, cache }: Inputs,
    stop: Fail, parent?: Call) {
  const arg: Record<string, unknown> = Object.create(null), metadata: Metadata = Object.create(null);
  for (const item of step.parameters) {
    if (Object.hasOwn(arg, item.name)) stop('INVALID_REFERENCE', 'Повтор аргумента ' + item.name);
    const field = fields.get(item.name);
    if (!field) stop('UNKNOWN_PARAMETER', 'Неизвестный параметр ' + item.name);
    const key = `arg.${item.name}` as const;
    let value = item.value, type = field.type;
    if (item.ref) {
      if (item.bindings?.length) stop('INVALID_REFERENCE', 'У аргумента одновременно прямая и вложенные ссылки');
      const record = argumentReference(item.ref, parent, values, index, stop, unavailable);
      if (record.error !== undefined) stop('INVALID_REFERENCE', record.error);
      const actual = index.referenceType(field.type, record);
      if (!actual) {
        stop('TYPE_MISMATCH', key + ' ожидает ' + field.type + ', передано ' + (record.alternatives?.join(' | ') ?? record.type));
      }
      type = actual;
      value = record.value;
      metadata[key] = { type, ...transferOrigin(record) };
    } else if (item.bindings?.length) {
      const expanded = fieldTemplate(value, item.bindings, type, index,
        ref => argumentReference(ref, parent, values, index, stop,
          (name, parent) => awaitingResult(name) || unavailable(name, parent)), stop);
      value = expanded.value;
      metadata[key] = { type, origins: expanded.origins };
    } else metadata[key] = { type };
    if (value !== undefined) {
      // Повторные ссылки на одни данные в рамках сценария. Ограничения
      // принадлежат конкретному параметру. Инварианты проверяем на каждом шаге.
      let copies: Copies | undefined;
      if (item.ref && value && typeof value === 'object') {
        if (!cache.has(value)) cache.set(value, new Map());
        copies = cache.get(value);
      }
      const cached = copies?.get(field);
      if (cached?.type === type) value = cached.value;
      else {
        const fixture = index.normalize(value, type, field, key);
        if (fixture.error !== undefined) stop('TYPE_MISMATCH', fixture.error);
        copies?.set(field, { type, value: fixture.value });
        value = fixture.value;
      }
    }
    arg[item.name] = value;
  }
  for (const p of required) {
    if (!Object.hasOwn(arg, p.name)) stop('MISSING_ARGUMENT', 'Не передан ' + p.name);
  }
  return { arg, metadata };
}

function addRule(groups: Map<string, Rule[]>, key: string, rule: Rule) {
  const group = groups.get(key);
  if (group) group.push(rule);
  else groups.set(key, [rule]);
}

function buildRuntime(ir: Spec, selectSubtype?: SelectFixtureSubtype) {
  const index = typeIndex(ir, selectSubtype);
  const byId = new Map(ir.operations.map(op => [op.id, op])), parameters = new Map<Operation, Signature>();
  const byOwner = new Map<string, Rule[]>(), timed = new Map<string, Rule[]>();
  const transitions = new Map<string, Map<string, TransitionGroup>>();
  for (const rule of ir.rules) {
    if (rule.kind === 'transition') {
      const { owner, args: [from] } = rule, name = protocolOf(from);
      if (!transitions.has(owner)) transitions.set(owner, new Map());
      const protocols = transitions.get(owner)!;
      if (!protocols.has(name)) protocols.set(name, { first: rule, states: new Map() });
      addRule(protocols.get(name)!.states, from, rule);
      continue;
    }
    addRule(byOwner, rule.owner, rule);
    if (timingPolicy(rule.kind)) addRule(timed, rule.owner, rule);
  }
  return { ir, index, byId, parameters, byOwner, timed, transitions,
    catalog: protocolIndex(ir), invariants: invariantIndex(ir, index) };
}

// Индексы живут один проход по набору. Сами сценарии, наблюдения, истории
// протоколов и индексы событий независимы даже при повторе того же сценария.
export function createSimulator(ir: Spec, selectSubtype?: SelectFixtureSubtype) {
  const runtime = buildRuntime(ir, selectSubtype);
  const resolveType = scenarioTypeResolver(ir, runtime.index.types);
  const canonical = (item: Scenario) => ir.typeAliases ? canonicalScenarioTypes(item, resolveType) : item;
  function run(item: Scenario): ScenarioResult<undefined>;
  function run<G extends ScenarioGraph | undefined>(item: Scenario, graph: G, observations?: Trace[],
    change?: Replay): ScenarioResult<G>;
  function run(item: Scenario, graph?: ScenarioGraph, observations?: Trace[], change?: Replay) {
    return execute(runtime, canonical(item), graph, observations, change);
  }
  function calls(item: Scenario, diagnostics?: Diagnostic[]) {
    const observations: Trace[] = [];
    if (item.status === 'passed' || item.status === 'negative') {
      const result = run(item, undefined, observations);
      if (diagnostics) diagnostics.push(...result.diagnostics.filter(d =>
        d.reason === 'evaluation-observations' || d.reason === 'evaluation-journal'));
    }
    return observations;
  }
  // Для разбора контрпримера нужны и шаги, выполненные до ошибки.
  // Обычная симуляция не выдаёт наблюдений по ошибочной трассе.
  function probe(item: Scenario) {
    const observations: Trace[] = [];
    const { scenario, diagnostics } = execute(runtime, canonical(item), undefined, observations, undefined, true);
    return { scenario, diagnostics, observations };
  }
  function observeResources(item: Scenario, resource: (rule: Rule, call: Call) => void) {
    return execute(runtime, canonical(item), undefined, undefined, undefined, false, resource);
  }
  return { run, calls, probe, observeResources, index: runtime.index };
}

function signatureOf(op: Operation, parameters: Map<Operation, Signature>) {
  let signature = parameters.get(op);
  if (!signature) {
    signature = {
      fields: new Map(op.parameters.map(p => [p.name, p])),
      required: op.parameters.filter(p => !p.optional), outcomes: new Set(op.returns),
    };
    parameters.set(op, signature);
  }
  return signature;
}

function prepare(runtime: Runtime, item: Scenario, stop: Stop, checkValue: VerifyValue, states: States,
    target?: CallStep, change?: Replay) {
  const { ir, index, byId, parameters, byOwner, timed } = runtime;
  const calls: Call[] = [], names = new Map<string, Call>(), values: Values = new Map();
  // Подмена затрагивает лишь правила владельца. Список общий для его вызовов.
  const owner = change?.rule.kind === 'transition' ? undefined : change?.rule.owner;
  let modified: Rule[] | undefined;
  const returns = returnReferences(item, calls, names, values, index, checkValue, stop);
  const inputs: Inputs = { values, index, unavailable: returns.unavailable,
    awaitingResult: returns.awaitingResult, cache: new WeakMap() };
  let time: number | undefined, latest: number | undefined;
  for (const step of item.steps) {
    const fail: Fail = (code, message) => stop(code, message, step);
    switch (step.action) {
      case 'snapshot':
      case 'state': {
        const parent = step.action === 'snapshot' ? returns.parents.get(step.alias)
          : step.initial ? undefined : calls.at(-1)?.step.parent;
        index.atSource(step.source, () => states.observe(step, values, names, returns.unavailable, parent));
        continue;
      }
      case 'time':
        if (latest !== undefined && latest > step.time) fail('TIME_REVERSED', 'Время убывает');
        latest = time = step.time;
        continue;
      case 'given': {
        if (step.fixture && step.fixture.file === undefined) fail('UNKNOWN_FIXTURE', 'Для загрузки используйте runScenarios');
        if (!index.known(step.type)) fail('UNKNOWN_TYPE', 'Неизвестный тип ' + step.type);
        const fixture = index.atSource(step.source, () => index.normalize(step.value, step.type, {}, step.alias));
        if (fixture.error !== undefined) stop('TYPE_MISMATCH', fixture.error, step, undefined, { path: fixture.path });
        index.atSource(step.source, () => checkValue(fixture.value, step.type, step.alias, step));
        values.set(step.alias, { type: step.type, value: fixture.value, origin: step.alias, position: values.size });
        continue;
      }
      case 'result': returns.confirm(step); continue;
      case 'timing': observeTiming(names.get(step.alias), step, stop); continue;
      case 'call': break;
      default: continue;
    }
    const op = byId.get(ir.operationAliases?.[step.op] ?? step.op);
    if (!op) fail('UNKNOWN_OPERATION', 'Неизвестная операция ' + step.op);
    const parent = step.parent === undefined ? undefined : names.get(step.parent);
    if (step.parent !== undefined && !parent) fail('UNKNOWN_PARENT', 'Нет вызывающего шага ' + step.parent);
    const binding = step.site === undefined ? undefined : parent?.sites?.get(step.site)?.rule;
    if ((parent || step.site !== undefined) && binding?.args[1] !== op.id) {
      fail('UNBOUND_CALL', 'Нет привязки шага ' + step.site);
    }
    const signature = signatureOf(op, parameters);
    const { arg, metadata } = index.atSource(step.source, () => params(step, signature, inputs, fail, parent));
    const type = step.expected?.type ?? (op.returns.length === 1 ? op.returns[0] : undefined);
    const negative = target === step;
    if (!type && (!negative || item.steps.at(-2) !== step)) fail('RESULT_REQUIRED', 'Укажите исход для ' + step.alias);
    if (type && !signature.outcomes.has(type)) fail('INVALID_OUTCOME', 'У ' + op.id + ' нет результата ' + type);
    let result = step.expected?.value;
    const returning = hasReturnReferences(step.expected);
    if (step.expected?.ref) {
      if (result !== undefined) fail('INVALID_REFERENCE', 'У результата одновременно ссылка и значение');
      if (step.expected.bindings?.length) fail('INVALID_REFERENCE', 'У результата одновременно прямая и вложенные ссылки');
    } else if (returning) result = undefined;
    else if (step.expected && result !== undefined) {
      // При единственном исходе API может передать только данные.
      const fixture = index.atSource(step.expected.source, () => index.normalize(result, type!, {}, 'result'));
      if (fixture.error !== undefined) stop('RESULT_VALUE', fixture.error, step.expected);
      result = fixture.value;
    } else if (type && isLiteral(type)) result = JSON.parse(type);
    if (type && !negative && !returning) {
      const observed = step.expected ?? step;
      index.atSource(observed.source, () => checkValue(result, type, 'result', observed));
    }
    metadata.result = { type, origin: step.alias };
    const vars = variables(values, metadata, returns.unavailable, step.parent, calls.length);
    let rules = byOwner.get(op.id) ?? [];
    if (change && owner === op.id) rules = modified ??= rules.map(r => r === change.rule ? change.replacement : r);
    const receiver = index.atSource(step.source, () => states.receiver(step, rules, values, returns.unavailable));
    const call: Call = {
      ...(receiver && { receiver }),
      step, op, type, result, protocols: new Map(), flowRules: new Map(), parent,
      callRule: binding?.id,
      rules, signature,
      transitions: runtime.transitions.get(op.id),
      timingRules: timed.get(op.id),
      context: { event: op.id, index: calls.length, time, arg, result, vars, metadata,
        assignable: index.assignable, steps: Object.create(null), history: Object.create(null) },
    };
    registerCall(call);
    calls.push(call);
    time = undefined;
    names.set(step.alias, call);
    if (returning) returns.add(call);
    else if (type !== undefined) values.set(step.alias, { type, value: result, origin: step.alias, position: values.size });
  }
  returns.finish();
  states.finish(names, calls, item.steps);
  return calls;
}

function transitions(call: Call, states: States, test: TestRule, hit: Hit, stop: Stop, change?: Replay) {
  for (const [name, group] of call.transitions ?? []) {
    const current = states.current(call, name);
    const applicable: Rule[] = [];
    for (const rule of group.states.get(current) ?? []) {
      if (!call.type || rule.args[2] === call.type) applicable.push(rule === change?.rule ? change.replacement : rule);
    }
    const valid = applicable.filter(r => test(r, call));
    if (!valid.length) stop('TRANSITION_FORBIDDEN', 'Нет допустимого перехода из ' + current,
      call.step, applicable.length === 1 ? applicable[0] : undefined,
      { protocol: name, state: current, rules: applicable.map(r => r.id) });
    if (valid.length > 1) stop('TRANSITION_AMBIGUOUS', 'Несколько переходов из ' + current,
      call.step, undefined, { protocol: name, state: current, rules: valid.map(r => r.id) });
    const [rule] = valid;
    call.protocols.set(name, rule.id);
    states.advance(call, name, rule.args[1]);
    hit('transitions', rule.id);
    hit('states', current);
    hit('states', rule.args[1]);
  }
}

function graphTrace(graph: ScenarioGraph, item: Scenario, calls: Call[], status: SimulationStatus,
    stateFlows?: ReturnType<typeof verifyStateFlows>) {
  prepareGraph(graph);
  graph.addNode(item.id, { kind: 'scenario', name: item.name, status, source: item.source });
  const edge: AddEdge = (from, kind, to, attrs = {}) =>
    graph.addDirectedEdgeWithKey(item.id + '#' + graph.size, from, to, { kind, ...attrs });
  const key = (name: string) => item.id + '/' + name;
  let previous: string | undefined;
  for (const step of item.steps) {
    if (step.action === 'given') {
      graph.addNode(key(step.alias), { kind: 'given', type: step.type, source: step.source });
      edge(item.id, 'given', key(step.alias));
    }
  }
  const confirmed = status === 'passed';
  for (const call of calls) {
    const { step, op, type, protocols, context, callRule, flowRules } = call;
    const id = key(step.alias);
    const plan = confirmed && call.planIndex !== undefined && { planIndex: call.planIndex };
    const outcomeValue = type === 'boolean' && typeof call.result === 'boolean' ? { outcomeValue: call.result } : {};
    const order = { callIndex: context.index, outcomeOrder: call.outcomeOrder ?? -1,
      ...(call.returnAt !== undefined && { returnAt: call.returnAt }) };
    graph.addNode(id, { kind: 'invocation', operation: op.id, outcome: type, ...outcomeValue, ...order, status,
      source: step.source, ...(call.receiver && { receiver: call.receiver.value }) });
    graph.mergeNode(op.id, { kind: 'operation' });
    timingEdges(call, confirmed, edge, key, graph);
    edge(id, 'invokes', op.id);
    edge(step.parent ? key(step.parent) : item.id, 'step', id,
      { site: step.site, ...(context.iteration && { iteration: context.iteration.index }), ...plan,
        ...(confirmed && callRule && { rule: callRule }) });
    if (previous) edge(previous, 'before', id);
    previous = id;
    if (step.receiver?.ref) {
      const [source, ...field] = step.receiver.ref.split('.');
      edge(key(source), 'receiverSource', id, { field: field.join('.') });
    }
    for (const parameter of step.parameters) {
      for (const { ref, targetField } of argumentReferences(parameter)) {
        const [origin, ...field] = ref.split('.');
        const [source, argument] = origin.split('::');
        const port = argumentPort(parameter.name, targetField);
        const ruleIds = confirmed && flowRules.get(port);
        const result = confirmed ? call.flowResults?.get(port) : undefined;
        edge(key(source), 'dataFlow', id, { ...(argument && { argument: field.shift() }), ...plan,
          field: field.join('.'), parameter: parameter.name, ...(targetField && { targetField }),
          ...(result !== undefined && { result }),
          ...(ruleIds && { rule: ruleIds[0], rules: ruleIds }) });
      }
    }
    for (const [name, rule] of protocols) {
      const state = (snapshot: Record<string, unknown>) => {
        let member: unknown = snapshot;
        for (const part of name.split('.')) member = (member as Record<string, unknown>)[part];
        return name + '.' + member;
      };
      if (context.old && context.new) {
        const a = state(context.old), b = state(context.new);
        for (const state of [a, b]) graph.mergeNode(state, { kind: 'state' });
        const attrs = { ...(confirmed && { rule }),
          ...(call.instances?.has(name) && { instance: call.instances.get(name) }) };
        edge(a, 'beforeState', id, attrs);
        edge(id, 'afterState', b, { ...attrs });
      }
    }
  }
  for (const call of calls) snapshotEdges(call, confirmed, edge, key, graph);
  returnEdges(calls, confirmed, edge, key);
  if (confirmed) stateFlowEdges(stateFlows, edge, key);
}

// Каждая проверка создаёт собственное состояние. replay не изменяет item, IR или проект.
export function simulate(ir: Spec, item: Scenario, graph: ScenarioGraph = contractGraph(),
    observations?: Trace[]) {
  return createSimulator(ir).run(item, graph, observations);
}

function execute<G extends ScenarioGraph | undefined>(runtime: Runtime, item: Scenario, graph: G,
    observations?: Trace[], change?: Replay, observeInvalid = false,
    resource?: (rule: Rule, call: Call) => void, complete = true): ScenarioResult<G> {
  const { ir, index, catalog, invariants } = runtime;
  const diagnostics: Diagnostic[] = [], checked = new Set<Call>();
  let status: SimulationStatus = 'passed', hits = emptyHits(), calls: Call[] = [];
  let trace: CallContext[] | undefined, afterTrace: CallContext[] | undefined, rejection: Rejection | undefined;
  let stateFlows: ReturnType<typeof verifyStateFlows>;
  const pending: [Rule, Call][] = [], emptyIterations = new Set<string>();
  const hit: Hit = (metric, id) => hits[metric].push(id);
  const lastStep = item.steps.at(-1);
  const expected = lastStep?.action === 'violation' ? lastStep : undefined;
  const target = violationTarget(item.steps);
  const eventIndex: OrderCache = {};
  const stop: Stop = (code, message, step, rule, details) => {
    const fixture = step.action === 'given' && step.fixture;
    const { path, ...rest } = details ?? {};
    const at = step.action === 'given' ? path ?? step.alias : path;
    if (fixture && at) {
      message = fixtureLabel(fixture) + ' — ' + (message.includes(at) ? message : at + ' — ' + message);
    }
    throw new SimulationFailure({ code, message, source: step.source,
      scenario: item.id, severity: 'error', ...(rule && { rule: rule.id }), ...rest,
      ...(fixture && { fixture, path: at }) }, step);
  };

  function checkTiming(call: Call) {
    if (!call.timingRules || call.measurements) return;
    const ctx = call.context;
    const inputs: EvaluationContext = { ...ctx, state: ctx.new ?? ctx.state, trace: afterTrace ?? trace,
      complete: true, [orderCache]: eventIndex };
    verifyTiming(call, inputs, hit, stop);
  }

  function test(rule: Rule, call: Call, phase: 'state' | 'new' = 'state', defer = false): boolean {
    const expr = predicate(rule);
    if (expr === undefined) return true;
    const ctx = call.context;
    let value: boolean | null;
    const evaluation: ConditionEvaluation = {};
    const observed = observations && (call.comparisons?.get(rule.id) ?? new ComparedValues());
    try { value = evaluateCondition(expr, { ...ctx, state: ctx[phase],
      trace: phase === 'new' ? afterTrace : trace, complete: true, [orderCache]: eventIndex }, observed, evaluation); }
    catch (e) { stop('INVALID_CONDITION', e instanceof Error ? e.message : String(e), call.step, rule); }
    if (value === null && defer) {
      pending.push([rule, call]);
      return true;
    }
    if (value === null) {
      const reasons = evaluation.limits;
      const reason = reasons?.find(code => code === 'text-work') ?? reasons?.find(code => code === 'work') ?? reasons?.[0];
      if (reason) {
        const limit = evaluationThreshold(reason, evaluation);
        stop('CONDITION_UNKNOWN', `Достигнут предел вычисления ${reason} (${limit}) для ${rule.id}`, call.step, rule,
          { reason, limit });
      }
      stop('CONDITION_UNKNOWN', 'Недостаточно данных для ' + rule.id, call.step, rule);
    }
    if (observed) {
      call.comparisons ??= new Map();
      call.comparisons.set(rule.id, observed);
    }
    // Отказ дочернего вызова по @call или @forbids проверяет родитель.
    // У одноимённых правил в префиксе могли сработать другие ветви.
    if (!target || (rule.kind === 'call' || rule.kind === 'forbids'
      ? target.parent === call.step.alias : target === call.step)) {
      hit('conditions', rule.id);
      if (hasBranches(rule)) hit('branches', branchId(rule, value));
    }
    return value;
  }

  function classify(failure: SimulationFailure): Rejection | Diagnostic {
    const { diagnostic, step } = failure;
    const last = calls.at(-1);
    const { code, rule, protocol, state, rules } = diagnostic;
    if (!target || step !== target || code !== expected?.code || !rejectable.has(code) ||
        last?.step !== target || !last.context.old) return diagnostic;

    // Ошибка постусловия может прервать проверку до измерений. Отказ до
    // вызова не требует измерения, но явное наблюдение всегда проверяем.
    if (!timingFailures.includes(code) && (last.timing || last.context.new && code !== 'PRECONDITION_FAILED')) {
      try { checkTiming(last); }
      catch (issue) {
        if (!(issue instanceof SimulationFailure)) throw issue;
        return issue.diagnostic;
      }
    }
    return { code, operation: ir.operationAliases?.[target.op] ?? target.op, alias: target.alias, source: target.source,
      ...(rule && { rule }), ...(protocol && { protocol, state, rules }) };
  }

  // Отказ последнего действия не оправдывает пропущенные вызовы, неизвестные
  // условия или неверные результаты в уже завершённой части сценария.
  const before = target && item.steps.slice(0, item.steps.lastIndexOf(target));
  // Парсер не пропускает промежуточный отказ. Прямой вызов API также
  // должен завершиться диагностикой, а не цепочкой рекурсивных повторов.
  const early = item.steps.find((s, i) => s.action === 'violation' && i !== item.steps.length - 1);
  const openIssues = stateFlowOpenIssues(item.steps, item.id);
  if (early || openIssues.length) {
    const scenario: EvaluatedScenario = { ...item, status: 'invalid', hits };
    if (early) diagnostics.push({ code: 'VIOLATION_POSITION', severity: 'error', scenario: item.id,
      source: early.source, message: 'Нарушение ожидается только в конце сценария' });
    for (const issue of openIssues) diagnostics.push(issue);
    if (graph) graphTrace(graph, openIssues.length ? { ...item, steps: [] } : item, [], scenario.status);
    return { graph, diagnostics, scenario };
  }
  if (target && before?.some(s => s.action === 'call')) {
    const prefix = execute(runtime, { ...item,
      steps: before.filter(s => s.action !== 'snapshot' || s.alias !== target.alias) },
      undefined, undefined, change, false, resource, false);
    if (prefix.scenario.status !== 'passed') {
      const scenario = { ...item, status: prefix.scenario.status, hits: emptyHits() };
      if (graph) graphTrace(graph, item, [], scenario.status);
      return { graph, diagnostics: prefix.diagnostics, scenario };
    }
  }
  try {
    const checkValue = valueInvariants(ir, index, stop, hit, invariants, change);
    const states = traceState(ir, index, stop, checkValue, catalog);
    calls = prepare(runtime, item, stop, checkValue, states, target, change);
    trace = calls.map(c => c.context);
    let pos = 0, current: Call | undefined;
    for (const step of item.steps) {
      if (step.action === 'state' && states.assertState(step, current) && current) checked.add(current);
      if (step.action !== 'call') continue;
      current = calls[pos++];
      states.begin(current);
      // Входной инвариант может отклонить только привязанный вызов
      // с проверенными снимками и зарегистрированными измерениями.
      const { arg, metadata } = current.context;
      for (const name of Object.keys(arg)) {
        const path = `arg.${name}` as const;
        const model = current.op.id + '::parameters';
        index.atSource(step.source, () => checkValue(arg[name], metadata[path].type, path, step, { model, name }));
      }
      for (const r of current.rules) {
        if (r.kind === 'requires' && !test(r, current, 'state', true)) {
          stop('PRECONDITION_FAILED', 'Нарушена предпосылка ' + r.id, step, r);
        }
        if (r.kind === 'invariant' && !test(r, current, 'state', true)) {
          stop('INVARIANT_FAILED', 'Нарушен инвариант до вызова ' + r.id, step, r);
        }
      }
      for (const r of current.rules) {
        const policy = outcomePolicy(r);
        if (policy?.mode !== 'forbidden' || policy.outcome !== current.type) continue;
        const protocol = protocolOf(policy.state);
        if (states.current(current, protocol, r) === policy.state) {
          stop('OUTCOME_FORBIDDEN', 'Исход ' + policy.outcome + ' запрещён из ' + policy.state, step, r,
            { operation: current.op.id, protocol, state: policy.state, value: policy.outcome });
        }
      }
      transitions(current, states, test, hit, stop, change);
      states.end(current);
      if (step.expected || current.snapshot || current.timing) checked.add(current);
      hit('operations', current.op.id);
      if (current.type) hit('outcomes', outcomeId(current.op.id, current.type));
    }
    afterTrace = trace.map(ctx => ({ ...ctx, state: ctx.new }));
    for (const [r, call] of pending) {
      if (!test(r, call)) stop(r.kind === 'requires' ? 'PRECONDITION_FAILED' : 'INVARIANT_FAILED',
        'Условие не выполнено ' + r.id, call.step, r);
    }
    const consumed = new Set<string>(), previous = new Set<string>(), recovery = recoveryTrace(item.steps, index, stop);
    for (const call of calls) {
      for (const rule of call.rules) {
        if (rule.kind === 'ensures' && !test(rule, call, 'new')) {
          stop('POSTCONDITION_FAILED', 'Нарушено постусловие ' + rule.id, call.step, rule);
        }
        if (rule.kind === 'invariant' && !test(rule, call, 'new')) {
          stop('INVARIANT_FAILED', 'Нарушен инвариант после вызова ' + rule.id, call.step, rule);
        }
      }
      checkTiming(call);
      // В отрицательном сценарии учитываем только уже проверенный префикс.
      verifyRelations({ call, previous, consumed, test, hit, stop, index, emptyIterations, recovery,
        resource: target ? undefined : resource });
      previous.add(call.op.id);
    }
    stateFlows = verifyStateFlows(calls, item, index, (rule, call) => test(rule, call, 'new'), hit, stop,
      complete && !expected, states.lastSnapshot);
    if (expected) stop('VIOLATION_MISSING', 'Не получено нарушение ' + expected.code, expected);
    for (const c of calls) if (!c.parent && !checked.has(c)) {
      stop('UNCHECKED_CALL', 'Нет проверки вызова ' + c.step.alias, c.step);
    }
  } catch (error) {
    if (!(error instanceof SimulationFailure)) throw error;
    const outcome = classify(error);
    if ('severity' in outcome) {
      status = outcome.code === 'CONDITION_UNKNOWN' ? 'unknown' : 'invalid';
      hits = emptyHits();
      diagnostics.push(outcome);
    } else {
      status = 'negative';
      rejection = outcome;
      hits = { ...emptyHits(),
        conditions: outcome.rule && hits.conditions.includes(outcome.rule) ? [outcome.rule] : [],
        branches: hits.branches.filter(id => id === outcome.rule + ' = false') };
    }
  }
  if (graph) graphTrace(graph, item, calls, status, stateFlows);
  const { rejection: previousRejection, ...input } = item;
  const scenario: EvaluatedScenario = { ...input, status, hits, ...(rejection && { rejection }) };
  if (observations && (status === 'passed' || status === 'negative' || observeInvalid && status === 'invalid')) {
    for (const { step, op, context, type, result, protocols, receiver, comparisons = new Map<string, Comparisons>() } of calls) {
      if (!context.old) continue;
      observations.push({ operation: op.id, alias: step.alias, parent: step.parent, site: step.site,
        source: step.source, arg: context.arg, type, result, old: context.old, new: context.new,
        ...(receiver && { receiver: receiver.value }),
        transitions: Object.fromEntries(protocols), observedRules: [...comparisons.keys()], comparisons });
    }
  }
  // Нулевая кратность активного повтора позволяет проверить лишний вызов,
  // но не подтверждает прохождение самого дочернего шага.
  if (status === 'passed' && emptyIterations.size) scenario.emptyIterations = [...emptyIterations];
  return { diagnostics, graph, scenario };
}

// Внутренние факты по конкретным вызовам, без копирования значений в отчёт CLI.
export function traceCalls(ir: Spec, scenario: Scenario): Trace[] {
  if (scenario.status !== 'passed' && scenario.status !== 'negative') return [];
  return createSimulator(ir).calls(scenario);
}
