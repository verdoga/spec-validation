import { analyzeBoundaries } from './boundaries.mjs';
import { simulate, traceCalls } from './trace.mjs';
import { topology, terminationReport, protocolOf } from './termination.mjs';
import { inputs } from './exploration-values.mjs';
import { witnesses } from './counterexamples.mjs';
import { predicate } from './coverage.mjs';

const off = { status: 'not-evaluated', reason: 'stage' };
const empty = name => ({ status: 'not-evaluated', reason: name, total: 0 });
const byName = (protocols, fn) => Object.fromEntries([...protocols].map(([name, p]) => [name, fn(p, name)]));

function operations(ir) {
  const groups = new Map(ir.operations.map(op => [op.id, { op, owned: [], protocols: [] }]));
  const prerequisites = new Set();
  let history = false;
  function inspect(expr) {
    if (!expr || typeof expr !== 'object' || 'literal' in expr) return;
    for (const [k, v] of Object.entries(expr)) {
      if (['before', 'after', 'within'].includes(k)) {
        for (const name of v.slice(0, 2)) if (typeof name === 'string') prerequisites.add(name);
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
    inspect(predicate(r));
    if (r.kind !== 'transition') continue;
    const name = protocolOf(r.args[0]);
    if (!group.protocols.includes(name)) group.protocols.push(name);
  }
  const actions = [...groups.values()].filter(g => g.protocols.length || prerequisites.has(g.op.id));
  return { actions, history, prerequisites };
}

function executable(group, states) {
  return group.protocols.every(name => group.owned.some(r =>
    r.kind === 'transition' && r.args[0] === states[name]));
}

function description(call, rules, scenario) {
  const transitions = Object.values(call.transitions).map(id => {
    const { args, source } = rules.get(id);
    return { rule: id, source, from: args[0], to: args[1] };
  });
  const step = scenario?.steps.find(s => s.action === 'call' && s.alias === call.alias);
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
  const { actions, history, prerequisites } = protocols.size ? operations(ir)
    : { actions: [], history: false, prerequisites: new Set() };
  const ops = new Map(ir.operations.map(op => [op.id, op]));
  const limited = new Set(), values = inputs(ir, boundaries, strong, limited);
  const proof = witnesses(protocols, rules);
  const initial = byName(protocols, p => p.initial);
  const paths = new Map(), observed = new Map(), layers = [], seen = new Map();

  function mark(state, steps, scenario) {
    if (!paths.has(state) || paths.get(state).steps.length > steps.length) {
      paths.set(state, { state, steps, ...(scenario && { scenario }) });
    }
  }
  function enqueue(states, scopes, path, steps, scenario) {
    // У before/after важен порядок первых появлений. Повтор той же операции
    // без смены состояния не добавляет нового контекста.
    const prior = prerequisites.size &&
      [...new Set(path.map(s => s.operation).filter(op => prerequisites.has(op)))];
    const key = JSON.stringify([states, scopes, history ? steps : prior]);
    if (seen.get(key) <= path.length) return;
    seen.set(key, path.length);
    (layers[path.length] ??= []).push({ key, states, scopes, path, steps, scenario });
  }
  function advance(states, scopes, path, call, scenario) {
    for (const [name, id] of Object.entries(call.transitions)) {
      const state = rules.get(id).args[1];
      states[name] = state;
      const scope = protocols.get(name).scope;
      const param = scope && ops.get(call.operation).parameters.find(p =>
        p.type === scope && Object.hasOwn(call.arg, p.name));
      if (param) scopes[name] = call.arg[param.name];
      mark(state, path.slice(), scenario);
    }
  }

  for (const state of Object.values(initial)) mark(state, []);
  enqueue(initial, {}, [], []);
  for (const scenario of scenarios) {
    if (scenario.status !== 'passed') continue;
    const path = [], states = { ...initial }, scopes = {};
    for (const call of traceCalls(ir, scenario)) {
      path.push(description(call, rules, scenario));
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
  outer: for (const layer of layers) for (const node of layer ?? []) {
    if (seen.get(node.key) < node.path.length) continue;
    for (const group of actions) {
      if (!executable(group, node.states)) continue;
      if (node.path.length >= depth) { limited.add('depth'); continue; }
      group.samples ??= values(group.op);
      for (const arg of group.samples.args) {
        const failures = [];
        for (const outcome of group.samples.outcomes) {
          if (attempts === budget) { limited.add('budget'); break outer; }
          attempts++;
          const sample = probe(group, arg, outcome, node.steps);
          const calls = [];
          const trial = simulate(ir, sample, undefined, calls);
          if (trial.scenario.status !== 'passed') {
            const diagnostic = trial.diagnostics[0];
            failures.push({ outcome, diagnostic, origin: sample.steps.at(-1).source });
            if (diagnostic) rejected.set(diagnostic.code, (rejected.get(diagnostic.code) ?? 0) + 1);
            continue;
          }
          const call = calls.at(-1), states = { ...node.states }, scopes = { ...node.scopes };
          const path = [...node.path, description(call, rules)];
          advance(states, scopes, path, call, node.scenario);
          enqueue(states, scopes, path, sample.steps, node.scenario);
        }
        if (failures.length && failures.length === group.samples.outcomes.length) {
          proof.failure(node, group, arg, failures);
        }
      }
    }
  }
  const details = byName(protocols, (p, name) => {
    const { initial, reachable, unreachable } = p.report;
    const confirmed = reachable.filter(x => paths.has(x)), unknown = reachable.filter(x => !paths.has(x));
    for (const state of confirmed) proof.trap(name, state, paths.get(state));
    return { initial, reachable, confirmed, unknown, unreachable,
      observations: Object.fromEntries(confirmed.filter(x => observed.has(x)).map(x => [x, observed.get(x)])),
      paths: Object.fromEntries(confirmed.map(x => [x, paths.get(x)])) };
  });
  const sum = key => Object.values(details).reduce((n, p) => n + p[key].length, 0);
  const confirmed = sum('confirmed'), unknown = sum('unknown'), unreachable = sum('unreachable');
  const truncated = limited.size > 0;
  const status = !protocols.size ? 'not-evaluated' : truncated || unknown ? 'partial' : 'evaluated';
  const reason = !protocols.size ? 'no-protocol' : [...limited][0] ?? (unknown ? 'unknown' : undefined);
  const limits = { status, ...(reason && { reason }), depth, budget, attempts, truncated, limits: [...limited] };
  const { results, diagnostics } = proof.finish();
  return {
    reachability: { ...limits, total: confirmed + unknown + unreachable, confirmed, unknown, unreachable,
      protocols: details, rejected: Object.fromEntries(rejected) },
    counterexamples: { ...limits, total: results.length, results }, diagnostics,
  };
}

/** Проверяет топологию и ищет кратчайшие наблюдения в ограниченной области. */
export function exploreBehavior(ir, { boundaries, scenarios = [], strong = false, stage,
    depth = strong ? 12 : 6, budget = strong ? 5000 : 500 } = {}) {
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
  boundaries ??= analyzeBoundaries(ir, scenarios, { strong });
  const result = search(ir, protocols, boundaries, scenarios, strong, depth, budget);
  if (stage === 'reachability') return { termination: off, reachability: result.reachability,
    counterexamples: off, diagnostics: [] };
  if (stage === 'counterexamples') return { ...result, termination: off, reachability: off };
  return { ...result, termination };
}
