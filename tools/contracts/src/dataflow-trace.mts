import { isDeepStrictEqual } from 'node:util';
import { contractGraph } from './contract-graph.mjs';
import { availableOutcomeIndex, dynamicReturnIndex, inputElements, parameterName, returnPosition } from './parent-flow.mjs';
import { collectionExpr, repeating, stopOutcomes, type CallOptions } from './iterations.mjs';
import { createSimulator } from './trace.mjs';
import { argumentReferences, resultReferences } from './trace-references.mjs';
import { booleanOutcomeValue, matchesOutcome, type CallOutcome } from './call-outcomes.mjs';
import { flowSelector } from './flow-outcomes.mjs';
import { auditStateFlows, stateReference } from './state-flow-audit.mjs';
import type { DataFlowFinding } from './dataflow.mjs';
import type { DataFlowIndex, Site } from './dataflow-links.mjs';
import type { Rule, SourceLocation, Spec } from './model.mjs';
import type { AddEdge, Scenario, ScenarioGraph } from './scenario-model.mjs';

type Edge = NonNullable<Parameters<AddEdge>[3]>;
interface ReturnSeries {
  count: number;
  first: Map<string, number>;
  firstMissingOutcome?: number;
  calls: Map<number, Invocation>;
  stop?: number;
  available?: { count: number; last: Map<string, Invocation> } | null;
}
interface CallSeries {
  calls: Invocation[];
  selected?: Map<CallOutcome | undefined, Invocation[]>;
  positions?: number[] | null;
}
interface Invocation {
  id: string;
  operation: string;
  outcome?: string;
  outcomeValue?: boolean;
  source?: SourceLocation;
  parent: string;
  site?: Site;
  iteration?: number;
  planIndex?: number;
  callIndex?: number;
  returnAt?: number;
  outcomeOrder?: number;
  returnSites?: Map<Site, ReturnSeries>;
  series?: Map<Site, CallSeries>;
}

function availableReturns(series: ReturnSeries, parent: Invocation) {
  const before = parent.returnAt, outcomeOrder = parent.outcomeOrder;
  if (before === undefined || !Number.isSafeInteger(before) || outcomeOrder === undefined || outcomeOrder < 0 ||
      !Number.isSafeInteger(outcomeOrder) || series.calls.size !== series.count) return null;
  const last = new Map<string, Invocation>();
  let count = 0, previous = -1;
  for (let position = 0; position < series.count && position <= series.stop!; position++) {
    const call = series.calls.get(position);
    if (!call || call.callIndex === undefined || !Number.isSafeInteger(call.callIndex) || call.callIndex <= previous) return null;
    if (call.callIndex >= before) break;
    previous = call.callIndex;
    if (call.outcomeOrder === undefined || !Number.isSafeInteger(call.outcomeOrder) || call.outcomeOrder < -1) return null;
    count++;
    if (call.outcome !== undefined && call.outcomeOrder < outcomeOrder) last.set(call.outcome, call);
  }
  return { count, last };
}

function matchesReturnIndex(index: number | string | undefined, edge: Edge, from: Invocation, to: Invocation) {
  const position = from.iteration ?? 0;
  if (!dynamicReturnIndex(index)) return position === (index ?? 0);
  const series = from.site && to.returnSites?.get(from.site), count = edge.returnCount;
  if (!series || count === undefined || !Number.isSafeInteger(count) || count < 1 || count > series.count) return false;
  if (series.firstMissingOutcome !== undefined && series.firstMissingOutcome < count) return false;
  if (series.stop === undefined) {
    series.stop = Infinity;
    for (const outcome of stopOutcomes(from.site!.rule.args[2])) {
      series.stop = Math.min(series.stop, series.first.get(outcome) ?? Infinity);
    }
  }
  if (availableOutcomeIndex(index)) {
    if (series.available === undefined) series.available = availableReturns(series, to);
    const available = series.available;
    return !!available && count === available.count && (index === 'anyOutcome'
      ? position < count && series.calls.get(position) === from && from.outcomeOrder! < to.outcomeOrder!
      : available.last.get(from.outcome!) === from);
  }
  const first = from.outcome === undefined ? undefined : series.first.get(from.outcome);
  return count <= series.stop + 1 && position === returnPosition(index, count, first);
}

function matchesGuard(site: Site | undefined, from: Invocation) {
  const { after, on } = site?.rule.args[2] ?? {};
  if (on === undefined || from.site?.rule.args[0] !== after) return true;
  return matchesOutcome(on, from.outcome, from.outcomeValue);
}

function selectedCalls(series: CallSeries, on?: CallOutcome) {
  if (!series.selected) {
    const ordered = series.calls.sort((a, b) => (a.iteration ?? -1) - (b.iteration ?? -1));
    series.selected = new Map([[undefined, ordered.every((call, i) => call.iteration === i) ? ordered : []]]);
  }
  if (on !== undefined && !series.selected.has(on)) {
    series.selected.set(on, series.selected.get(undefined)!.filter(call => matchesOutcome(on, call.outcome, call.outcomeValue)));
  }
  return series.selected.get(on)!;
}

function matchesFlowPosition(calls: ReadonlyMap<string, Invocation>, from: Invocation, to: Invocation) {
  if (!repeating(from.site?.rule.args[2]) || !repeating(to.site?.rule.args[2])) return true;
  const series = calls.get(from.parent)?.series?.get(from.site!);
  const position = to.iteration;
  if (!series || position === undefined || !Number.isSafeInteger(position) || position < 0) return false;
  // Номер потребителя относится к последовательности после отбора on.
  const on = flowSelector(from.site!.rule.args[0], to.site!.rule);
  return selectedCalls(series, on)[position] === from;
}

// Та же цепочка обходов, что в positions симулятора. Для графа отдельно
// проверяем наличие шагов и их порядковых номеров до восстановления индекса.
function inputPosition(index: DataFlowIndex, parent: Invocation, child: Invocation, site: Site) {
  const series = parent.series, sites = index.scopes.get(parent.operation)?.sites;
  const position = child.iteration;
  const target = series?.get(site);
  if (!series || !sites || !target || position === undefined || selectedCalls(target)[position] !== child) return;
  const stack: { current: CallSeries; before: CallSeries; options: CallOptions; previous: CallOptions }[] = [];
  const seen = new Set<Site>();
  let current = target;
  while (!Object.hasOwn(current, 'positions')) {
    const options: CallOptions = site.rule.args[2] ?? {};
    const before = options.after === undefined ? undefined : sites.get(options.after);
    if (!before) {
      if (options.after !== undefined) current.positions = null;
      break;
    }
    const previous: CallOptions = before.rule.args[2] ?? {};
    if (!isDeepStrictEqual(collectionExpr(options.forEach), collectionExpr(previous.forEach))) break;
    const prior = series.get(before);
    if (!prior || seen.has(before)) { current.positions = null; break; }
    seen.add(site);
    stack.push({ current, before: prior, options, previous });
    site = before;
    current = prior;
  }
  while (stack.length) {
    const { current, before, options: { on }, previous } = stack.pop()!;
    const ordered = selectedCalls(before);
    const count = previous.forEach === undefined && previous.sequence === undefined ? previous.count ?? 1 : undefined;
    if (before.positions === null || !ordered.length || count !== undefined && ordered.length !== count) {
      current.positions = null;
    } else if (on === undefined && previous.stopOn === undefined) {
      current.positions = before.positions;
    } else if (on !== undefined && ordered.some(call => call.outcome === undefined ||
        typeof on === 'boolean' && call.outcome === 'boolean' && booleanOutcomeValue(call.outcome, call.outcomeValue) === undefined)) {
      current.positions = null;
    } else {
      const picked = selectedCalls(before, on), inherited = before.positions;
      current.positions = inherited && picked.some(call => inherited[call.iteration!] === undefined) ? null :
        picked.map(call => inherited ? inherited[call.iteration!] : call.iteration!);
    }
  }
  const mapping = target.positions;
  if (mapping !== null) return mapping === undefined ? position : mapping[position];
}

function matches(index: DataFlowIndex, calls: ReadonlyMap<string, Invocation>, rule: Rule | undefined,
    edge: Edge, from: Invocation, to: Invocation) {
  const { argument, parameter, field = '' } = edge;
  if (!rule || parameter === undefined) return false;
  const { kind, owner, args: [a, b, c, d, via, options] } = rule;
  const source = from.site?.rule.args[0], target = to.site?.rule.args[0];
  if (kind === 'call') {
    // Номер относится ко всему плану. Локальная iteration начинается
    // с нуля для каждого ключа и не определяет позицию в массиве.
    const plan = to.site?.plan, position = to.planIndex;
    if (edge.targetField !== undefined || !plan || to.site?.rule !== rule || position === undefined || !Number.isSafeInteger(position) ||
        position < 0 || edge.planIndex !== position || !to.site.signature.parameters.has(b + '::parameters.' + parameter) ||
        field !== plan.prefix + position + '.args.' + parameter) return false;
    return plan.source
      ? from.parent === to.parent && from.site === plan.source && argument === undefined &&
        from.outcome !== undefined && plan.outcomes!.has(from.outcome)
      : from.id === to.parent && from.operation === owner && argument === plan.argument;
  }
  if (kind === 'inputFlow') {
    if (!index.inputFlows.has(rule.id) || edge.targetField !== d?.targetField ||
        !to.site || from.id !== to.parent || from.operation !== owner || target !== b ||
        argument !== parameterName(a) || c !== to.operation + '::parameters.' + parameter) return false;
    const prefix = d?.field ?? '';
    if (!inputElements(rule, to.site.rule)) return field === prefix;
    const position = inputPosition(index, from, to, to.site);
    return position !== undefined && field === (prefix ? prefix + '.' : '') + position;
  }
  if (argument !== undefined) return false;
  if (kind === 'returnFlow') {
    return index.returnFlows.has(rule.id) && from.parent === to.id && to.operation === owner && source === a && from.outcome === b &&
      to.outcome === c && parameter === 'result' && (edge.result ?? c) === c &&
      field === (d?.field ?? '') && edge.targetField === d?.targetField && matchesReturnIndex(d?.index, edge, from, to);
  }
  if (from.parent !== to.parent || owner !== from.site?.rule.owner || owner !== to.site?.rule.owner) return false;
  const producer = source === a && from.outcome === b;
  const consumer = target === c && d === to.operation + '::parameters.' + parameter;
  if (kind === 'flow') {
    const selection = index.flows.get(rule.id);
    return !!selection && edge.targetField === via?.targetField && source === a &&
      from.outcome !== undefined && selection.outcomes.has(from.outcome) &&
      (!selection.grouped || edge.result === from.outcome) && consumer && field === (via?.field ?? '') &&
      matchesGuard(to.site, from) && matchesFlowPosition(calls, from, to);
  }
  if (kind !== 'derive' || edge.targetField !== undefined || !index.flows.has(rule.id)) return false;
  if (producer && target !== a && target !== c && to.operation === via) {
    return to.site.signature.inputs.has(parameter) && field === (options?.field ?? '') &&
      matchesGuard(to.site, from) && matchesGuard(index.scopes.get(owner)?.sites.get(c), from);
  }
  const expected = to.site.signature.parameters.get(d);
  return consumer && source !== a && source !== c && from.operation === via && field === '' &&
    !!expected && !!from.outcome && index.accepts(expected, from.outcome);
}

interface Options { scenarios?: readonly Scenario[]; graph?: ScenarioGraph }

export function auditTransfers(ir: Spec, index: DataFlowIndex, { scenarios, graph }: Options,
    record: (row: DataFlowFinding) => void) {
  let total = 0, linked = 0, incomplete = false;
  let reproduced: ScenarioGraph | undefined;
  if (!graph && scenarios?.length) {
    const simulator = createSimulator(ir);
    graph = reproduced = contractGraph();
    for (const item of scenarios) {
      if (item.status && item.status !== 'passed' && item.status !== 'parsed') continue;
      if (graph.hasNode(item.id)) { incomplete = true; continue; }
      const { scenario } = simulator.run(item, graph);
      if (item.status === 'passed' && scenario.status !== 'passed') incomplete = true;
    }
  }
  if (!graph) return { total, linked, incomplete };

  // Сценарии могут быть подмножеством общего графа. Статус negative
  // не подтверждает даже рёбра из успешно выполненной части префикса.
  const selected = scenarios && new Set<string>();
  const expectedReturns = scenarios && new Map<string, string>();
  const expectedArguments = scenarios && new Map<string, string>();
  const destinationKey = (target: string, parameter?: string, targetField?: string) =>
    JSON.stringify([target, parameter, targetField]);
  let expectedCalls = 0, expectedEdges = 0;
  for (const scenario of scenarios ?? []) {
    if (scenario.status && scenario.status !== 'passed' && scenario.status !== 'parsed') continue;
    const root = graph.hasNode(scenario.id) && graph.getNodeAttributes(scenario.id);
    if (!root || root.kind !== 'scenario' || root.status !== 'passed') {
      if (scenario.status === 'passed') incomplete = true;
      continue;
    }
    selected!.add(scenario.id);
    for (const step of scenario.steps) if (step.action === 'call') {
      expectedCalls++;
      for (const { ref, targetField } of resultReferences(step.expected)) {
        expectedEdges++;
        expectedReturns!.set(JSON.stringify([scenario.id + '/' + step.alias, targetField]), scenario.id + '/' + ref);
      }
      for (const parameter of step.parameters) for (const { ref, targetField } of argumentReferences(parameter)) {
        expectedEdges++;
        if (targetField) {
          expectedArguments!.set(destinationKey(scenario.id + '/' + step.alias, parameter.name, targetField), ref);
        }
      }
    }
  }
  const calls = new Map<string, Invocation>();
  const scenarioId = (id: string) => id.slice(0, id.lastIndexOf('/'));
  graph.forEachEdge((_, edge, parent, id, caller, node) => {
    if (edge.kind !== 'step' || node.kind !== 'invocation' || node.status !== 'passed') return;
    if (selected && !selected.has(scenarioId(id))) return;
    const site = caller.kind === 'invocation' && edge.site !== undefined
      ? index.scopes.get(caller.operation)?.sites.get(edge.site) : undefined;
    if (caller.kind !== 'scenario' && caller.kind !== 'invocation' ||
        caller.status !== 'passed' || caller.kind !== 'scenario' &&
        (!site || site.signature.op.id !== node.operation || site.rule.id !== edge.rule)) {
      incomplete = true;
      return;
    }
    calls.set(id, { id, operation: node.operation, outcome: node.outcome, outcomeValue: node.outcomeValue, source: node.source,
      parent, site, iteration: edge.iteration, planIndex: edge.planIndex,
      callIndex: node.callIndex, returnAt: node.returnAt, outcomeOrder: node.outcomeOrder });
  });
  for (const call of calls.values()) {
    const { site, outcome, iteration: position } = call;
    if (!site) continue;
    const parent = calls.get(call.parent);
    if (!parent) continue;
    const children = parent.series ??= new Map();
    if (!children.has(site)) children.set(site, { calls: [] });
    children.get(site)!.calls.push(call);
    if (!site.dynamicReturn || position === undefined || !Number.isSafeInteger(position) || position < 0) continue;
    const sites = parent.returnSites ??= new Map<Site, ReturnSeries>();
    if (!sites.has(site)) sites.set(site, { count: 0, first: new Map(), calls: new Map() });
    const series = sites.get(site)!;
    series.count++;
    series.calls.set(position, call);
    if (outcome === undefined) series.firstMissingOutcome = Math.min(position, series.firstMissingOutcome ?? Infinity);
    else series.first.set(outcome, Math.min(position, series.first.get(outcome) ?? Infinity));
  }

  const stateOwners = new Set([...index.stateFlows.values()].map(info => info.rule.owner));
  if (stateOwners.size && !reproduced) {
    if (scenarios) {
      const simulator = createSimulator(ir);
      const evidence: ScenarioGraph = contractGraph();
      for (const item of scenarios) {
        if (!selected?.has(item.id) || evidence.hasNode(item.id) || !item.steps.some(step =>
          step.action === 'call' && stateOwners.has(ir.operationAliases?.[step.op] ?? step.op))) continue;
        if (simulator.run(item, evidence).scenario.status !== 'passed') incomplete = true;
      }
      if (evidence.order) reproduced = evidence;
    } else if ([...calls.values()].some(call => stateOwners.has(call.operation))) incomplete = true;
  }
  const stateAudit = reproduced && stateOwners.size ? auditStateFlows(reproduced, graph, selected) : undefined;
  const stateFlows = stateAudit?.transfers;
  if (stateAudit && !stateAudit.complete) incomplete = true;
  const seenStateFlows = new Set<string>();
  function finding(edge: Edge, from: Invocation, to: Invocation, rule: Rule, site: string, operation: string) {
    const { parameter, argument, field, targetField } = edge, { owner } = rule;
    record({ code: 'DATAFLOW_UNDECLARED', owner, site, operation, rule: rule.id, scenario: scenarioId(to.id),
      from: from.id, to: to.id, parameter, ...(argument !== undefined ? { argument } : { outcome: from.outcome }),
      ...(field && { field }), ...(targetField && { targetField }), source: edge.source ?? to.source ?? rule.source,
      message: owner + ' — нет правила для передачи ' + from.id + ' → ' + to.id + ' (' + site + ', ' + parameter +
        (targetField ? '.' + targetField : '') + ')' });
  }
  let seenEdges = 0;
  const seenArguments = new Set<string>();
  graph.forEachEdge((_, edge, source, target, node) => {
    if (edge.kind !== 'dataFlow') return;
    const from = calls.get(source), to = calls.get(target);
    if (!to) return;
    seenEdges++;
    const sourceAlias = source.slice(source.lastIndexOf('/') + 1);
    const reference = sourceAlias + (edge.argument === undefined ? '' : '::arg.' + edge.argument) +
      (edge.field ? '.' + edge.field : '');
    const returning = from?.parent === target;
    let observed = true;
    if (!returning && edge.targetField !== undefined) {
      const destination = destinationKey(target, edge.parameter, edge.targetField);
      observed = !seenArguments.has(destination) && (!expectedArguments || expectedArguments.get(destination) === reference);
      seenArguments.add(destination);
      if (observed) expectedArguments?.delete(destination);
      else incomplete = true;
    }
    if (node.kind === 'given') return;
    if (!from || scenarioId(source) !== scenarioId(target)) { incomplete = true; return; }
    const stateKey = stateReference(target, edge.parameter, reference, edge.targetField);
    const stateFlow = !returning && stateFlows?.get(stateKey);
    if (stateFlow) {
      if (!seenStateFlows.has(stateKey)) {
        seenStateFlows.add(stateKey);
        total++;
        const info = index.stateFlows.get(stateFlow.rule);
        if (info && observed && stateFlow.verified) linked++;
        else if (info) finding(edge, from, to, info.rule, info.access.site ?? info.rule.owner, info.target.id);
        else incomplete = true;
      }
      return;
    }
    if (!from.site && !to.site) return;
    // У возврата (в том числе вложенного) место вызова находится у
    // источника. Параметр дочерней операции тоже может называться result.
    if (returning && expectedReturns) {
      const reference = source + (edge.field ? '.' + edge.field : '');
      const destination = JSON.stringify([target, edge.targetField ?? '']);
      observed = expectedReturns.get(destination) === reference;
      if (observed) expectedReturns.delete(destination);
      else incomplete = true;
    }
    total++;
    const verified = (id: string) => observed && matches(index, calls, index.rules.get(id), edge, from, to);
    if (edge.rule && verified(edge.rule) || edge.rules?.some(verified)) { linked++; return; }

    const site = returning ? from.site! : (to.site ?? from.site)!;
    const [name, operation] = site.rule.args;
    finding(edge, from, to, site.rule, name, operation);
  });
  if (stateFlows && stateFlows.size > seenStateFlows.size) {
    total += stateFlows.size - seenStateFlows.size;
    incomplete = true;
  }
  if (selected && (expectedCalls !== calls.size || expectedEdges !== seenEdges ||
      expectedReturns!.size || expectedArguments!.size)) incomplete = true;
  return { total, linked, incomplete };
}
