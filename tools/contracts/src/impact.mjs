import { analyzeSpec } from "./analysis.mjs";
import { predicate } from "./coverage.mjs";
import { MultiDirectedGraph } from "graphology";
import { simulate } from "./trace.mjs";

function append(map, key, item) {
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(item);
}

// Направление здесь — от изменяемого контракта к его пользователю.
// Имена пространства имён, соседство в файле и общая база скаляра
// сами по себе не переносят изменения от одного потребителя к другому.
function dependencies(ir, graphs) {
  const edges = new Map(), names = new Set(), defaults = new Set(), flows = new Map();
  const link = (source, target, graph, kind, rule, reverse = false) => {
    if (!source || !target || source === target) return;
    names.add(source);
    names.add(target);
    append(edges, source, {source, target, graph, kind, ...(rule && {rule}), ...(reverse && {reverse})});
  };
  const structure = graphs.structural;
  structure.forEachNode((key, attr) => {
    if (attr.kind === "Namespace") return;
    names.add(key);
    if (attr.source || attr.kind === "Interface") defaults.add(key);
  });
  structure.forEachEdge((_, {kind}, source, target, from) => {
    if (from.kind === "Namespace" || kind === "contains") return;
    if (kind === "declares" || kind === "inherits") link(source, target, "structural", kind);
    else link(target, source, "structural", kind, undefined, true);
  });
  for (const rule of ir.rules) {
    defaults.add(rule.id);
    link(rule.id, rule.owner, "behavior", "owner", rule.id);
    if (rule.kind === "call") {
      const [step, , options] = rule.args;
      link(step, rule.id, "behavior", "site", rule.id);
      link(rule.id, rule.owner+"#"+step, "behavior", "site", rule.id);
      if (options?.on) link(options.on, rule.id, "behavior", "on", rule.id);
    }
    if (rule.kind === "protocol") {
      link(rule.args[1], rule.id, "behavior", "scope", rule.id);
    }
  }
  graphs.behavior.forEachNode((key, attr) => {
    names.add(key);
    if (attr.kind === "State") {
      defaults.add(key);
      link(attr.protocol, key, "behavior", "state");
    }
    if (attr.kind === "Resource") link(attr.ref, key, "behavior", "resource");
  });
  graphs.behavior.forEachEdge((_, attr, from, to) => {
    const { kind, rule } = attr;
    if (kind === "transition") {
      link(from, rule, "behavior", kind, rule);
      link(to, rule, "behavior", kind, rule);
      link(attr.outcome, rule, "behavior", "outcome", rule);
    } else if (["invokes", "call", "waitsFor", "compensates", "finally", "forbids"].includes(kind)) {
      link(to, from, "behavior", kind, rule, true);
    } else if (kind !== "parallel") link(from, to, "behavior", kind, rule);
  });
  graphs.data.forEachNode((key, attr) => {
    names.add(key);
    if (attr.kind === "Result") link(attr.type, key, "data", "resultType");
  });
  graphs.data.forEachEdge((_, attr, from, to) => {
    const {kind, rule, owner} = attr;
    link(from, to, "data", kind, rule);
    if (kind === "flow" || kind === "derive") {
      flows.set(rule, {fromSite:from, toSite:to, ...attr, producer:graphs.data.getNodeAttribute(from, "operation"),
        consumer:graphs.data.getNodeAttribute(to, "operation")});
      link(from, rule, "data", kind, rule);
      link(rule, attr.target, "data", "supplies", rule);
    }
    if (kind === "operand") {
      const base = from.slice(owner.length+2);
      if (base.startsWith("parameters.")) {
        const param = owner+"::"+base.split(".").slice(0,2).join(".");
        link(param, from, "data", "field", rule);
      } else if (base.startsWith("steps.")) {
        const site = base.slice(6).split(/\.(?:arg|result|type)(?:\.|$)/)[0];
        link(owner+"#"+site, from, "data", "stepValue", rule);
      } else link(owner, from, "data", "value", rule);
    }
  });
  return {edges, names, defaults, flows};
}

function observations(scenarios, trace) {
  const invocations = new Map(), evidence = new Map(), transfers = new Map();
  for (const s of scenarios) {
    const hits = new Set(["calls","conditions","flows","transitions"].flatMap(m => s.hits?.[m] ?? []));
    for (const id of hits) append(evidence, id, s.id);
    for (const step of s.steps) {
      if (step.action !== "call") continue;
      const key = s.id+"/"+step.alias;
      const node = trace?.hasNode(key) && trace.getNodeAttributes(key);
      const operation = node?.operation ?? step.op;
      const rejected = s.status === "negative" && step === s.steps.at(-2);
      append(invocations, operation, {scenario:s.id, alias:step.alias, source:step.source,
        status:s.status, ...(rejected ? { rejected:true } : {outcome:node?.outcome ?? step.expected?.type})});
    }
  }
  trace?.forEachEdge((_, attr, from, to) => {
    if (attr.kind !== "dataFlow") return;
    for (const id of attr.rules ?? []) append(transfers, id, {
      scenario:from.slice(0,from.lastIndexOf("/")), from, to, parameter:attr.parameter, field:attr.field,
      source:trace.getNodeAttribute(to, "source")});
  });
  return {invocations, evidence, transfers};
}

// Кратчайшее объяснение для каждого потребителя. visited предотвращает
// зацикливание на рекурсивных моделях и циклических вызовах.
function walk(from, index, state) {
  const previous = new Map([[from, null]]), direct = new Set(), operations = [], touched = new Set();
  for (const node of previous.keys()) {
    if (--state.remaining < 0) break;
    if (index.ops.has(node)) operations.push(node);
    if (index.rules.has(node)) touched.add(node);
    for (const edge of index.edges.get(node) ?? []) {
      if (edge.rule) touched.add(edge.rule);
      if (!previous.has(edge.target)) previous.set(edge.target, edge);
    }
  }
  const structural = new Set([from]);
  for (const node of structural) {
    if (index.ops.has(node)) { direct.add(node); continue; }
    for (const edge of index.edges.get(node) ?? []) {
      if (edge.graph === "structural" || (node === from && edge.kind === "owner")) structural.add(edge.target);
    }
  }
  const paths = [], scenarios = new Set(), directScenarios = new Set();
  for (const operation of operations) {
    // Собственные правила — контекст операции. Они не добавляют соседних
    // потребителей в обход графов и не распространяют влияние на всё перечисление.
    for (const rule of index.byOwner.get(operation) ?? []) touched.add(rule);
    for (const item of index.invocations.get(operation) ?? []) {
      scenarios.add(item.scenario);
      if (direct.has(operation)) directScenarios.add(item.scenario);
    }
    const steps = [];
    let node = operation;
    while (previous.get(node)) {
      if (--state.paths < 0) break;
      const edge = previous.get(node);
      steps.push(edge);
      node = edge.source;
    }
    if (state.paths >= 0) paths.push({operation, steps:steps.reverse()});
  }
  const rules = [...touched], flows = rules.filter(id => index.flows.has(id));
  // Между теми же операциями кратчайший путь часто проходит только через
  // сигнатуры. Явно сохраняем и путь фактической передачи через места вызова.
  const chains = flows.map(id => {
    const flow = index.flows.get(id);
    const sites = [flow.fromSite, flow.toSite];
    return { rule:id, producer:flow.producer, origin:flow.origin, sites, via:flow.via,
      parameter:flow.target, consumer:flow.consumer, caller:flow.owner,
      observations:(index.transfers.get(id) ?? []).map(t => t.scenario) };
  });
  return {operations, direct:[...direct], indirect:operations.filter(op => !direct.has(op)), paths,
    rules, conditions:rules.filter(id => index.conditions.has(id)), flows, chains,
    transitions:rules.filter(id => index.rules.get(id)?.kind === "transition"),
    scenarios:[...scenarios], directScenarios:[...directScenarios]};
}

export function analyzeImpact(ir, {graphs, targets, scenarios = []} = {}) {
  graphs ??= {structural:ir.structural, ...analyzeSpec(ir)};
  scenarios = scenarios.filter(s => s.status === "passed" || s.status === "negative");
  let trace = graphs.scenarios;
  if (!trace && scenarios.length) {
    trace = new MultiDirectedGraph();
    for (const scenario of scenarios) simulate(ir, scenario, trace);
  }
  const index = {...dependencies(ir, graphs), ...observations(scenarios, trace),
    ops:new Set(ir.operations.map(op => op.id)), rules:new Map(ir.rules.map(r => [r.id, r])),
    byOwner:new Map(), conditions:new Set(ir.rules.filter(r => predicate(r) !== undefined).map(r => r.id))};
  for (const r of ir.rules) append(index.byOwner, r.owner, r.id);
  const results = [], diagnostics = [], operationSet = new Set(), scenarioSet = new Set(), ruleSet = new Set();
  const state = {remaining:1000000, paths:150000};
  const selection = targets ?? [...index.defaults];
  for (const target of selection) {
    const key = Object.hasOwn(ir.operationAliases ?? {}, target) ? ir.operationAliases[target] : target;
    if (!index.names.has(key)) {
      diagnostics.push({severity:"error", code:"impact.unknown", message:"Неизвестная цель анализа — "+target});
      continue;
    }
    const row = walk(key, index, state);
    results.push({target, ...row});
    for (const op of row.operations) operationSet.add(op);
    for (const s of row.scenarios) scenarioSet.add(s);
    for (const id of row.rules) ruleSet.add(id);
    if (state.remaining < 0) break;
  }
  const rules = [...ruleSet].map(id => {
    const rule = index.rules.get(id);
    return {id, owner:rule.owner, kind:rule.kind, source:rule.source, condition:predicate(rule),
      ...(rule.kind === "transition" && {from:rule.args[0], to:rule.args[1], outcome:rule.args[2]}),
      evidence:index.evidence.get(id) ?? []};
  });
  const flows = [...ruleSet].filter(id => index.flows.has(id)).map(id => ({
    ...index.flows.get(id), observations:index.transfers.get(id) ?? []}));
  const operations = [...operationSet], truncated = state.remaining < 0 || state.paths < 0;
  const reason = truncated ? "limit" : diagnostics.length ? "unknown-target" : !results.length ? "no-targets" : undefined;
  return { status:!results.length ? "not-evaluated" : reason ? "partial" : "evaluated", ...(reason && {reason}),
    total:selection.length, results, truncated, operations, scenarios:[...scenarioSet], flows, rules,
    invocations:Object.fromEntries(operations.map(op => [op, index.invocations.get(op) ?? []])), diagnostics };
}
