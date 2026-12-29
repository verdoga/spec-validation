import { analyzeBoundaries } from './boundaries.mjs';
import { createSimulator } from './trace.mjs';
import { topology, terminationReport, protocolOf } from './termination.mjs';
import { inputs } from './exploration-values.mjs';
import { extend, pathRecord, witnesses } from './counterexamples.mjs';
import { predicate } from './coverage.mjs';
import { conditionPaths } from './conditions.mjs';
import { inspect } from './expression-check.mjs';
import { orderOps } from './expression-operators.mjs';
import { timingPolicy } from './timing.mjs';
import { budget as meter, unknown as unavailable } from './expression-values.mjs';

const off = { status: 'not-evaluated', reason: 'stage' };
const empty = name => ({ status: 'not-evaluated', reason: name, total: 0 });
const byName = (protocols, fn) => Object.fromEntries([...protocols].map(([name, p]) => [name, fn(p, name)]));

function operations(ir) {
  const groups = new Map(ir.operations.map(op => [op.id, { op, owned: [], protocols: new Set(), starts: new Set() }]));
  const prerequisites = new Set();
  let history = false, temporal = false;
  function inspect(expr) {
    if (!expr || typeof expr !== 'object' || 'literal' in expr) return;
    for (const [k, v] of Object.entries(expr)) {
      if (orderOps.has(k)) {
        temporal = true;
        if (k.endsWith('Each') || v.length > (k === 'within' ? 3 : 2)) history = true;
        for (const event of v.slice(0, 2)) {
          const name = event?.literal ?? event;
          if (typeof name === 'string') prerequisites.add(name);
        }
      }
      if (['next', 'until', 'always', 'eventually'].includes(k) ||
          (k === 'path' && /^(?:vars|index)(?:\.|$)/.test(v))) history = true;
      inspect(v);
    }
  }
  for (const r of ir.rules) {
    const group = groups.get(r.owner);
    if (!group) continue;
    group.owned.push(r);
    if (r.kind === 'waitsFor') prerequisites.add(r.args[0]);
    if (r.kind === 'consumes') history = true;
    inspect(timingPolicy(r.kind) ? r.args[0] : predicate(r));
    if (r.kind !== 'transition') continue;
    const name = protocolOf(r.args[0]);
    group.starts.add(r.args[0]);
    group.protocols.add(name);
  }
  const actions = [...groups.values()].filter(g => g.protocols.size || prerequisites.has(g.op.id));
  for (const group of actions) group.protocols = [...group.protocols];
  // Допускаем проекцию лишь при доказанной локальности всех правил. Даже один
  // общий вызов, зависимость по времени или чужое состояние требуют общего графа.
  const local = !history && !temporal && ir.rules.every(r =>
    ['protocol', 'transition', 'requires', 'ensures', 'invariant'].includes(r.kind)) &&
    actions.every(g => g.protocols.length === 1 && g.owned.every(r => {
      const expr = predicate(r);
      return expr === undefined || conditionPaths(expr).every(path =>
        /^(arg|result|item)(\.|$)/.test(path) ||
        ['state', 'old', 'new'].some(root => path === root + '.' + g.protocols[0]));
    }));
  return { actions, history, prerequisites, local };
}

function executable(group, states, deferred) {
  return group.protocols.every(name => deferred?.has(name) || group.starts.has(states[name]));
}

function description(call, rules, scenario) {
  const transitions = Object.values(call.transitions).map(id => {
    const { args, source } = rules.get(id);
    return { rule: id, source, from: args[0], to: args[1] };
  });
  const step = scenario?.get(call.alias);
  const links = step?.parameters.filter(p => p.ref).map(p => ({ parameter: p.name, reference: p.ref }));
  return { operation: call.operation, source: call.source, arguments: { ...call.arg }, outcome: call.type,
    ...(call.result !== undefined && { result: call.result }), transitions,
    ...(scenario && { alias: call.alias }), ...(call.parent && { parent: call.parent, site: call.site }),
    ...(links?.length && { links }) };
}

function probe(group, arg, outcome, prefix) {
  const alias = '@probe_' + prefix.length;
  const call = { action: 'call', alias, op: group.op.id, source: { ...group.op.source },
    parameters: Object.entries(arg).map(([name, value]) => ({ name, value })), expected: outcome };
  return { id: 'exploration', name: 'exploration', steps: [...prefix, call] };
}

function search(ir, protocols, boundaries, scenarios, strong, depth, budget) {
  const rules = new Map(ir.rules.map(r => [r.id, r]));
  const { actions, history, prerequisites, local } = protocols.size ? operations(ir)
    : { actions: [], history: false, prerequisites: new Set() };
  const ops = new Map(ir.operations.map(op => [op.id, op]));
  const samples = new Map(), sampleLimits = [], limited = new Set();
  const simulator = createSimulator(ir), { index } = simulator;
  const values = inputs(ir, boundaries, strong, limited, samples, sampleLimits, index);
  const independent = protocols.size > 1 && local;
  const choices = independent ? Map.groupBy(actions, g => g.protocols[0]) : null;
  const proof = witnesses(protocols, rules);
  const initial = byName(protocols, p => p.initial);
  const keyed = new Map([...protocols].filter(([, p]) => p.rule.args[2]?.instances));
  // Состояние экземпляра выбирается только после подстановки аргументов.
  // В памяти поиска храним отличия от начального состояния по каждому ключу.
  function project(node, group, arg, complete = false) {
    if (!keyed.size) return complete ? { ...initial, ...node.states } : node.states;
    // Для отсева пробы достаточно автоматов с переходами. Остальные
    // состояния понадобятся лишь при проверке контрпримера.
    const states = complete ? { ...initial, ...node.states } : Object.create(null);
    const names = complete ? keyed.keys() : group.protocols;
    const keys = new Map();
    for (const name of names) {
      const protocol = keyed.get(name);
      if (!protocol) { states[name] = node.states[name]; continue; }
      const { scope, initial } = protocol;
      if (!keys.has(scope)) {
        const fields = group.op.parameters.filter(p => p.type === scope);
        const field = fields.length === 1 && fields[0];
        const value = field ? index.normalize(arg[field.name], scope, field).value : undefined;
        keys.set(scope, meter().key(value));
      }
      const key = keys.get(scope);
      if (key === unavailable) delete states[name];
      else states[name] = node.scopes[name]?.[key] ?? initial;
    }
    return states;
  }
  const paths = new Map(), observed = new Map(), layers = [], seen = new Map();

  function mark(state, path, scenario) {
    if (!paths.has(state) || paths.get(state).path.length > path.length) {
      paths.set(state, { path, scenario });
    }
  }

  // Полный порядок нужен для временных операторов. Номер префикса и
  // очередной шаг однозначно задают историю, не копируя её в каждый ключ.
  const prefixes = new Map();
  function historyId(previous, step) {
    const key = JSON.stringify([previous, step]);
    if (!prefixes.has(key)) prefixes.set(key, prefixes.size + 1);
    return prefixes.get(key);
  }
  function enqueue(states, scopes, path, steps, scenario, changed, previous) {
    let events = 0;
    if (history) {
      if (previous !== undefined) events = historyId(previous, steps.at(-1));
      else for (const step of steps) events = historyId(events, step);
    } else if (prerequisites.size) {
      const prior = [];
      for (let p = path; p.length; p = p.previous) {
        if (prerequisites.has(p.step.operation)) prior.push(p.step.operation);
      }
      events = [...new Set(prior.reverse())];
    }
    for (const name of Object.keys(scopes)) if (keyed.has(name)) {
      const entries = scopes[name], keys = Object.keys(entries).sort();
      if (keys.length) scopes[name] = Object.fromEntries(keys.map(k => [k, entries[k]]));
      else delete scopes[name];
    }
    // В состоянии хранятся только отличия от начальных значений.
    const delta = Object.keys(states).sort().map(name => [name, states[name]]);
    const key = JSON.stringify([delta, scopes, events]);
    if (seen.get(key) <= path.length) return;
    seen.set(key, path.length);
    (layers[path.length] ??= []).push({ key, states, scopes, path, steps, scenario, changed, events });
  }
  function advance(states, scopes, path, call, scenario) {
    for (const [name, id] of Object.entries(call.transitions)) {
      const state = rules.get(id).args[1];
      const scope = protocols.get(name).scope;
      const param = scope && ops.get(call.operation).parameters.find(p =>
        p.type === scope && Object.hasOwn(call.arg, p.name));
      if (keyed.has(name)) {
        const key = meter().key(call.arg[param.name]);
        // Наблюдаемую трассу читаем целиком до постановки в очередь.
        // Ветвление требует отдельной копии только на синтетическом пути.
        const entries = scopes[name] ??= Object.create(null);
        if (state === initial[name]) delete entries[key];
        else entries[key] = state;
      } else {
        if (state === initial[name]) delete states[name];
        else states[name] = state;
        if (param) scopes[name] = call.arg[param.name];
      }
      mark(state, path, scenario);
    }
  }

  const start = { length: 0 };
  for (const state of Object.values(initial)) mark(state, start);
  enqueue(Object.create(initial), Object.create(null), start, []);
  for (const scenario of scenarios) {
    if (scenario.status !== 'passed') continue;
    let path = start;
    const states = Object.create(initial), scopes = Object.create(null);
    const byAlias = new Map(scenario.steps.filter(s => s.action === 'call').map(s => [s.alias, s]));
    for (const call of simulator.calls(scenario)) {
      if (!samples.has(call.operation)) samples.set(call.operation, []);
      samples.get(call.operation).push({ arg: call.arg, result: call.result });
      path = extend(path, description(call, rules, byAlias));
      advance(states, scopes, path, call, scenario.id);
      for (const id of Object.values(call.transitions)) {
        const state = rules.get(id).args[1];
        if (!observed.has(state)) observed.set(state, []);
        observed.get(state).push({ scenario: scenario.id, alias: call.alias, rule: id, source: call.source });
      }
    }
    if (path.length && path.length <= depth) enqueue(states, scopes, path, scenario.steps, scenario.id);
  }

  let attempts = 0;
  const rejected = new Map();
  function* frontier() {
    for (let i = 0; i < layers.length; i++) {
      const layer = layers[i];
      layers[i] = undefined;
      if (layer) yield* layer;
    }
  }
  outer: for (const node of frontier()) {
    if (seen.get(node.key) < node.path.length) continue;
    for (const group of (independent && node.changed ? choices.get(node.changed) : actions)) {
      if (!executable(group, node.states, keyed)) continue;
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
      for (const arg of group.samples.args) {
        const selected = project(node, group, arg);
        if (keyed.size && !executable(group, selected)) continue;
        const failures = [];
        for (const outcome of group.samples.outcomes) {
          if (attempts === budget) { limited.add('budget'); break outer; }
          attempts++;
          const sample = probe(group, arg, outcome, node.steps);
          const calls = [];
          const trial = simulator.run(sample, undefined, calls);
          const diagnostic = trial.diagnostics[0], origin = sample.steps.at(-1).source;
          if (diagnostic?.code === 'CONDITION_UNKNOWN' && diagnostic.source === origin) {
            group.unknown ??= diagnostic;
          }
          if (trial.scenario.status !== 'passed') {
            failures.push({ outcome, diagnostic, origin });
            if (diagnostic) rejected.set(diagnostic.code, (rejected.get(diagnostic.code) ?? 0) + 1);
            continue;
          }
          group.confirmed = true;
          const call = calls.at(-1), [changed] = group.protocols;
          const states = Object.create(initial);
          if (!independent) Object.assign(states, node.states);
          const scopes = Object.create(null);
          if (!independent) Object.assign(scopes, node.scopes);
          else if (Object.hasOwn(node.scopes, changed)) scopes[changed] = node.scopes[changed];
          for (const name of group.protocols) if (keyed.has(name) && Object.hasOwn(scopes, name)) {
            scopes[name] = { ...scopes[name] };
          }
          const path = extend(node.path, description(call, rules));
          advance(states, scopes, path, call, node.scenario);
          enqueue(states, scopes, path, sample.steps, node.scenario, changed, node.events);
        }
        if (failures.length && failures.length === group.samples.outcomes.length) {
          const [name] = group.protocols;
          const states = independent ? { [name]: selected[name] } : project(node, group, arg, true);
          proof.failure({ ...node, states }, group, arg, failures);
        }
      }
    }
  }
  // Отказ другой пробы и достижение того же состояния другим действием
  // не подтверждают вызов, остановленный из-за нехватки данных.
  for (const { op, unknown, confirmed } of actions) {
    if (!unknown || confirmed || samples.has(op.id)) continue;
    const rule = rules.get(unknown.rule);
    limited.add('condition-unknown');
    sampleLimits.push({ limit: 'condition-unknown', operation: op.id, source: rule?.source ?? op.source,
      reason: unknown.code, ...(rule && { rule: rule.id,
        paths: rule.kind === 'snapshot' ? ['old.data', 'new.data'] :
          conditionPaths(timingPolicy(rule.kind) ? rule.args[0] : predicate(rule)) }) });
  }
  const details = byName(protocols, (p, name) => {
    const { initial, reachable, unreachable } = p.report;
    const confirmed = reachable.filter(x => paths.has(x)), unknown = reachable.filter(x => !paths.has(x));
    const routes = confirmed.map(state => {
      const entry = paths.get(state), { path, scenario } = entry;
      proof.trap(name, state, entry);
      return [state, pathRecord({ state }, path, scenario && { scenario })];
    });
    return { initial, reachable, confirmed, unknown, unreachable,
      observations: Object.fromEntries(confirmed.filter(x => observed.has(x)).map(x => [x, observed.get(x)])),
      paths: Object.fromEntries(routes) };
  });
  const sum = key => Object.values(details).reduce((n, p) => n + p[key].length, 0);
  const confirmed = sum('confirmed'), unknown = sum('unknown'), unreachable = sum('unreachable');
  const truncated = limited.size > 0;
  const status = !protocols.size ? 'not-evaluated' : truncated || unknown ? 'partial' : 'evaluated';
  const reason = !protocols.size ? 'no-protocol' : [...limited][0] ?? (unknown ? 'unknown' : undefined);
  const limits = { status, ...(reason && { reason }), depth, budget, attempts, truncated,
    limits: [...limited], sampleLimits, independent };
  const { results, diagnostics } = proof.finish();
  return {
    reachability: { ...limits, total: confirmed + unknown + unreachable, confirmed, unknown, unreachable,
      protocols: details, rejected: Object.fromEntries(rejected) },
    counterexamples: { ...limits, total: results.length, results }, diagnostics,
  };
}

/** Проверяет топологию и ищет кратчайшие наблюдения в ограниченной области. */
export function exploreBehavior(ir, { boundaries, scenarios = [], strong = false, stage,
    depth = strong ? 12 : 6, budget = strong ? 5000 : 500 } = {}, onSearch) {
  for (const n of [depth, budget]) {
    if (!Number.isSafeInteger(n) || n < 0) throw new RangeError('Некорректная глубина или бюджет поиска');
  }
  if (!ir) return { termination: empty('no-spec'), reachability: empty('no-spec'),
    counterexamples: empty('no-spec'), diagnostics: [] };
  const protocols = topology(ir);
  const termination = terminationReport(protocols);
  if (stage === 'termination') {
    const diagnostics = [...protocols.values()].filter(p => p.report.withoutExit.length).map(p => ({
      severity: 'warning', code: 'termination.no-exit', source: p.rule.source, rule: p.rule.id,
      message: 'В графе нет пути к окончанию из ' + p.report.withoutExit.join(', '),
    }));
    return { termination, reachability: off, counterexamples: off, diagnostics };
  }
  onSearch?.();
  // При прямом вызове вход мог не пройти analyzeSpec. Каждая ошибка
  // оставляет возможные непроверенные поддеревья. Не используем их
  // при обходе зависимостей времени, сборе подсказок и исполнении проб.
  for (const rule of ir.rules) {
    const policy = timingPolicy(rule.kind);
    const expr = policy ? rule.args[0] : predicate(rule);
    if (expr === undefined) continue;
    const [issue] = inspect(expr, undefined, !policy).diagnostics;
    if (!issue) continue;
    return { termination, reachability: empty(issue.code), counterexamples: empty(issue.code),
      diagnostics: [{ ...issue, rule: rule.id, source: rule.source }] };
  }
  boundaries ??= analyzeBoundaries(ir, scenarios, { strong });
  const result = search(ir, protocols, boundaries, scenarios, strong, depth, budget);
  if (stage === 'reachability') return { termination: off, reachability: result.reachability,
    counterexamples: off, diagnostics: [] };
  if (stage === 'counterexamples') return { ...result, termination: off, reachability: off };
  return { ...result, termination };
}
