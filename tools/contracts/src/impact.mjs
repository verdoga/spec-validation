import { analyzeSpec } from "./analysis.mjs";
import { predicate } from "./coverage.mjs";
import { MultiDirectedGraph } from "graphology";
import { createSimulator } from "./trace.mjs";
import { impactWalker } from "./impact-walk.mjs";
import { sitePath } from "./iterations.mjs";
import { parentFlow } from "./parent-flow.mjs";
import { timingPolicy } from "./timing.mjs";

function append(map, key, item) {
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(item);
}

// Направление здесь — от изменяемого контракта к его пользователю.
// Имена пространства имён, соседство в файле и общая база скаляра
// сами по себе не переносят изменения от одного потребителя к другому.
function dependencies(ir, graphs) {
  const edges = [], names = new Set(), defaults = new Set(), flows = new Map();
  const link = (source, target, graph, kind, rule, reverse = false) => {
    if (!source || !target || source === target) return;
    names.add(source);
    names.add(target);
    edges.push({source, target, graph, kind, ...(rule && {rule}), ...(reverse && {reverse})});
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
    if (kind === "flow" || kind === "derive" || parentFlow(kind)) {
      flows.set(rule, {fromSite:from, toSite:to, producer:graphs.data.getNodeAttribute(from, "operation"),
        consumer:graphs.data.getNodeAttribute(to, "operation"), ...attr});
      link(from, rule, "data", kind, rule);
      link(rule, attr.target, "data", "supplies", rule);
    }
    if (kind === "operand") {
      const base = from.slice(owner.length+2);
      if (base.startsWith("parameters.")) {
        const param = owner+"::"+base.split(".").slice(0,2).join(".");
        link(param, from, "data", "field", rule);
      } else if (base.startsWith("steps.") || base.startsWith("history.")) {
        const match = sitePath(base, name => graphs.data.hasNode(owner+"#"+name));
        if (match) link(owner+"#"+match.site, from, "data", "stepValue", rule);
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
      const rejected = s.status === "negative" && step.alias === s.rejection?.alias;
      append(invocations, operation, {scenario:s.id, alias:step.alias, source:step.source,
        status:s.status, ...(rejected ? { rejected:true } : {outcome:node?.outcome ?? step.expected?.type})});
    }
  }
  trace?.forEachEdge((_, attr, from, to) => {
    if (attr.kind !== "dataFlow") return;
    for (const id of attr.rules ?? []) append(transfers, id, {
      scenario:from.slice(0,from.lastIndexOf("/")), from, to, parameter:attr.parameter, field:attr.field,
      ...(attr.argument && {argument:attr.argument}), ...(attr.result && {result:attr.result}),
      source:attr.source ?? trace.getNodeAttribute(to, "source")});
  });
  return {invocations, evidence, transfers};
}

export function analyzeImpact(ir, {graphs, targets, scenarios = []} = {}) {
  graphs ??= {structural:ir.structural, ...analyzeSpec(ir)};
  scenarios = scenarios.filter(s => s.status === "passed" || s.status === "negative");
  let trace = graphs.scenarios;
  if (!trace && scenarios.length) {
    trace = new MultiDirectedGraph();
    const simulator = createSimulator(ir);
    for (const scenario of scenarios) simulator.run(scenario, trace);
  }
  const {edges, names, defaults, flows} = dependencies(ir, graphs);
  const {invocations, evidence, transfers} = observations(scenarios, trace);
  const diagnostics = [], selection = targets ?? [...defaults], rows = [];
  for (const target of selection) {
    const key = Object.hasOwn(ir.operationAliases ?? {}, target) ? ir.operationAliases[target] : target;
    if (!names.has(key)) {
      diagnostics.push({severity:"error", code:"impact.unknown", message:"Неизвестная цель анализа — "+target});
    } else rows.push({target, ...(key !== target && {key})});
  }
  const rules = ir.rules.map(rule => ({
    id:rule.id, owner:rule.owner, kind:rule.kind, source:rule.source,
    condition:timingPolicy(rule.kind) ? rule.args[0] : predicate(rule),
    ...(rule.kind === "transition" && {from:rule.args[0], to:rule.args[1], outcome:rule.args[2]}),
    evidence:evidence.get(rule.id) ?? [],
  }));
  for (const [id, flow] of flows) flow.observations = transfers.get(id) ?? [];
  const calls = ops => Object.fromEntries(ops.map(op => [op, invocations.get(op) ?? []]));
  const operations = ir.operations.map(op => op.id);
  const index = impactWalker({operations, rules, invocations:calls(operations),
    flows:[...flows.values()], dependencies:edges});
  const limit = (targets ? 64 : 16) * 1024 * 1024;
  let size = 0;
  for (let i = 0; i < rows.length; i++) {
    // После выбора compact длины путей больше не нужны. На малом остатке
    // запроса оставляем обычный обход без построения общего индекса.
    if (size > limit && rows.length - i >= 32) {
      const counts = index.batch(rows.slice(i).map(row => row.key ?? row.target));
      for (let j = 0; j < counts.length; j++) rows[i + j].counts = counts[j];
      break;
    }
    const row = rows[i];
    const summary = index.walk(row.key ?? row.target);
    row.counts = {...summary.counts};
    size += summary.size;
  }
  // Меняется только представление. Для небольших запросов повторяем обход
  // с материализацией путей, для больших передаём общую таблицу зависимостей.
  const compact = size > limit;
  const {used} = index;
  const selected = new Set(used.rules);
  const byId = new Map(rules.map(rule => [rule.id, rule]));
  const reason = diagnostics.length ? "unknown-target" : !rows.length ? "no-targets" : undefined;
  return { status:!rows.length ? "not-evaluated" : reason ? "partial" : "evaluated", ...(reason && {reason}),
    total:selection.length, processed:rows.length, truncated:false, mode:compact ? "compact" : "detailed",
    results:compact ? rows : rows.map(row => index.details(row.target, row.key)),
    ...(compact && {dependencies:edges.filter(index.visited)}),
    operations:used.operations, scenarios:used.scenarios, invocations:calls(used.operations),
    // Для повторного обхода нужен исходный порядок правил каждого владельца.
    rules:compact ? rules.filter(rule => selected.has(rule.id)) : used.rules.map(id => byId.get(id)),
    flows:used.rules.filter(id => flows.has(id)).map(id => flows.get(id)), diagnostics };
}

/** Восстанавливает подробную строку в том числе из сохранённого компактного отчёта. */
export function expandImpact(impact, target) {
  const row = impact.results?.find(item => item.target === target);
  if (!row) throw new RangeError("В отчёте нет цели анализа — "+target);
  if (impact.mode !== "compact") return row;
  return impactWalker(impact).details(target, row.key);
}
