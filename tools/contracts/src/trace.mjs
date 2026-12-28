import { MultiDirectedGraph } from 'graphology';
import { evaluateCondition } from './conditions.mjs';
import { branchId, hasBranches, metrics, outcomeId, predicate } from './coverage.mjs';
import { typeIndex } from './trace-types.mjs';
import { verifyRelations } from './trace-relations.mjs';

const protocolOf = member => member.slice(0, member.lastIndexOf('.'));
const memberName = member => member.split('.').at(-1);
const emptyHits = () => Object.fromEntries(metrics.map(key => [key, []]));
const rejectable = new Set([
  'PRECONDITION_FAILED', 'POSTCONDITION_FAILED', 'INVARIANT_FAILED',
  'TRANSITION_FORBIDDEN', 'CALL_FORBIDDEN', 'RESOURCE_REUSED', 'WAIT_REQUIRED',
]);
const isLiteral = type => /^(?:true|false|null|-?\d+(?:\.\d+)?|".*")$/.test(type);

function snapshot(states) {
  const values = Object.create(null);
  for (const [name, member] of states) {
    const keys = name.split('.');
    let target = values;
    for (const key of keys.slice(0, -1)) target = target[key] ??= Object.create(null);
    target[keys.at(-1)] = memberName(member);
  }
  return values;
}

function params(step, op, values, index, stop) {
  const arg = Object.create(null), metadata = Object.create(null);
  for (const item of step.parameters) {
    const field = op.parameters.find(p => p.name === item.name);
    if (!field) stop('UNKNOWN_PARAMETER', 'Неизвестный параметр ' + item.name);
    const key = 'arg.' + item.name;
    let value = item.value;
    if (item.ref) {
      const [name, ...path] = item.ref.split('.');
      const record = index.project(values.get(name), path);
      if (record.error) stop('INVALID_REFERENCE', record.error);
      if (!index.accepts(field.type, record.type)) {
        stop('TYPE_MISMATCH', key + ' ожидает ' + field.type + ', передано ' + record.type);
      }
      value = record.value;
      metadata[key] = { type: record.type, origin: record.origin };
    } else metadata[key] = { type: field.type };
    if (value !== undefined) {
      const error = index.mismatch(value, metadata[key].type, field, key);
      if (error) stop('TYPE_MISMATCH', error);
    }
    arg[item.name] = value;
  }
  for (const p of op.parameters) {
    if (!p.optional && !Object.hasOwn(arg, p.name)) stop('MISSING_ARGUMENT', 'Не передан ' + p.name);
  }
  return { arg, metadata };
}

function prepare(ir, item, index, stop) {
  const calls = [], names = new Map(), values = new Map();
  const byId = new Map(ir.operations.map(op => [op.id, op]));
  let time, latest;
  for (const step of item.steps) {
    const fail = (code, message) => stop(code, message, step);
    if (step.action === 'time') {
      if (latest > step.time) fail('TIME_REVERSED', 'Время убывает');
      latest = time = step.time;
    }
    if (step.action === 'given') {
      if (!index.known(step.type)) fail('UNKNOWN_TYPE', 'Неизвестный тип ' + step.type);
      const message = index.mismatch(step.value, step.type);
      if (message) fail('TYPE_MISMATCH', message);
      values.set(step.alias, { type: step.type, value: step.value, origin: step.alias });
    }
    if (step.action !== 'call') continue;
    const op = byId.get(ir.operationAliases?.[step.op] ?? step.op);
    if (!op) fail('UNKNOWN_OPERATION', 'Неизвестная операция ' + step.op);
    const { arg, metadata } = params(step, op, values, index, fail);
    const type = step.expected?.type ?? (op.returns.length === 1 ? op.returns[0] : undefined);
    const negative = item.steps.at(-1)?.action === 'violation' && item.steps.at(-2) === step;
    if (!type && !negative) fail('RESULT_REQUIRED', 'Укажите исход для ' + step.alias);
    if (type && !op.returns.includes(type)) fail('INVALID_OUTCOME', 'У ' + op.id + ' нет результата ' + type);
    let result = step.expected?.value;
    if (result !== undefined) {
      const message = index.mismatch(result, type, {}, 'result');
      if (message) stop('RESULT_VALUE', message, step.expected);
    } else if (type && isLiteral(type)) result = JSON.parse(type);
    const parent = names.get(step.parent);
    const binding = parent?.rules.find(r => r.kind === 'call' && r.args[0] === step.site);
    if (parent && binding?.args[1] !== op.id) fail('UNBOUND_CALL', 'Нет привязки шага ' + step.site);
    metadata.result = { type, origin: step.alias };
    const vars = Object.fromEntries([...values].map(([key, v]) => [key, v.value]));
    for (const [key, v] of values) metadata['vars.' + key] = { type: v.type, origin: v.origin };
    const call = {
      step, op, type, result, children: [], protocols: new Map(), flowRules: new Map(), parent,
      callRule: binding?.id,
      rules: ir.rules.filter(r => r.owner === op.id),
      context: { event: op.id, index: calls.length, time, arg, result, vars, metadata,
        assignable: index.assignable, steps: Object.create(null) },
    };
    if (parent) {
      parent.children.push(call);
      const record = { arg, result, type };
      let node = parent.context.steps;
      const keys = step.site.split('.');
      for (const key of keys.slice(0, -1)) node = node[key] ??= Object.create(null);
      node[keys.at(-1)] = record;
      parent.context.metadata['steps.' + step.site + '.result'] = metadata.result;
    }
    calls.push(call);
    time = undefined;
    names.set(step.alias, call);
    values.set(step.alias, { type, value: result, origin: step.alias });
  }
  return calls;
}

function transitions(call, states, scopes, test, hit, stop) {
  const protocols = new Map();
  for (const r of call.rules.filter(r => r.kind === 'transition')) {
    const name = protocolOf(r.args[0]);
    if (!protocols.has(name)) protocols.set(name, []);
    protocols.get(name).push(r);
  }
  for (const [name, rules] of protocols) {
    const current = states.get(name);
    if (!current) stop('UNKNOWN_PROTOCOL', 'Протокол не зарегистрирован ' + name, call.step);
    const scope = scopes.get(name);
    if (scope) {
      const inputs = call.op.parameters.filter(p => p.type === scope.type
        && Object.hasOwn(call.context.arg, p.name));
      if (inputs.length > 1) stop('CONDITION_UNKNOWN', 'Неоднозначный ключ ' + scope.type, call.step);
      if (inputs.length === 1) {
        const key = inputs[0].name, value = call.context.arg[key];
        const token = value === undefined ? 'ref:' + call.context.metadata['arg.' + key].origin
          : 'value:' + JSON.stringify(value);
        if (scope.token !== undefined && scope.token !== token) {
          stop('SCOPE_MISMATCH', 'Смена экземпляра протокола ' + name, call.step);
        }
        scope.token = token;
      }
    }
    const applicable = rules.filter(r => r.args[0] === current && (!call.type || r.args[2] === call.type));
    const valid = applicable.filter(r => test(r, call));
    if (!valid.length) stop('TRANSITION_FORBIDDEN', 'Нет допустимого перехода из ' + current,
      call.step, applicable.length === 1 ? applicable[0] : undefined,
      { protocol: name, state: current, rules: applicable.map(r => r.id) });
    if (valid.length > 1) stop('TRANSITION_AMBIGUOUS', 'Несколько переходов из ' + current,
      call.step, undefined, { protocol: name, state: current, rules: valid.map(r => r.id) });
    const [rule] = valid;
    call.protocols.set(name, rule.id);
    states.set(name, rule.args[1]);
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
  for (const { step, op, type, protocols, context, callRule, flowRules } of calls) {
    const id = key(step.alias);
    graph.addNode(id, { kind: 'invocation', operation: op.id, outcome: type, status, source: step.source });
    graph.mergeNode(op.id, { kind: 'operation' });
    edge(id, 'invokes', op.id);
    edge(step.parent ? key(step.parent) : item.id, 'step', id,
      { site: step.site, ...(confirmed && callRule && { rule: callRule }) });
    if (previous) edge(previous, 'before', id);
    previous = id;
    for (const { name, ref } of step.parameters) if (ref) {
      const [source, ...field] = ref.split('.');
      const ruleIds = confirmed && flowRules.get(name);
      edge(key(source), 'dataFlow', id, { field: field.join('.'), parameter: name,
        ...(ruleIds && { rule: ruleIds[0], rules: ruleIds }) });
    }
    for (const [name, rule] of protocols) {
      const state = snapshot => name + '.' + name.split('.').reduce((x, k) => x[k], snapshot);
      if (context.new) {
        const a = state(context.old), b = state(context.new);
        for (const state of [a, b]) graph.mergeNode(state, { kind: 'state' });
        edge(a, 'beforeState', id, confirmed ? { rule } : {});
        edge(id, 'afterState', b, confirmed ? { rule } : {});
      }
    }
  }
}

// Каждая проверка создаёт собственное состояние. replay не изменяет item, IR или проект.
export function simulate(ir, item, graph = new MultiDirectedGraph(), observations) {
  const diagnostics = [], states = new Map(), scopes = new Map(), checked = new Set();
  for (const r of ir.rules) if (r.kind === 'protocol') {
    states.set(r.owner, r.args[0]);
    if (r.args[1]) scopes.set(r.owner, { type: r.args[1] });
  }
  const index = typeIndex(ir);
  let status = 'passed', hits = emptyHits(), calls = [], trace, afterTrace, rejection;
  const pending = [], emptyIterations = new Set();
  const hit = (metric, id) => hits[metric].push(id);
  const expected = item.steps.at(-1)?.action === 'violation' ? item.steps.at(-1) : null;
  const stop = (code, message, step, rule, details) => {
    throw Object.assign(Error(message), { diagnostic: { code, message, source: step.source,
      scenario: item.id, severity: 'error', ...(rule && { rule: rule.id }), ...details }, step });
  };
  function test(rule, call, phase = 'state', defer = false) {
    const expr = predicate(rule);
    if (expr === undefined) return true;
    const ctx = call.context;
    let value;
    const observed = observations && new Set();
    try { value = evaluateCondition(expr, { ...ctx, state: ctx[phase],
      trace: phase === 'new' ? afterTrace : trace, complete: true }, observed); }
    catch (e) { stop('INVALID_CONDITION', e.message, call.step, rule); }
    if (value === null && defer) {
      pending.push([rule, call]);
      return true;
    }
    if (value === null) stop('CONDITION_UNKNOWN', 'Недостаточно данных для ' + rule.id, call.step, rule);
    if (observations) {
      call.comparisons ??= new Map();
      if (!call.comparisons.has(rule.id)) call.comparisons.set(rule.id, observed);
      else for (const comparison of observed) call.comparisons.get(rule.id).add(comparison);
    }
    hit('conditions', rule.id);
    if (hasBranches(rule)) hit('branches', branchId(rule, value));
    return value;
  }

  // Отказ последнего действия не оправдывает пропущенные вызовы, неизвестные
  // условия или неверные результаты в уже завершённой части сценария.
  if (expected && item.steps.slice(0, -2).some(s => s.action === 'call')) {
    const prefix = simulate(ir, { ...item, steps: item.steps.slice(0, -2) });
    if (prefix.scenario.status !== 'passed') {
      const scenario = { ...item, status: prefix.scenario.status, hits: emptyHits() };
      graphTrace(graph, item, [], scenario.status);
      return { graph, diagnostics: prefix.diagnostics, scenario };
    }
  }
  try {
    calls = prepare(ir, item, index, stop);
    trace = calls.map(c => c.context);
    let pos = 0, current;
    for (const step of item.steps) {
      if (step.action === 'state') {
        const name = protocolOf(step.state);
        if (!states.has(name)) stop('UNKNOWN_PROTOCOL', 'Неизвестный протокол ' + name, step);
        if (!step.initial && !current?.protocols.has(name)) {
          stop('UNRELATED_STATE', 'Последний вызов не управляет ' + name, step);
        }
        if (states.get(name) !== step.state) {
          stop('STATE_MISMATCH', 'Ожидалось ' + step.state + ', получено ' + states.get(name), step);
        }
        if (!step.initial) checked.add(current);
      }
      if (step.action !== 'call') continue;
      current = calls[pos++];
      const ctx = current.context;
      ctx.old = ctx.state = snapshot(states);
      for (const r of current.rules) {
        if (r.kind === 'requires' && !test(r, current, 'state', true)) {
          stop('PRECONDITION_FAILED', 'Нарушена предпосылка ' + r.id, step, r);
        }
        if (r.kind === 'invariant' && !test(r, current, 'state', true)) {
          stop('INVARIANT_FAILED', 'Нарушен инвариант до вызова ' + r.id, step, r);
        }
      }
      transitions(current, states, scopes, test, hit, stop);
      ctx.new = snapshot(states);
      if (step.expected) checked.add(current);
      hit('operations', current.op.id);
      if (current.type) hit('outcomes', outcomeId(current.op.id, current.type));
    }
    afterTrace = trace.map(ctx => ({ ...ctx, state: ctx.new }));
    for (const [r, call] of pending) {
      if (!test(r, call)) stop(r.kind === 'requires' ? 'PRECONDITION_FAILED' : 'INVARIANT_FAILED',
        'Условие не выполнено ' + r.id, call.step, r);
    }
    const consumed = new Set();
    for (const call of calls) {
      for (const rule of call.rules) {
        if (rule.kind === 'ensures' && !test(rule, call, 'new')) {
          stop('POSTCONDITION_FAILED', 'Нарушено постусловие ' + rule.id, call.step, rule);
        }
        if (rule.kind === 'invariant' && !test(rule, call, 'new')) {
          stop('INVARIANT_FAILED', 'Нарушен инвариант после вызова ' + rule.id, call.step, rule);
        }
      }
      verifyRelations({ call, calls, consumed, test, hit, stop, index, emptyIterations });
    }
    if (expected) stop('VIOLATION_MISSING', 'Не получено нарушение ' + expected.code, expected);
    for (const c of calls) if (!c.parent && !checked.has(c)) {
      stop('UNCHECKED_CALL', 'Нет проверки вызова ' + c.step.alias, c.step);
    }
  } catch (e) {
    if (!e.diagnostic) throw e;
    if (expected && e.step === item.steps.at(-2) && e.diagnostic.code === expected.code
        && rejectable.has(expected.code)) {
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
  graphTrace(graph, item, calls, status);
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
  const calls = [];
  if (['passed', 'negative'].includes(scenario.status)) simulate(ir, scenario, undefined, calls);
  return calls;
}
