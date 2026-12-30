import { contractGraph } from './contract-graph.mjs';
import { resourceEvents } from './resources.mjs';
import { protocolOf } from './termination.mjs';
import { createSimulator } from './trace.mjs';
import { violationTarget } from './trace-snapshots.mjs';
import type { Diagnostic, Rule, Spec } from './model.mjs';
import type { ResourceEvent } from './resources-model.mjs';
import type { Scenario, ScenarioGraph } from './scenario-model.mjs';

interface Initial {
  protocol: string;
  scope: 'shared' | 'instance';
  state: string;
}
type ProtocolKey = { protocol: string } & ({ scope: 'shared'; instance?: never } | { scope: 'instance'; instance: number });
type Transition = ProtocolKey & { rule: string; from: string; to: string };
type Action = Pick<ResourceEvent, 'kind' | 'resource' | 'rule' | 'scope' | 'instance' | 'applied'>;
interface Step {
  position: number;
  alias: string;
  operation: string;
  transitions: Transition[];
  resources: Action[];
}
interface Journal {
  id: string;
  status: 'passed' | 'negative';
  rejected?: string;
  steps: Step[];
}
export interface SystemReport {
  status: 'evaluated' | 'partial' | 'not-evaluated';
  reason?: string;
  diagnostics: Diagnostic[];
  initial: Initial[];
  resourceEvents: 'included' | 'skipped' | 'partial';
  scenarios: Journal[];
  changes: number;
}
interface Options {
  scenarios?: readonly Scenario[];
  graph?: ScenarioGraph;
  events?: readonly ResourceEvent[];
  eventsPartial?: boolean;
  replaySpec?: Spec;
}

const protocolKey = (protocol: string, instance?: number) => JSON.stringify([protocol, instance]);

// У одного вызова могут меняться несколько протоколов. Порядок рёбер
// Graphology не задаёт соответствия между состояниями до и после вызова.
function catalog(ir: Spec) {
  const initial = new Map<string, Initial>(), rules = new Map<string, Rule>();
  const expected = new Map<string, Set<string>>();
  for (const rule of ir.rules) {
    const { kind, owner, args: [from, , options] } = rule;
    if (kind === 'protocol') {
      initial.set(owner, { protocol: owner, scope: options?.instances === true ? 'instance' : 'shared', state: from });
    } else if (kind === 'transition') {
      rules.set(rule.id, rule);
      if (!expected.has(owner)) expected.set(owner, new Set());
      expected.get(owner)!.add(protocolOf(from));
    }
  }

  function transitions(graph: ScenarioGraph, id: string, operation: string, current: Map<string, string>) {
    const node = graph.hasNode(id) && graph.getNodeAttributes(id);
    if (!node || node.kind !== 'invocation' || node.status !== 'passed' || node.operation !== operation) return;
    const before = new Map<string, { from: string; rule?: string; instance?: number }>();
    const result: Transition[] = [];
    let valid = true;
    graph.forEachInEdge(id, (_, edge, from, _call, source) => {
      if (edge.kind !== 'beforeState') return;
      const protocol = protocolOf(from);
      if (source.kind !== 'state' || before.has(protocol)) valid = false;
      before.set(protocol, { from, rule: edge.rule, instance: edge.instance });
    });
    graph.forEachOutEdge(id, (_, edge, _call, to, _node, target) => {
      if (edge.kind !== 'afterState') return;
      const protocol = protocolOf(to), previous = before.get(protocol), declaration = initial.get(protocol);
      const { instance, rule } = edge, transition = rule && rules.get(rule);
      const key = protocolKey(protocol, instance);
      if (target.kind !== 'state' || !previous || !declaration || !rule || !transition || previous.rule !== rule ||
          previous.instance !== instance || transition.owner !== operation ||
          previous.from !== (current.get(key) ?? declaration.state) ||
          transition.args[0] !== previous.from || transition.args[1] !== to || transition.args[2] !== node.outcome) {
        valid = false;
        return;
      }
      before.delete(protocol);
      current.set(key, to);
      const change = { protocol, from: previous.from, to, rule };
      if (declaration.scope === 'shared' && instance === undefined) result.push({ ...change, scope: 'shared' });
      else if (declaration.scope === 'instance' && instance !== undefined && Number.isSafeInteger(instance) && instance >= 0) {
        result.push({ ...change, scope: 'instance', instance });
      } else valid = false;
    });
    if (valid && !before.size && result.length === (expected.get(operation)?.size ?? 0)) return result;
  }
  return { initial: [...initial.values()], transitions };
}

function byCall(events: readonly ResourceEvent[]) {
  const grouped = new Map<string, Map<string, ResourceEvent[]>>();
  for (const event of events) {
    if (!grouped.has(event.scenario)) grouped.set(event.scenario, new Map());
    const calls = grouped.get(event.scenario)!;
    if (!calls.has(event.alias)) calls.set(event.alias, []);
    calls.get(event.alias)!.push(event);
  }
  return grouped;
}

export function analyzeSystem(ir: Spec, options: Options = {}): SystemReport {
  const { scenarios = [], graph, replaySpec } = options;
  const { initial, transitions } = catalog(ir);
  const { events, eventsPartial } = Object.hasOwn(options, 'events') ? options : resourceEvents(ir, { scenarios, graph, replaySpec });
  const report: SystemReport = {
    status: 'evaluated', diagnostics: [], initial, scenarios: [], changes: 0,
    resourceEvents: !events ? 'skipped' : eventsPartial ? 'partial' : 'included',
  };
  if (!scenarios.length) return { ...report, status: 'not-evaluated', reason: 'no-scenarios' };
  const actions = byCall(events ?? []), unique = new Map<string, boolean>();
  // Псевдонимы и номера экземпляров локальны сценарию. При повторном
  // идентификаторе нельзя однозначно распределить переданные события.
  for (const { id } of scenarios) unique.set(id, !unique.has(id));
  let simulator: ReturnType<typeof createSimulator> | undefined;
  function simulate(item: Scenario) {
    const trace: ScenarioGraph = contractGraph();
    const result = (simulator ??= createSimulator(replaySpec ?? ir)).run(item, trace);
    for (const diagnostic of result.diagnostics) report.diagnostics.push(diagnostic);
    return result;
  }

  function journal(item: Scenario): Journal | undefined {
    if (item.status === 'invalid' || item.status === 'unknown') return;
    let trace = graph ?? simulate(item).graph;
    const root = trace.hasNode(item.id) && trace.getNodeAttributes(item.id);
    if (!root || root.kind !== 'scenario' || root.status !== 'passed' && root.status !== 'negative' ||
        item.status && item.status !== 'parsed' && item.status !== root.status) return;
    const result: Journal = { id: item.id, status: root.status, steps: [] };
    let steps = item.steps;
    if (root.status === 'negative') {
      // В графе отказа нет подтверждённых rule. Даже если постусловие
      // нарушено после перехода, этот вызов не включаем в историю.
      const target = violationTarget(steps);
      if (!target) return;
      result.rejected = target.alias;
      steps = steps.slice(0, steps.lastIndexOf(target)).filter(s => s.action !== 'snapshot' || s.alias !== target.alias);
      if (steps.some(s => s.action === 'call')) {
        const prefix = simulate({ ...item, steps });
        if (prefix.scenario.status !== 'passed') return;
        trace = prefix.graph;
      }
    }
    const calls = actions.get(item.id), current = new Map<string, string>();
    for (const step of steps) {
      if (step.action !== 'call') continue;
      const { alias, op } = step, operation = ir.operationAliases?.[op] ?? op;
      const changes = transitions(trace, item.id + '/' + alias, operation, current);
      if (!changes) return;
      const resources: Action[] = [];
      for (const event of calls?.get(alias) ?? []) {
        const { kind, resource, rule, scope, instance, applied } = event;
        if (event.operation !== operation || applied && scope === 'instance' && instance === undefined) return;
        resources.push({ kind, resource, rule, scope, applied, ...(instance !== undefined && { instance }) });
      }
      calls?.delete(alias);
      result.steps.push({ position: result.steps.length + 1, alias, operation, transitions: changes, resources });
    }
    if (!calls?.size) return result;
  }

  for (const item of scenarios) {
    const count = report.diagnostics.length;
    const entry = unique.get(item.id) && journal(item);
    if (!entry) {
      report.status = 'partial';
      report.reason = 'incomplete-trace';
      if (item.status !== 'invalid' && item.status !== 'unknown' && report.diagnostics.length === count) {
        report.diagnostics.push({ code: 'system.trace', severity: 'warning', scenario: item.id, source: item.source,
          message: 'Не удалось сопоставить вызовы, переходы и события сценария ' + item.id });
      }
      continue;
    }
    report.scenarios.push(entry);
    for (const step of entry.steps) {
      report.changes += step.transitions.length;
      for (const event of step.resources) if (event.applied) report.changes++;
    }
  }
  if (eventsPartial) {
    report.status = 'partial';
    report.reason ??= 'incomplete-resources';
  }
  return report;
}

// Снимок существует только по запросу. Ни граф, ни исходный IR, ни
// служебные индексы не нужны после передачи отчёта через JSON.
export function systemStateAt(report: SystemReport, scenarioId: string, position: number) {
  const scenario = report.scenarios.find(s => s.id === scenarioId);
  if (!scenario || !Number.isSafeInteger(position) || position < 0 || position > scenario.steps.length) return;
  const protocols = new Map<string, ProtocolKey & { state: string }>();
  const resources = new Map<string, Pick<Action, 'resource' | 'scope' | 'instance' | 'rule'> & { alias: string }>();
  for (const { protocol, scope, state } of report.initial) {
    if (scope === 'shared') protocols.set(protocolKey(protocol), { protocol, scope, state });
  }
  for (let i = 0; i < position; i++) {
    const step = scenario.steps[i];
    for (const { from, to, rule, ...key } of step.transitions) {
      protocols.set(protocolKey(key.protocol, key.instance), { ...key, state: to });
    }
    for (const { applied, kind, rule, ...key } of step.resources) {
      if (!applied) continue;
      const id = JSON.stringify([key.scope, key.resource, key.instance]);
      if (kind === 'acquire') resources.set(id, { ...key, rule, alias: step.alias });
      else resources.delete(id);
    }
  }
  return { scenario: scenarioId, position, protocols: [...protocols.values()], resources: [...resources.values()],
    resourceEvents: report.resourceEvents };
}
