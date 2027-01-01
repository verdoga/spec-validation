import { analyzeSpec, type Analysis } from "./analysis.mjs";
import { predicate } from "./coverage.mjs";
import { contractGraph } from "./contract-graph.mjs";
import { inspect } from "./expression-check.mjs";
import { useInspectionSchema } from "./expression-check-dag.mjs";
import { createSimulator } from "./trace.mjs";
import { impactWalker } from "./impact-walk.mjs";
import { sitePath, stopOutcomes } from "./iterations.mjs";
import { parentFlow } from "./parent-flow.mjs";
import { acceptsOutcome } from "./call-outcomes.mjs";
import { timingPolicy } from "./timing.mjs";
import type { Diagnostic, Spec, StructuralGraph } from "./model.mjs";
import type { PartialCause } from "./partial-causes.mjs";
import type { Scenario, ScenarioGraph } from "./scenario-model.mjs";
import type { CompactRow, Dependency, ImpactDetail, ImpactFlow, ImpactReport, ImpactRule, Invocation, Transfer } from "./impact-model.mjs";

interface Graphs extends Pick<Analysis, 'behavior' | 'data'> {
  structural: StructuralGraph;
  scenarios?: ScenarioGraph;
}
interface ImpactOptions {
  graphs?: Graphs;
  targets?: readonly string[];
  scenarios?: readonly Scenario[];
}
type Observed = Scenario & { status: Invocation['status'] };

function append<T>(map: Map<string, T[]>, key: string, item: T) {
  const entries = map.get(key);
  if (entries) entries.push(item);
  else map.set(key, [item]);
}

// Направление здесь — от изменяемого контракта к его пользователю.
// Имена пространства имён, соседство в файле и общая база скаляра
// сами по себе не переносят изменения от одного потребителя к другому.
function dependencies(ir: Spec, graphs: Graphs, transfers?: Map<string, Transfer[]>) {
  const edges: Dependency[] = [], names = new Set<string>(), defaults = new Set<string>();
  const flows = new Map<string, ImpactFlow[]>();
  const link = (source: string | undefined, target: string | undefined, graph: Dependency['graph'], kind: string,
      rule?: string, reverse = false) => {
    if (!source || !target || source === target) return;
    names.add(source);
    names.add(target);
    if (transfers) edges.push({source, target, graph, kind, ...(rule && {rule}), ...(reverse && {reverse})});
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
  const protocols = new Set(ir.rules.filter(rule => rule.kind === "protocol").map(rule => rule.owner));
  const ops = new Map(ir.operations.map(op => [op.id, op]));
  for (const rule of ir.rules) {
    defaults.add(rule.id);
    link(rule.id, rule.owner, "behavior", "owner", rule.id);
    if (rule.kind === "call") {
      const [step, , options] = rule.args;
      link(step, rule.id, "behavior", "site", rule.id);
      link(rule.id, rule.owner+"#"+step, "behavior", "site", rule.id);
      if (typeof options?.on === "string") link(options.on, rule.id, "behavior", "on", rule.id);
      if (options?.pauseOn) link(options.pauseOn, rule.id, "behavior", "pauseOn", rule.id);
      for (const outcome of stopOutcomes(options)) link(outcome, rule.id, "behavior", "stopOn", rule.id);
    }
    if (rule.kind === "protocol") {
      link(rule.args[1], rule.id, "behavior", "scope", rule.id);
    }
    if (rule.kind === "delivers") link(rule.args[0], rule.id, "behavior", "delivers", rule.id);
    if (rule.subject) link(rule.owner, rule.id, "behavior", "invariant", rule.id, true);
    if (!protocols.size) continue;
    const expr = timingPolicy(rule.kind) ? rule.args[0] : predicate(rule);
    if (!expr || typeof expr !== "object") continue;
    // В графе данных inState(P.A) и path(state.P) имеют общий путь.
    // Только явное чтение пути зависит от всех состояний протокола.
    const refs = new Set<string>();
    inspect(expr, useInspectionSchema({
      validState(name) {
        refs.add(name);
        return true;
      },
      resolvePath(path) {
        const name = /^(?:old|new|state)\.(.+)$/.exec(path)?.[1];
        if (name && protocols.has(name)) refs.add(name);
        return undefined;
      },
    }, () => 0)); // Все наблюдения здесь добавляются в множество ссылок.
    for (const ref of refs) link(ref, rule.id, "data", "operand", rule.id);
  }
  graphs.behavior.forEachNode((key, attr) => {
    names.add(key);
    if (attr.kind === "State") {
      defaults.add(key);
      link(attr.protocol, key, "behavior", "state");
    }
    if (attr.kind === "Resource") link(attr.ref, key, "behavior", "resource");
  });
  graphs.behavior.forEachEdge((_, attr, from, to, source, target) => {
    const { kind, rule } = attr;
    // Ссылка на тип в @writes, @emits и других производящих эффектах
    // не разворачивает сам поток ресурса от потребителя к производителю.
    if (target.kind === "Resource") link(target.ref, from, "behavior", kind, rule);
    if (kind === "transition") {
      link(from, rule, "behavior", kind, rule);
      link(to, rule, "behavior", kind, rule);
      link(attr.outcome, rule, "behavior", "outcome", rule);
    } else if (["invokes", "call", "waitsFor", "compensates", "finally", "forbids"].includes(kind)) {
      link(to, from, "behavior", kind, rule, true);
    } else if (kind !== "parallel") {
      link(from, to, "behavior", kind, rule);
      if (kind === "precedes" && typeof attr.on === "boolean") {
        for (const type of ops.get(source.operation)?.returns ?? []) {
          if (acceptsOutcome(attr.on, type)) link(type, rule, "behavior", "on", rule);
        }
      }
    }
  });
  graphs.data.forEachNode((key, attr) => {
    names.add(key);
    if (attr.kind === "Result") link(attr.type, key, "data", "resultType");
  });
  graphs.data.forEachEdge((_, attr, from, to) => {
    const {kind, rule, owner} = attr;
    if (kind === "flow" || kind === "derive" || parentFlow(kind)) {
      // Варианты одного @flow различаются входящими рёбрами produces,
      // а между местами вызова проходят по одному маршруту.
      if (!flows.has(rule)) {
        link(from, to, "data", kind, rule);
        link(from, rule, "data", kind, rule);
        link(rule, attr.target, "data", "supplies", rule);
      }
      // Рёбра inputFlow и returnFlow задают свои концы цепочки в атрибутах.
      const details = attr as Omit<ImpactFlow, 'fromSite' | 'toSite' | 'producer' | 'consumer' | 'observations'>;
      if (transfers) append(flows, rule, {fromSite:from, toSite:to, producer:graphs.data.getNodeAttribute(from, "operation"),
        consumer:graphs.data.getNodeAttribute(to, "operation"), ...details, observations:[]});
      return;
    }
    link(from, to, "data", kind, rule);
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
  for (const [rule, observed] of transfers ?? []) {
    const variants = flows.get(rule);
    if (!variants) continue;
    if (variants.length === 1) {
      variants[0].observations = observed;
      continue;
    }
    const byResult = new Map(variants.map(flow => [flow.result, flow]));
    for (const transfer of observed) {
      if (transfer.result !== undefined) byResult.get(transfer.result)?.observations.push(transfer);
    }
  }
  return {edges, names, defaults, flows};
}

function impactTargetKey(ir: Spec, target: string) {
  return Object.hasOwn(ir.operationAliases ?? {}, target) ? ir.operationAliases[target] : target;
}

/** Имена того же графа, который читает analyzeImpact, без построения маршрутов. */
function knownImpactTargets(ir: Spec, graphs: Graphs) {
  const {names} = dependencies(ir, graphs);
  return (target: string) => names.has(impactTargetKey(ir, target));
}

function unknownImpactTarget(target: string): Diagnostic {
  return {severity:"error", code:"impact.unknown", message:"Неизвестная цель анализа — "+target};
}

export function scopeImpactTargets(targets: readonly string[], options: {
  original: {ir: Spec; graphs: Graphs};
  projected?: {ir: Spec; graphs: Graphs};
  causes: PartialCause[];
  causeOf: (id: string) => number | undefined;
}) {
  const {original, projected, causes, causeOf} = options;
  const blocked: {id: string; cause: number}[] = [], diagnostics: Diagnostic[] = [];
  let knownOriginal: ReturnType<typeof knownImpactTargets> | undefined;
  let knownProjected: ReturnType<typeof knownImpactTargets> | undefined;
  let unknownCause: number | undefined;
  const available = targets.filter(id => {
    const cause = causeOf(id);
    if (cause === undefined && projected) {
      knownProjected ??= knownImpactTargets(projected.ir, projected.graphs);
      if (knownProjected(id)) return true;
    }
    knownOriginal ??= knownImpactTargets(original.ir, original.graphs);
    if (!knownOriginal(id)) {
      if (!projected) diagnostics.push(unknownImpactTarget(id));
      return true;
    }
    // Известная цель могла потерять всех потребителей в проекции.
    blocked.push({id, cause:cause ?? (unknownCause ??= causes.push({
      diagnosticIndices:[], dependencies:[], unknown:true,
    }) - 1)});
    return false;
  });
  return {available, blocked, diagnostics};
}

function observations(scenarios: Observed[], trace?: ScenarioGraph) {
  const invocations = new Map<string, Invocation[]>(), evidence = new Map<string, string[]>();
  const transfers = new Map<string, Transfer[]>();
  const metrics = ["calls", "conditions", "flows", "transitions"] as const;
  for (const s of scenarios) {
    const hits = new Set(metrics.flatMap(m => s.hits?.[m] ?? []));
    for (const id of hits) append(evidence, id, s.id);
    for (const step of s.steps) {
      if (step.action !== "call") continue;
      const key = s.id+"/"+step.alias;
      const entry = trace?.hasNode(key) ? trace.getNodeAttributes(key) : undefined;
      const node = entry && "operation" in entry ? entry : undefined;
      const operation = node?.operation ?? step.op;
      const rejected = s.status === "negative" && step.alias === s.rejection?.alias;
      const outcomeValue = node?.outcomeValue;
      append(invocations, operation, {scenario:s.id, alias:step.alias, source:step.source,
        status:s.status, ...(rejected ? { rejected:true } : {outcome:node?.outcome ?? step.expected?.type,
          ...(outcomeValue !== undefined && {outcomeValue})})});
    }
  }
  trace?.forEachEdge((_, attr, from, to) => {
    if (attr.kind !== "dataFlow") return;
    for (const id of attr.rules ?? []) append(transfers, id, {
      scenario:from.slice(0,from.lastIndexOf("/")), from, to, parameter:attr.parameter, field:attr.field,
      ...(attr.targetField && {targetField:attr.targetField}),
      ...(attr.argument && {argument:attr.argument}), ...(attr.result && {result:attr.result}),
      source:attr.source ?? trace.getNodeAttribute(to, "source")});
  });
  return {invocations, evidence, transfers};
}

export function analyzeImpact(ir: Spec, {graphs, targets, scenarios = []}: ImpactOptions = {}): ImpactReport {
  graphs ??= {structural:ir.structural!, ...analyzeSpec(ir)};
  const observed = scenarios.filter((s): s is Observed => s.status === "passed" || s.status === "negative");
  let trace = graphs.scenarios;
  if (!trace && observed.length) {
    trace = contractGraph();
    const simulator = createSimulator(ir);
    for (const scenario of observed) simulator.run(scenario, trace);
  }
  const {invocations, evidence, transfers} = observations(observed, trace);
  const {edges, names, defaults, flows} = dependencies(ir, graphs, transfers);
  const diagnostics: Diagnostic[] = [], selection = targets ?? [...defaults];
  const rows: (Partial<CompactRow> & { target: string })[] = [];
  for (const target of selection) {
    const key = impactTargetKey(ir, target);
    if (!names.has(key)) diagnostics.push(unknownImpactTarget(target));
    else rows.push({target, ...(key !== target && {key})});
  }
  const rules: ImpactRule[] = ir.rules.map(rule => ({
    id:rule.id, owner:rule.owner, kind:rule.kind, source:rule.source,
    condition:timingPolicy(rule.kind) ? rule.args[0] : predicate(rule),
    ...(rule.kind === "transition" && {from:rule.args[0], to:rule.args[1], outcome:rule.args[2]}),
    ...(rule.kind === "call" && rule.args[2]?.on !== undefined && {on:rule.args[2].on}),
    ...(rule.kind === "flow" && typeof rule.args[1] === "string" && (flows.get(rule.id)?.length ?? 0) > 1 &&
      {resultGroup:rule.args[1]}),
    evidence:evidence.get(rule.id) ?? [],
  }));
  const calls = (ops: string[]) => Object.fromEntries(ops.map(op => [op, invocations.get(op) ?? []]));
  const operations = ir.operations.map(op => op.id);
  const index = impactWalker({operations, rules, invocations:calls(operations),
    flows:[...flows.values()].flat(), dependencies:edges});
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
  let selectedRules: ImpactRule[];
  if (compact) {
    // Для повторного обхода нужен исходный порядок правил каждого владельца.
    const selected = new Set(used.rules);
    selectedRules = rules.filter(rule => selected.has(rule.id));
  } else {
    const byId = new Map(rules.map(rule => [rule.id, rule]));
    selectedRules = used.rules.map(id => byId.get(id)!);
  }
  const reason = diagnostics.length ? "unknown-target" : !rows.length ? "no-targets" : undefined;
  return { status:!rows.length ? "not-evaluated" : reason ? "partial" : "evaluated", ...(reason && {reason}),
    total:selection.length, processed:rows.length, truncated:false,
    // Оба пути подсчёта выше заполняют counts для каждой выбранной цели.
    ...(compact ? {mode:"compact", results:rows as CompactRow[], dependencies:edges.filter(index.visited)}
      : {mode:"detailed", results:rows.map(row => index.details(row.target, row.key))}),
    operations:used.operations, scenarios:used.scenarios, invocations:calls(used.operations),
    rules:selectedRules,
    flows:used.rules.flatMap(id => flows.get(id) ?? []), diagnostics };
}

/** Восстанавливает подробную строку в том числе из сохранённого компактного отчёта. */
export function expandImpact(impact: ImpactReport, target: string): ImpactDetail {
  if (impact.mode === "compact") {
    const row = impact.results?.find(item => item.target === target);
    if (row) return impactWalker(impact).details(target, row.key);
  } else {
    const row = impact.results?.find(item => item.target === target);
    if (row) return row;
  }
  throw new RangeError("В отчёте нет цели анализа — "+target);
}
