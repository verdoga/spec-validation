import { MultiDirectedGraph } from 'graphology';
import { evaluateCondition } from './conditions.mjs';
import { branchId, hasBranches, metrics, outcomeId, predicate } from './coverage.mjs';
import { typeIndex } from './trace-types.mjs';
import { invariantIndex, valueInvariants } from './value-invariants.mjs';
import { verifyRelations } from './trace-relations.mjs';
import { registerCall, variables } from './trace-children.mjs';
import { argumentReference, returnEdges, returnReferences } from './trace-references.mjs';
import { protocolIndex, traceState } from './trace-state.mjs';
import { snapshotEdges, violationTarget } from './trace-snapshots.mjs';
import { protocolOf } from './termination.mjs';
import { orderCache } from './expression-time.mjs';
import { observeTiming, timingEdges, timingFailures, timingPolicy, verifyTiming } from './timing.mjs';

const emptyHits = () => Object.fromEntries(metrics.map(key => [key, []]));
// Один узел условия может исполниться много раз внутри цикла или функции.
// Храним значения обеих сторон в пределах конкретного правила и вызова.
class ComparedValues extends Map {
  add(expression, left, right) {
    let values = this.get(expression);
    if (!values) this.set(expression, values = [new Set(), new Set()]);
    values[0].add(left);
    values[1].add(right);
  }
}
const rejectable = new Set([
  'PRECONDITION_FAILED', 'POSTCONDITION_FAILED', 'INVARIANT_FAILED',
  'TRANSITION_FORBIDDEN', 'CALL_FORBIDDEN', 'RESOURCE_REUSED', 'WAIT_REQUIRED',
  ...timingFailures,
]);
const isLiteral = type => /^(?:true|false|null|-?\d+(?:\.\d+)?|".*")$/.test(type);

function params(step, { fields, required }, { values, index, unavailable, cache }, stop, parent) {
  const arg = Object.create(null), metadata = Object.create(null);
  for (const item of step.parameters) {
    const field = fields.get(item.name);
    if (!field) stop('UNKNOWN_PARAMETER', 'Неизвестный параметр ' + item.name);
    const key = 'arg.' + item.name;
    let value = item.value;
    if (item.ref) {
      const record = argumentReference(item.ref, parent, values, index, stop, unavailable);
      if (record.error) stop('INVALID_REFERENCE', record.error);
      const type = index.referenceType(field.type, record);
      if (!type) {
        stop('TYPE_MISMATCH', key + ' ожидает ' + field.type + ', передано ' + (record.alternatives?.join(' | ') ?? record.type));
      }
      value = record.value;
      metadata[key] = { type, origin: record.origin };
    } else metadata[key] = { type: field.type };
    if (value !== undefined) {
      // Повторные ссылки на одни данные в рамках сценария. Ограничения
      // принадлежат конкретному параметру. Инварианты проверяем на каждом шаге.
      const type = metadata[key].type;
      let copies;
      if (item.ref && value && typeof value === 'object') {
        if (!cache.has(value)) cache.set(value, new Map());
        copies = cache.get(value);
      }
      let fixture = copies?.get(field);
      if (!fixture || fixture.type !== type) {
        fixture = index.normalize(value, type, field, key);
        if (copies && !fixture.error) copies.set(field, { type, value: fixture.value });
      }
      if (fixture.error) stop('TYPE_MISMATCH', fixture.error);
      value = fixture.value;
    }
    arg[item.name] = value;
  }
  for (const p of required) {
    if (!Object.hasOwn(arg, p.name)) stop('MISSING_ARGUMENT', 'Не передан ' + p.name);
  }
  return { arg, metadata };
}

// Индексы живут один проход по набору. Сами сценарии, наблюдения, истории
// протоколов и индексы событий независимы даже при повторе того же сценария.
export function createSimulator(ir) {
  const index = typeIndex(ir);
  const byId = new Map(ir.operations.map(op => [op.id, op])), parameters = new Map();
  const byOwner = new Map(), timed = new Map(), transitions = new Map();
  for (const rule of ir.rules) {
    if (rule.kind === 'transition') {
      const { owner, args: [from] } = rule, name = protocolOf(from);
      if (!transitions.has(owner)) transitions.set(owner, new Map());
      const protocols = transitions.get(owner);
      if (!protocols.has(name)) protocols.set(name, { first: rule, states: new Map() });
      const { states } = protocols.get(name);
      if (!states.has(from)) states.set(from, []);
      states.get(from).push(rule);
      continue;
    }
    if (!byOwner.has(rule.owner)) byOwner.set(rule.owner, []);
    byOwner.get(rule.owner).push(rule);
    if (timingPolicy(rule.kind)) {
      if (!timed.has(rule.owner)) timed.set(rule.owner, []);
      timed.get(rule.owner).push(rule);
    }
  }
  const runtime = { ir, index, byId, parameters, byOwner, timed, transitions,
    catalog: protocolIndex(ir), invariants: invariantIndex(ir, index) };
  const run = (item, graph, observations, change) => execute(runtime, item, graph, observations, change);
  function calls(item) {
    const observations = [];
    if (item.status === 'passed' || item.status === 'negative') run(item, undefined, observations);
    return observations;
  }
  return { run, calls, index };
}

function prepare(runtime, item, stop, checkValue, states, target, change) {
  const { ir, index, byId, parameters, byOwner, timed } = runtime;
  const calls = [], names = new Map(), values = new Map();
  // Подмена затрагивает лишь правила владельца. Список общий для его вызовов.
  const owner = change?.rule.kind === 'transition' ? undefined : change?.rule.owner;
  let modified;
  const returns = returnReferences(item, calls, names, values, index, checkValue, stop);
  const inputs = { values, index, unavailable: returns.unavailable, cache: new WeakMap() };
  let time, latest;
  for (const step of item.steps) {
    const fail = (code, message) => stop(code, message, step);
    if (step.action === 'snapshot' || step.action === 'state') {
      const parent = step.action === 'snapshot' ? returns.parents.get(step.alias) :
        !step.initial && calls.at(-1)?.step.parent;
      states.observe(step, values, names, returns.unavailable, parent);
    }
    if (step.action === 'time') {
      if (latest > step.time) fail('TIME_REVERSED', 'Время убывает');
      latest = time = step.time;
    }
    if (step.action === 'given') {
      if (!index.known(step.type)) fail('UNKNOWN_TYPE', 'Неизвестный тип ' + step.type);
      const { value, error } = index.normalize(step.value, step.type, {}, step.alias);
      if (error) fail('TYPE_MISMATCH', error);
      checkValue(value, step.type, step.alias, step);
      values.set(step.alias, { type: step.type, value, origin: step.alias, position: values.size });
    }
    if (step.action === 'result') returns.confirm(step);
    if (step.action === 'timing') observeTiming(names.get(step.alias), step, stop);
    if (step.action !== 'call') continue;
    const op = byId.get(ir.operationAliases?.[step.op] ?? step.op);
    if (!op) fail('UNKNOWN_OPERATION', 'Неизвестная операция ' + step.op);
    const parent = names.get(step.parent);
    if (step.parent && !parent) fail('UNKNOWN_PARENT', 'Нет вызывающего шага ' + step.parent);
    if (!parameters.has(op)) parameters.set(op, {
      fields: new Map(op.parameters.map(p => [p.name, p])),
      required: op.parameters.filter(p => !p.optional), outcomes: new Set(op.returns),
    });
    const signature = parameters.get(op);
    const { arg, metadata } = params(step, signature, inputs, fail, parent);
    for (const name of Object.keys(arg)) {
      const path = 'arg.' + name;
      checkValue(arg[name], metadata[path].type, path, step, { model: op.id + '::parameters', name });
    }
    const type = step.expected?.type ?? (op.returns.length === 1 ? op.returns[0] : undefined);
    const negative = target === step;
    if (!type && (!negative || item.steps.at(-2) !== step)) fail('RESULT_REQUIRED', 'Укажите исход для ' + step.alias);
    if (type && !signature.outcomes.has(type)) fail('INVALID_OUTCOME', 'У ' + op.id + ' нет результата ' + type);
    let result = step.expected?.value;
    if (step.expected?.ref) {
      if (result !== undefined) fail('INVALID_REFERENCE', 'У результата одновременно ссылка и значение');
    } else if (result !== undefined) {
      const fixture = index.normalize(result, type, {}, 'result');
      if (fixture.error) stop('RESULT_VALUE', fixture.error, step.expected);
      result = fixture.value;
    } else if (type && isLiteral(type)) result = JSON.parse(type);
    if (type && !negative && !step.expected?.ref) checkValue(result, type, 'result', step.expected ?? step);
    const binding = parent?.sites?.get(step.site)?.rule;
    if (parent && binding?.args[1] !== op.id) fail('UNBOUND_CALL', 'Нет привязки шага ' + step.site);
    metadata.result = { type, origin: step.alias };
    const vars = variables(values, metadata, returns.unavailable, step.parent, calls.length);
    let rules = byOwner.get(op.id) ?? [];
    if (owner === op.id) rules = modified ??= rules.map(r => r === change.rule ? change.replacement : r);
    const call = {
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
    if (step.expected?.ref) returns.add(call);
    else values.set(step.alias, { type, value: result, origin: step.alias, position: values.size });
  }
  returns.finish();
  states.finish(names);
  return calls;
}

function transitions(call, states, test, hit, stop, change) {
  for (const [name, group] of call.transitions ?? []) {
    const current = states.current(call, name);
    const applicable = [];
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

function graphTrace(graph, item, calls, status) {
  graph.addNode(item.id, { kind: 'scenario', name: item.name, status, source: item.source });
  const edge = (from, kind, to, attrs = {}) =>
    graph.addDirectedEdgeWithKey(item.id + '#' + graph.size, from, to, { kind, ...attrs });
  const key = name => item.id + '/' + name;
  let previous;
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
    graph.addNode(id, { kind: 'invocation', operation: op.id, outcome: type, status, source: step.source });
    graph.mergeNode(op.id, { kind: 'operation' });
    timingEdges(call, confirmed, edge, key, graph);
    edge(id, 'invokes', op.id);
    edge(step.parent ? key(step.parent) : item.id, 'step', id,
      { site: step.site, ...(context.iteration && { iteration: context.iteration.index }),
        ...(confirmed && callRule && { rule: callRule }) });
    if (previous) edge(previous, 'before', id);
    previous = id;
    for (const { name, ref } of step.parameters) if (ref) {
      const [origin, ...field] = ref.split('.');
      const [source, argument] = origin.split('::');
      const ruleIds = confirmed && flowRules.get(name);
      edge(key(source), 'dataFlow', id, { ...(argument && { argument: field.shift() }),
        field: field.join('.'), parameter: name,
        ...(ruleIds && { rule: ruleIds[0], rules: ruleIds }) });
    }
    for (const [name, rule] of protocols) {
      const state = snapshot => name + '.' + name.split('.').reduce((x, k) => x[k], snapshot);
      if (context.new) {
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
}

// Каждая проверка создаёт собственное состояние. replay не изменяет item, IR или проект.
export function simulate(ir, item, graph = new MultiDirectedGraph(), observations) {
  return createSimulator(ir).run(item, graph, observations);
}

function execute(runtime, item, graph, observations, change) {
  const { ir, index, byOwner, catalog, invariants } = runtime;
  const diagnostics = [], checked = new Set();
  let status = 'passed', hits = emptyHits(), calls = [], trace, afterTrace, rejection;
  const pending = [], emptyIterations = new Set();
  const hit = (metric, id) => hits[metric].push(id);
  const expected = item.steps.at(-1)?.action === 'violation' ? item.steps.at(-1) : null;
  const target = violationTarget(item.steps);
  const targetOp = target && (ir.operationAliases?.[target.op] ?? target.op);
  const eventIndex = {};
  const needsData = target && (item.steps.some(s => s.action === 'snapshot' && !s.initial && s.alias === target.alias) ||
    byOwner.get(targetOp)?.some(r => r.kind === 'snapshot'));
  const stop = (code, message, step, rule, details) => {
    throw Object.assign(Error(message), { diagnostic: { code, message, source: step.source,
      scenario: item.id, severity: 'error', ...(rule && { rule: rule.id }), ...details }, step });
  };
  function checkTiming(call) {
    if (!call.timingRules || call.measurements) return;
    const ctx = call.context;
    verifyTiming(call, { ...ctx, state: ctx.new ?? ctx.state, trace: afterTrace ?? trace,
      complete: true, [orderCache]: eventIndex }, hit, stop);
  }
  function test(rule, call, phase = 'state', defer = false) {
    const expr = predicate(rule);
    if (expr === undefined) return true;
    const ctx = call.context;
    let value;
    const observed = observations && (call.comparisons?.get(rule.id) ?? new ComparedValues());
    try { value = evaluateCondition(expr, { ...ctx, state: ctx[phase],
      trace: phase === 'new' ? afterTrace : trace, complete: true, [orderCache]: eventIndex }, observed); }
    catch (e) { stop('INVALID_CONDITION', e.message, call.step, rule); }
    if (value === null && defer) {
      pending.push([rule, call]);
      return true;
    }
    if (value === null) stop('CONDITION_UNKNOWN', 'Недостаточно данных для ' + rule.id, call.step, rule);
    if (observations) {
      call.comparisons ??= new Map();
      call.comparisons.set(rule.id, observed);
    }
    hit('conditions', rule.id);
    if (hasBranches(rule)) hit('branches', branchId(rule, value));
    return value;
  }

  // Отказ последнего действия не оправдывает пропущенные вызовы, неизвестные
  // условия или неверные результаты в уже завершённой части сценария.
  const before = target && item.steps.slice(0, item.steps.lastIndexOf(target));
  // Парсер не пропускает промежуточный отказ. Прямой вызов API также
  // должен завершиться диагностикой, а не цепочкой рекурсивных повторов.
  const early = item.steps.find((s, i) => s.action === 'violation' && i !== item.steps.length - 1);
  if (early) {
    const scenario = { ...item, status: 'invalid', hits };
    diagnostics.push({ code: 'VIOLATION_POSITION', severity: 'error', scenario: item.id,
      source: early.source, message: 'Нарушение ожидается только в конце сценария' });
    if (graph) graphTrace(graph, item, [], scenario.status);
    return { graph, diagnostics, scenario };
  }
  if (before?.some(s => s.action === 'call')) {
    const prefix = execute(runtime, { ...item,
      steps: before.filter(s => s.action !== 'snapshot' || s.alias !== target.alias) }, undefined, undefined, change);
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
    let pos = 0, current;
    for (const step of item.steps) {
      if (step.action === 'state' && states.assertState(step, current)) checked.add(current);
      if (step.action !== 'call') continue;
      current = calls[pos++];
      states.begin(current);
      for (const r of current.rules) {
        if (r.kind === 'requires' && !test(r, current, 'state', true)) {
          stop('PRECONDITION_FAILED', 'Нарушена предпосылка ' + r.id, step, r);
        }
        if (r.kind === 'invariant' && !test(r, current, 'state', true)) {
          stop('INVARIANT_FAILED', 'Нарушен инвариант до вызова ' + r.id, step, r);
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
    const consumed = new Set(), previous = new Set();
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
      verifyRelations({ call, previous, consumed, test, hit, stop, index, emptyIterations });
      previous.add(call.op.id);
    }
    if (expected) stop('VIOLATION_MISSING', 'Не получено нарушение ' + expected.code, expected);
    for (const c of calls) if (!c.parent && !checked.has(c)) {
      stop('UNCHECKED_CALL', 'Нет проверки вызова ' + c.step.alias, c.step);
    }
  } catch (e) {
    if (!e.diagnostic) throw e;
    const last = calls.at(-1);
    let accepted = target && e.step === target && (!needsData || last?.snapshot)
      && e.diagnostic.code === expected.code && rejectable.has(expected.code);
    // Ошибка постусловия может прервать проверку до измерений. Отказ до
    // вызова не требует измерения, но явное наблюдение всегда проверяем.
    if (accepted && !timingFailures.includes(expected.code)) {
      if (!last) accepted = !item.steps.some(s => s.action === 'timing' && s.alias === target.alias);
      else if (last.timing || last.context.new && expected.code !== 'PRECONDITION_FAILED') {
        try { checkTiming(last); }
        catch (issue) {
          if (!issue.diagnostic) throw issue;
          e = issue;
          accepted = false;
        }
      }
    }
    if (accepted) {
      status = 'negative';
      const rejected = e.diagnostic.rule;
      const { code, rule, protocol, state, rules } = e.diagnostic;
      rejection = { code, operation: ir.operationAliases?.[e.step.op] ?? e.step.op,
        alias: e.step.alias, source: e.step.source, ...(rule && { rule }), ...(protocol && { protocol, state, rules }) };
      hits = { ...emptyHits(),
        conditions: hits.conditions.filter(id => id === rejected),
        branches: hits.branches.filter(id => id === rejected + ' = false') };
    } else {
      status = e.diagnostic.code === 'CONDITION_UNKNOWN' ? 'unknown' : 'invalid';
      hits = emptyHits();
      diagnostics.push(e.diagnostic);
    }
  }
  if (graph) graphTrace(graph, item, calls, status);
  const { rejection: previousRejection, ...input } = item;
  const scenario = { ...input, status, hits, ...(rejection && { rejection }) };
  if (observations && (status === 'passed' || status === 'negative')) {
    for (const { step, op, context, type, result, protocols, comparisons = new Map() } of calls) {
      if (!context.old) continue;
      observations.push({ operation: op.id, alias: step.alias, parent: step.parent, site: step.site,
        source: step.source, arg: context.arg, type, result, old: context.old, new: context.new,
        transitions: Object.fromEntries(protocols), observedRules: [...comparisons.keys()], comparisons });
    }
  }
  // Нулевая кратность активного forEach позволяет проверить лишний вызов,
  // но не подтверждает прохождение самого дочернего шага.
  if (status === 'passed' && emptyIterations.size) scenario.emptyIterations = [...emptyIterations];
  return { diagnostics, graph, scenario };
}

// Внутренние факты по конкретным вызовам, без копирования значений в отчёт CLI.
export function traceCalls(ir, scenario) {
  if (!['passed', 'negative'].includes(scenario.status)) return [];
  return createSimulator(ir).calls(scenario);
}
