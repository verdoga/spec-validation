import { receiverKey, receiverRules } from './receiver.mjs';
import { analyzeBoundaries } from './boundaries.mjs';
import { createSimulator } from './trace.mjs';
import { argumentReferences } from './trace-references.mjs';
import { topology, terminationReport, protocolOf, type ProtocolTopology, type TerminationReport } from './termination.mjs';
import { inputs, visitOperators } from './exploration-values.mjs';
import { extend, pathRecord, witnesses } from './counterexamples.mjs';
import { predicate } from './coverage.mjs';
import { conditionPaths } from './conditions.mjs';
import { inspect } from './expression-check.mjs';
import { orderOps, temporalOps } from './expression-operators.mjs';
import { timingPolicy } from './timing.mjs';
import { budget as meter, unknown as unavailable } from './expression-values.mjs';
import { progressGroup } from './validation-progress.mjs';
import type { Counterexample } from './counterexamples.mjs';
import type { Diagnostic, Operation, Rule, SourceLocation, Spec } from './model.mjs';
import type { CallStep, Scenario, Step, Trace } from './scenario-model.mjs';
import type { Action, Arguments, Failure, Observations, Outcome, Path, SampleBoundaries, SampleLimit,
  SearchLimit, States, Witness, WitnessStep } from './exploration-model.mjs';

type Protocols = ReadonlyMap<string, ProtocolTopology>;
type Scopes = Record<string, unknown>;
// Простое сравнение первых вхождений фиксируется с появлением второго
// события. Для остальных временных охран нужна полная история (null).
type Revisions = Map<string, Set<string> | null>;
interface SearchNode extends Witness {
  key: string;
  states: States;
  scopes: Scopes;
  steps: Step[];
  changed?: string;
  pending?: Set<string> | null;
  events: number | string[];
}
interface ObservedTransition {
  scenario: string;
  alias: string;
  rule: string;
  source?: SourceLocation;
}
interface ProtocolReachability {
  initial: string;
  reachable: string[];
  confirmed: string[];
  unknown: string[];
  unreachable: string[];
  observations: Record<string, ObservedTransition[]>;
  paths: Record<string, { state: string; scenario?: string; steps: WitnessStep[] }>;
}
interface SearchReport {
  status: 'not-evaluated' | 'partial' | 'evaluated';
  reason?: SearchLimit | 'no-protocol' | 'unknown';
  total: number;
  depth: number;
  budget: number;
  attempts: number;
  truncated: boolean;
  limits: SearchLimit[];
  sampleLimits: SampleLimit[];
  independent: boolean;
}
export interface ReachabilityReport extends SearchReport {
  protocols: Record<string, ProtocolReachability>;
  rejected: Record<string, number>;
  confirmed: number;
  unknown: number;
  unreachable: number;
}
export interface CounterexampleReport extends SearchReport {
  results: Counterexample[];
}
interface Skipped { status: 'not-evaluated'; reason: string; total?: 0 }
export interface ExplorationReport {
  termination: TerminationReport | Skipped;
  reachability: ReachabilityReport | Skipped;
  counterexamples: CounterexampleReport | Skipped;
  diagnostics: Diagnostic[];
}
interface SearchSelection {
  termination: boolean;
  reachability: boolean;
  counterexamples: boolean;
}

export interface ExplorationOptions {
  enabled?: SearchSelection;
  boundaries?: SampleBoundaries;
  scenarios?: readonly Scenario[];
  strong?: boolean;
  stage?: string;
  depth?: number;
  budget?: number;
  replaySpec?: Spec;
}

const off: Skipped = { status: 'not-evaluated', reason: 'stage' };
const empty = (name: string): Skipped => ({ status: 'not-evaluated', reason: name, total: 0 });
const byName = <T,>(protocols: Protocols, fn: (p: ProtocolTopology, name: string) => T) =>
  Object.fromEntries<T>(Array.from(protocols, ([name, p]) => [name, fn(p, name)]));

function operations(ir: Spec) {
  const groups = new Map<string, { op: Operation; owned: Rule[]; protocols: Set<string>; starts: Set<string> }>();
  for (const op of ir.operations) groups.set(op.id, { op, owned: [], protocols: new Set(), starts: new Set() });
  const prerequisites = new Set<string>(), revisable: Revisions = new Map();
  let history = false, temporal = false;
  function dependency(rule: Rule, k: string, v: unknown) {
    if (orderOps.has(k) && Array.isArray(v)) {
      temporal = true;
      const indexed = k.endsWith('Each') || v.length > (k === 'within' ? 3 : 2);
      if (indexed) history = true;
      for (let i = 0; i < 2; i++) {
        const event: unknown = v[i];
        const name = event && typeof event === 'object' && 'literal' in event ? event.literal : event;
        if (typeof name === 'string') prerequisites.add(name);
        if (rule.kind !== 'transition' || i !== (k.startsWith('after') ? 0 : 1)) continue;
        if (indexed || typeof name !== 'string') revisable.set(rule.owner, null);
        else {
          if (!revisable.has(rule.owner)) revisable.set(rule.owner, new Set());
          revisable.get(rule.owner)?.add(name);
        }
      }
    }
    if (rule.kind === 'transition' && temporalOps.has(k)) revisable.set(rule.owner, null);
    if (temporalOps.has(k) ||
        (k === 'path' && typeof v === 'string' && /^(?:vars|index)(?:\.|$)/.test(v))) history = true;
  }
  for (const r of ir.rules) {
    const group = groups.get(r.owner);
    if (!group) continue;
    group.owned.push(r);
    if (r.kind === 'waitsFor') prerequisites.add(r.args[0]);
    if (r.kind === 'consumes') history = true;
    visitOperators(timingPolicy(r.kind) ? r.args[0] : predicate(r), (k, v) => dependency(r, k, v));
    if (r.kind !== 'transition') continue;
    const name = protocolOf(r.args[0]);
    group.starts.add(r.args[0]);
    group.protocols.add(name);
  }
  const actions: Action[] = [];
  for (const { op, owned, protocols, starts } of groups.values()) {
    if (protocols.size || prerequisites.has(op.id)) actions.push({ op, owned, protocols: [...protocols], starts });
  }
  // Допускаем проекцию лишь при доказанной локальности всех правил. Даже один
  // общий вызов, зависимость по времени или чужое состояние требуют общего графа.
  const local = !history && !temporal && ir.rules.every(r =>
    ['protocol', 'transition', 'requires', 'ensures', 'invariant', 'receiver'].includes(r.kind)) &&
    actions.every(g => g.protocols.length === 1 && g.owned.every(r => {
      const expr = predicate(r);
      return expr === undefined || conditionPaths(expr).every(path =>
        /^(arg|result|item)(\.|$)/.test(path) ||
        ['state', 'old', 'new'].some(root => path === root + '.' + g.protocols[0]));
    }));
  return { actions, history, prerequisites, local, revisable };
}

function description(call: Trace, rules: Map<string, Rule>, scenario?: Map<string, CallStep>): WitnessStep {
  const transitions = Object.values(call.transitions).map(id => {
    const { args, source } = rules.get(id)!;
    return { rule: id, source, from: args[0], to: args[1] };
  });
  const step = scenario?.get(call.alias);
  const links = step?.parameters.flatMap(parameter => argumentReferences(parameter).map(({ ref, targetField }) =>
    ({ parameter: parameter.name, reference: ref, ...(targetField && { targetField }) })));
  return { operation: call.operation, source: call.source, arguments: { ...call.arg }, outcome: call.type,
    ...(call.result !== undefined && { result: call.result }), transitions,
    ...(call.receiver !== undefined && { receiver: call.receiver }),
    ...(step && { alias: call.alias }), ...(call.parent && { parent: call.parent, site: call.site }),
    ...(links?.length && { links }) };
}

function probe(group: Action, arg: Arguments, outcome: Outcome, prefix: Step[], receiver?: unknown) {
  const alias = '@probe_' + prefix.length;
  // У вызова и его фикстуры разные объекты с одинаковыми координатами.
  // Так можно отличить оба отказа от ошибки на шаге префикса.
  const origin = { ...group.op.source! }, result = { ...origin };
  const call: CallStep = { action: 'call', alias, op: group.op.id, source: origin,
    parameters: Object.entries(arg).map(([name, value]) => ({ name, value })), expected: { ...outcome, source: result },
    ...(receiver !== undefined && { receiver: { value: receiver } }) };
  return { origin, result, sample: { id: 'exploration', name: 'exploration', steps: [...prefix, call] } };
}

function search(ir: Spec, ops: ReadonlyMap<string, Operation>, protocols: Protocols, boundaries: SampleBoundaries, scenarios: readonly Scenario[],
    strong: boolean, depth: number, budget: number, enabled: SearchSelection, replaySpec?: Spec) {
  progressGroup('подготовка поиска путей')?.(0);
  const rules = new Map(ir.rules.map(r => [r.id, r])), receivers = receiverRules(ir.rules);
  const { actions, history, prerequisites, local, revisable } = protocols.size ? operations(ir)
    : { actions: [], history: false, prerequisites: new Set<string>(), local: false, revisable: new Map() as Revisions };
  const byOperation = revisable.size ? new Map(actions.map(g => [g.op.id, g])) : undefined;
  const aliases = new Map<string, Map<string, CallStep>>();
  const samples: Observations = new Map(), sampleLimits: SampleLimit[] = [], limited = new Set<SearchLimit>();
  const simulator = createSimulator(ir), { index } = simulator;
  progressGroup('подготовка примеров для поиска')?.(0);
  const values = inputs(ir, boundaries, strong, limited, samples, sampleLimits, index);
  const independent = protocols.size > 1 && local;
  const choices = independent ? Map.groupBy(actions, g => g.protocols[0]) : null;
  const proof = enabled.counterexamples ? witnesses(protocols, rules) : undefined;
  const initial = byName(protocols, p => p.initial);
  const keyed = new Map([...protocols].filter(([, p]) => p.rule.args[2]?.instances));
  // Состояние экземпляра выбирается после подстановки получателя и аргументов.
  // В памяти поиска храним отличия от начального состояния по каждому ключу.
  // Для протокола с instances в scopes хранится словарь по ключам, для остальных сам аргумент.
  type Instances = Record<PropertyKey, string>;
  function instanceKey(op: Operation, arg: Arguments, scope?: string, receiver?: unknown) {
    if (scope !== undefined && receivers.get(op.id)?.args[0] === scope) {
      const value = index.normalize(receiver, scope, {}).value;
      return receiverKey(value);
    }
    const fields = op.parameters.filter(p => p.type === scope);
    const field = fields.length === 1 && fields[0];
    const value = field ? index.normalize(arg[field.name], field.type, field).value : undefined;
    return meter().key(value);
  }
  function project(node: Pick<SearchNode, 'states' | 'scopes'>, group: Action, arg: Arguments, receiver?: unknown,
      complete = false): States {
    if (!keyed.size) return complete ? { ...initial, ...node.states } : node.states;
    // Для отсева пробы достаточно автоматов с переходами. Остальные
    // состояния понадобятся лишь при проверке контрпримера.
    const states: States = complete ? { ...initial, ...node.states } : Object.create(null);
    const names = complete ? keyed.keys() : group.protocols;
    const keys = new Map<string | undefined, string | typeof unavailable>();
    for (const name of names) {
      const protocol = keyed.get(name);
      if (!protocol) { states[name] = node.states[name]; continue; }
      const { scope, initial } = protocol;
      if (!keys.has(scope)) keys.set(scope, instanceKey(group.op, arg, scope, receiver));
      const key = keys.get(scope)!;
      if (key === unavailable) delete states[name];
      else states[name] = (node.scopes[name] as Instances | undefined)?.[key] ?? initial;
    }
    return states;
  }

  function executable(node: SearchNode, group: Action, states: States, mayChange: boolean, arg?: Arguments,
      receiver?: unknown) {
    return group.protocols.every(name => {
      const instance = keyed.get(name);
      if ((!arg && instance) || group.starts.has(states[name])) return true;
      if (!mayChange || !states[name]) return false;
      // Охрана может сменить состояние, но последняя операция на этом
      // экземпляре и её исход заданы. Отсекаем лишь несовместимые цели.
      const key = instance && instanceKey(group.op, arg!, instance.scope, receiver);
      for (let p = node.path; 'previous' in p; p = p.previous) {
        const { operation, transitions, outcome, arguments: args } = p.step;
        if (!transitions?.some(t => protocolOf(t.from) === name)) continue;
        const action = byOperation!.get(operation)!;
        if (instance && key !== instanceKey(action.op, args, instance.scope, p.step.receiver)) continue;
        return action.owned.some(r => r.kind === 'transition' && r.args[2] === outcome &&
          protocolOf(r.args[1]) === name && group.starts.has(r.args[1]));
      }
      return false;
    });
  }
  const paths = new Map<string, Witness>(), observed = new Map<string, ObservedTransition[]>();
  const layers: (SearchNode[] | undefined)[] = [], seen = new Map<string, number>();

  function mark(state: string, path: Path, scenario?: string) {
    const previous = paths.get(state);
    if (!previous || previous.path.length > path.length) paths.set(state, { path, scenario });
  }

  // Полный порядок нужен для временных операторов. Номер префикса и
  // очередной шаг однозначно задают историю, не копируя её в каждый ключ.
  const prefixes = new Map<string, number>();
  function historyId(previous: number, step: Step) {
    const key = JSON.stringify([previous, step]);
    if (!prefixes.has(key)) prefixes.set(key, prefixes.size + 1);
    return prefixes.get(key)!;
  }
  function pendingEvents(path: Path) {
    if (!revisable.size) return;
    const calls = new Set<string>();
    for (let p = path; 'previous' in p; p = p.previous) calls.add(p.step.operation);
    let events: Set<string> | undefined;
    for (const operation of calls) {
      const pending = revisable.get(operation);
      if (pending === null) return null;
      if (pending) for (const event of pending) if (!calls.has(event)) (events ??= new Set()).add(event);
    }
    return events;
  }
  function enqueue(states: States, scopes: Scopes, path: Path, steps: Step[], scenario?: string, changed?: string,
      previous?: SearchNode['events']) {
    // Пока охрана не определена окончательно, у одинаковых состояний
    // могут различаться аргументы, меняющие выбор ветви при продолжении.
    const pending = pendingEvents(path);
    let events: SearchNode['events'] = 0;
    if (history || pending !== undefined) {
      if (typeof previous === 'number') events = historyId(previous, steps.at(-1)!);
      else for (const step of steps) events = historyId(events, step);
    } else if (prerequisites.size) {
      const prior: string[] = [];
      for (let p = path; 'previous' in p; p = p.previous) {
        if (prerequisites.has(p.step.operation)) prior.push(p.step.operation);
      }
      events = [...new Set(prior.reverse())];
    }
    for (const name of Object.keys(scopes)) if (keyed.has(name)) {
      const entries = scopes[name] as Instances, keys = Object.keys(entries).sort();
      if (keys.length) scopes[name] = Object.fromEntries(keys.map(k => [k, entries[k]]));
      else delete scopes[name];
    }
    // В состоянии хранятся только отличия от начальных значений.
    const delta = Object.keys(states).sort().map(name => [name, states[name]]);
    const key = JSON.stringify([delta, scopes, events]);
    const known = seen.get(key);
    if (known !== undefined && known <= path.length) return;
    seen.set(key, path.length);
    (layers[path.length] ??= []).push({ key, states, scopes, path, steps, scenario, changed, events, pending });
  }
  function advance(states: States, scopes: Scopes, call: Trace, path?: Path, scenario?: string, later?: Set<string>) {
    for (const [name, id] of Object.entries(call.transitions)) {
      const state: string = rules.get(id)!.args[1];
      const scope = protocols.get(name)!.scope;
      const param = scope ? ops.get(call.operation)!.parameters.find(p =>
        p.type === scope && Object.hasOwn(call.arg, p.name)) : undefined;
      if (keyed.has(name)) {
        const key = instanceKey(ops.get(call.operation)!, call.arg, scope, call.receiver);
        if (key === unavailable) throw Error('Подтверждённый переход без ключа экземпляра ' + name);
        // Наблюдаемую трассу читаем целиком до постановки в очередь.
        // Ветвление требует отдельной копии только на синтетическом пути.
        const entries = (scopes[name] ??= Object.create(null)) as Instances;
        if (state === initial[name]) delete entries[key];
        else entries[key] = state;
      } else {
        if (state === initial[name]) delete states[name];
        else states[name] = state;
        if (param) scopes[name] = call.arg[param.name];
      }
      if (later) later.add(state);
      else if (path) mark(state, path, scenario);
    }
  }

  const start: Path = { length: 0 };
  // По наблюдениям одного прогона заново строим и состояния, и путь.
  // Начиная с временной охраны свидетельству нужно продолжение трассы:
  // после усечения тот же вызов может выбрать другой переход.
  function replay(calls: Trace[], scenario?: string, confirmed = true,
      byAlias = scenario === undefined ? undefined : aliases.get(scenario)) {
    let path: Path = start, later: Set<string> | undefined;
    const states: States = Object.create(initial), scopes: Scopes = Object.create(null);
    for (const call of calls) {
      path = extend(path, description(call, rules, byAlias));
      if (confirmed && revisable.has(call.operation)) later ??= new Set();
      advance(states, scopes, call, confirmed ? path : undefined, scenario, later);
    }
    if (later) for (const state of later) mark(state, path, scenario);
    return { path, states, scopes };
  }

  for (const state of Object.values(initial)) mark(state, start);
  enqueue(Object.create(initial), Object.create(null), start, []);
  let replaySimulator: ReturnType<typeof createSimulator> | undefined;
  const replayProgress = progressGroup('повтор сценариев для поиска', 'сценариев просмотрено', scenarios.length);
  let scenariosProcessed = 0;
  for (const scenario of scenarios) {
    replayProgress?.(scenariosProcessed++);
    if (scenario.status !== 'passed') continue;
    const byAlias = new Map(scenario.steps.filter(s => s.action === 'call').map(s => [s.alias, s]));
    replaySimulator ??= replaySpec ? createSimulator(replaySpec) : simulator;
    const calls = replaySimulator.calls(scenario);
    const { path, states, scopes } = replay(calls, scenario.id, true, byAlias);
    for (const call of calls) {
      if (!samples.has(call.operation)) samples.set(call.operation, []);
      samples.get(call.operation)!.push({ arg: call.arg, result: call.result,
        ...(call.receiver !== undefined && { receiver: call.receiver }) });
      if (enabled.reachability) for (const id of Object.values(call.transitions)) {
        const state: string = rules.get(id)!.args[1];
        if (!observed.has(state)) observed.set(state, []);
        observed.get(state)!.push({ scenario: scenario.id, alias: call.alias, rule: id, source: call.source });
      }
    }
    if (path.length && path.length <= depth) {
      if (revisable.size) aliases.set(scenario.id, byAlias);
      enqueue(states, scopes, path, scenario.steps, scenario.id);
    }
  }

  let attempts = 0;
  const searchProgress = progressGroup('поиск путей', 'проб', undefined, budget);
  const rejected = new Map<string, number>();
  function* frontier() {
    for (let i = 0; i < layers.length; i++) {
      const layer = layers[i];
      layers[i] = undefined;
      if (layer) yield* layer;
    }
  }
  outer: for (const node of frontier()) {
    if (seen.get(node.key)! < node.path.length) continue;
    const runner = node.scenario === undefined ? simulator : replaySimulator ?? simulator;
    for (const group of (choices && node.changed ? choices.get(node.changed)! : actions)) {
      searchProgress?.(attempts, group.op.id);
      const mayChange = node.pending === null || node.pending?.has(group.op.id) === true;
      if (!executable(node, group, node.states, mayChange)) continue;
      if (independent) {
        // В порядке BFS первая проба локального состояния и ключа уже имеет
        // кратчайший префикс. Очерёдность действий других автоматов несущественна.
        const [name] = group.protocols;
        const key = JSON.stringify([node.states[name], Object.hasOwn(node.scopes, name), node.scopes[name]]);
        group.expanded ??= new Set();
        if (group.expanded.has(key)) continue;
        group.expanded.add(key);
      }
      if (node.path.length >= depth) { limited.add('depth'); continue; }
      group.samples ??= values(group.op);
      for (const receiver of group.samples.receivers) for (const arg of group.samples.args) {
        const selected = project(node, group, arg, receiver);
        if (keyed.size && !executable(node, group, selected, mayChange, arg, receiver)) continue;
        const failures: Failure[] = [];
        let failedPrefix: Trace[] | undefined;
        let accepted = false;
        for (const outcome of group.samples.outcomes) {
          if (attempts === budget) { limited.add('budget'); break outer; }
          searchProgress?.(attempts, group.op.id);
          attempts++;
          const { sample, origin, result } = probe(group, arg, outcome, node.steps, receiver);
          const passed: Trace[] = [];
          const trial = mayChange && proof ? runner.probe(sample) : runner.run(sample, undefined, passed);
          const calls = 'observations' in trial ? trial.observations : passed;
          const diagnostic: Diagnostic | undefined = trial.diagnostics[0];
          if (diagnostic?.code === 'CONDITION_UNKNOWN') {
            if (diagnostic.source === origin) group.unknown ??= diagnostic;
            if (diagnostic.source === result) group.unknown ??= { ...diagnostic, path: 'result' };
          }
          if (trial.scenario.status !== 'passed') {
            // Заведомо недопустимый результат не входит в выборку для
            // сравнения отказов. Неизвестный результат исключать нельзя.
            if (proof && !(diagnostic?.source === result && diagnostic.code === 'INVARIANT_FAILED')) {
              const last = mayChange && diagnostic?.source === origin ? calls.at(-1) : undefined;
              if (!failures.length && last?.source === origin) failedPrefix = calls.slice(0, -1);
              failures.push({ outcome, diagnostic, origin, old: last?.old });
            }
            if (enabled.reachability && diagnostic) rejected.set(diagnostic.code, (rejected.get(diagnostic.code) ?? 0) + 1);
            continue;
          }
          group.confirmed = accepted = true;
          const call = calls.at(-1)!, [changed] = group.protocols;
          if (mayChange) {
            const { path, states, scopes } = replay(calls, node.scenario);
            enqueue(states, scopes, path, sample.steps, node.scenario, changed, node.events);
            continue;
          }
          const states: States = Object.create(initial);
          if (!independent) Object.assign(states, node.states);
          const scopes: Scopes = Object.create(null);
          if (!independent) Object.assign(scopes, node.scopes);
          else if (Object.hasOwn(node.scopes, changed)) scopes[changed] = node.scopes[changed];
          for (const name of group.protocols) if (keyed.has(name) && Object.hasOwn(scopes, name)) {
            scopes[name] = { ...scopes[name] as Instances };
          }
          const path = extend(node.path, description(call, rules));
          advance(states, scopes, call, path, node.scenario);
          enqueue(states, scopes, path, sample.steps, node.scenario, changed, node.events);
        }
        if (proof && !accepted && failures.length) {
          const [name] = group.protocols;
          // Префикс отказа нужен только для самого контрпримера. Он не
          // подтверждает достижимость состояний и не попадает в очередь.
          const prefix = failedPrefix ? replay(failedPrefix, node.scenario, false) : node;
          const states = independent ? { [name]: selected[name] } : project(prefix, group, arg, receiver, true);
          if (failedPrefix && !group.protocols.every(name => group.starts.has(states[name]))) continue;
          proof.failure({ path: prefix.path, scenario: node.scenario, states }, group, arg, failures, receiver);
        }
      }
    }
  }
  progressGroup('сведение результатов поиска', 'проб', undefined, budget)?.(attempts);
  // Отказ другой пробы и достижение того же состояния другим действием
  // не подтверждают вызов, остановленный из-за нехватки данных.
  for (const { op, unknown, confirmed } of actions) {
    if (!unknown || confirmed || samples.has(op.id)) continue;
    const rule = unknown.rule === undefined ? undefined : rules.get(unknown.rule);
    limited.add('condition-unknown');
    sampleLimits.push({ limit: 'condition-unknown', operation: op.id, source: rule?.source ?? op.source,
      reason: unknown.code, ...(unknown.path && { path: unknown.path }), ...(rule && { rule: rule.id,
        paths: rule.kind === 'snapshot' ? ['old.data', 'new.data'] :
          conditionPaths(timingPolicy(rule.kind) ? rule.args[0] : predicate(rule)) }) });
  }
  // Для контрпримеров нужен тот же обход, но не таблицы наблюдений и маршрутов.
  const details = new Map<string, ProtocolReachability>();
  let confirmed = 0, unknown = 0, unreachable = 0;
  for (const [name, { report }] of protocols) {
    const observedStates: string[] = [], unconfirmed: string[] = [];
    for (const state of report.reachable) {
      const entry = paths.get(state);
      if (entry) {
        proof?.trap(name, state, entry);
        if (enabled.reachability) observedStates.push(state);
      } else {
        unknown++;
        if (enabled.reachability) unconfirmed.push(state);
      }
    }
    if (!enabled.reachability) continue;
    confirmed += observedStates.length;
    unreachable += report.unreachable.length;
    const routes = observedStates.map(state => {
      const {path, scenario} = paths.get(state)!;
      return [state, pathRecord({state}, path, scenario ? {scenario} : {})] as const;
    });
    details.set(name, { initial:report.initial, reachable:report.reachable, confirmed:observedStates, unknown:unconfirmed,
      unreachable:report.unreachable,
      observations:Object.fromEntries(observedStates.filter(x => observed.has(x)).map(x => [x, observed.get(x)!] as const)),
      paths:Object.fromEntries(routes) });
  }
  const truncated = limited.size > 0;
  const status = !protocols.size ? 'not-evaluated' : truncated || unknown ? 'partial' : 'evaluated';
  const reason = !protocols.size ? 'no-protocol' : limited.values().next().value ?? (unknown ? 'unknown' : undefined);
  const limits: Omit<SearchReport, 'total'> = { status, ...(reason && { reason }), depth, budget, attempts, truncated,
    limits: [...limited], sampleLimits, independent };
  const { results, diagnostics } = proof?.finish() ?? {results:[], diagnostics:[]};
  return {
    reachability: enabled.reachability ? { ...limits, total: confirmed + unknown + unreachable, confirmed, unknown, unreachable,
      protocols: Object.fromEntries(details), rejected: Object.fromEntries(rejected) } : off,
    counterexamples: proof ? { ...limits, total: results.length, results } : off, diagnostics,
  };
}

/** Проверяет топологию и ищет кратчайшие наблюдения в ограниченной области. */
export function exploreBehavior(ir: Spec | null | undefined, { boundaries, scenarios = [], strong = false, stage,
    depth = strong ? 12 : 6, budget = strong ? 5000 : 500, enabled = {
      termination: stage !== 'reachability' && stage !== 'counterexamples',
      reachability: stage !== 'termination' && stage !== 'counterexamples',
      counterexamples: stage !== 'termination' && stage !== 'reachability',
    }, replaySpec }: ExplorationOptions = {},
    onSearch?: () => void): ExplorationReport {
  for (const n of [depth, budget]) {
    if (!Number.isSafeInteger(n) || n < 0) throw new RangeError('Некорректная глубина или бюджет поиска');
  }
  if (!ir) return { termination: empty('no-spec'), reachability: empty('no-spec'),
    counterexamples: empty('no-spec'), diagnostics: [] };
  progressGroup('топология протоколов')?.(0);
  const protocols = topology(ir);
  const termination = enabled.termination ? terminationReport(protocols) : off;
  if (!enabled.reachability && !enabled.counterexamples) {
    if (stage !== 'termination') return { termination, reachability: off, counterexamples: off, diagnostics: [] };
    const diagnostics = [...protocols.values()].filter(p => p.report.withoutExit.length).map<Diagnostic>(p => ({
      severity: 'warning', code: 'termination.no-exit', source: p.rule.source, rule: p.rule.id,
      message: 'В графе нет пути к окончанию из ' + p.report.withoutExit.join(', '),
    }));
    return { termination, reachability: off, counterexamples: off, diagnostics };
  }
  onSearch?.();
  // При прямом вызове вход мог не пройти analyzeSpec. Каждая ошибка
  // оставляет возможные непроверенные поддеревья. Не используем их
  // при обходе зависимостей времени, сборе подсказок и исполнении проб.
  const ops = new Map(ir.operations.map(op => [op.id, op]));
  const rulesProgress = progressGroup('проверка условий для поиска', 'правил', ir.rules.length);
  let rulesProcessed = 0;
  for (const rule of ir.rules) {
    rulesProgress?.(rulesProcessed++, ops.has(rule.owner) ? rule.owner : undefined, rule.subject?.name, rule.id);
    const policy = timingPolicy(rule.kind);
    const expr = policy ? rule.args[0] : predicate(rule);
    if (expr === undefined) continue;
    const [issue] = inspect(expr, undefined, !policy).diagnostics;
    if (!issue) continue;
    return { termination, reachability: empty(issue.code), counterexamples: empty(issue.code),
      diagnostics: [{ ...issue, rule: rule.id, source: rule.source }] };
  }
  boundaries ??= analyzeBoundaries(ir, scenarios, { strong, replaySpec });
  const result = search(ir, ops, protocols, boundaries, scenarios, strong, depth, budget, enabled, replaySpec);
  return { ...result, termination };
}
