import type { MultiDirectedGraph } from 'graphology';
import { graphMetrics, type Analysis } from './analysis.mjs';
import { prepareGraph } from './contract-graph.mjs';
import { causeDiagnostics, solePartialCauses, type PartialCause } from './partial-causes.mjs';
import { contractDependencies } from './partial-dependencies.mjs';
import { blockedPathEdgeLimit, type BlockerExplanation, type BlockingDiagnostic, type PartialDependencyEdge } from './partial-paths.mjs';
import { protocolOf } from './termination.mjs';
import { arrayType, useFixtureSubtypeSource } from './trace-types.mjs';
import type { Diagnostic, Operation, Spec, StructuralGraph } from './model.mjs';

interface BlockedTarget {
  id: string;
  cause: number;
}

/** Доступная область после статических ошибок. Факт запуска этапа хранится в его отчёте. */
export interface PartialAnalysisReport {
  status: 'partial' | 'blocked';
  scope: 'local' | 'unknown';
  operations: string[];
  protocols: string[];
  rules: string[];
  blockedOperations: BlockedTarget[];
  blockedProtocols: BlockedTarget[];
  causes: PartialCause[];
  globalBarrier?: number;
  /** Доступные декларации и проверки отдельных операций со своей таблицей причин. */
  local?: PartialAnalysisReport;
}

type StaticAnalysis = Pick<Analysis, 'diagnostics' | 'transitionOutcomes' | 'recoveryPlans' | 'metrics'> &
  Partial<Pick<Analysis, 'data' | 'behavior'>>;

export type PartialAnalysisProjection = Omit<StaticAnalysis, 'metrics'> & {
  metrics: Partial<Analysis['metrics']> & Pick<Analysis['metrics'], 'protocols'>;
};

type DependencyLookup = 'type' | 'protocol';
type NearestDiagnostic = { kind: 'dependency'; node: number; distance: number } | { kind: 'global-barrier' };

export interface PartialValidationPlan {
  report: PartialAnalysisReport;
  spec: Spec;
  /** Модель для сценариев со здоровыми типами и инвариантами произвольного Given. */
  replaySpec: Spec;
  analysis: PartialAnalysisProjection;
  operations: ReadonlySet<string>;
  protocols: ReadonlySet<string>;
  blockedOperations: ReadonlyMap<string, number>;
  blockedProtocols: ReadonlyMap<string, number>;
  /** Сигнатуры нужны для чтения steps/history и явных ссылок на чужие вызовы. */
  supportOperations?: readonly Operation[];
  local?: PartialValidationPlan;
  causeOf(id: string, kind?: DependencyLookup): number | undefined;
  paths?: {
    nearest(id: string, kind?: DependencyLookup): NearestDiagnostic | undefined;
    explain(target: NearestDiagnostic): BlockerExplanation;
  };
  diagnosticIndices(targets?: Iterable<number>): number[];
  soleCauses(causeByDiagnostic: ReadonlyMap<number, number>): ReadonlyMap<number, number>;
}

function project<G extends MultiDirectedGraph>(graph: G, include: ReadonlySet<string>,
    edge?: (attributes: Record<string, unknown>, source: Record<string, unknown>) => boolean) {
  const result = prepareGraph(graph.nullCopy() as G);
  graph.forEachNode((id, attributes) => {
    if (include.has(id)) result.addNode(id, { ...attributes });
  });
  graph.forEachEdge((id, attributes, from, to, source) => {
    if (include.has(from) && include.has(to) && (!edge || edge(attributes, source))) {
      result.addDirectedEdgeWithKey(id, from, to, { ...attributes });
    }
  });
  return result;
}

function structuralProjection(graph: StructuralGraph, include: Set<string>,
    shellKinds: ReadonlySet<string>, containment: ReadonlySet<string>) {
  // Иерархия нужна в графе отчёта. Общий namespace не переносит ошибку
  // одного объявления на остальные объявления внутри того же namespace.
  const parents = new Map<string, string[]>();
  graph.forEachEdge((_, attributes, from, to, source) => {
    if (!shellKinds.has(source.kind) || !containment.has(attributes.kind)) return;
    const rows = parents.get(to);
    if (rows) rows.push(from);
    else parents.set(to, [from]);
  });
  for (const id of include) for (const owner of parents.get(id) ?? []) include.add(owner);
  return project(graph, include);
}

/** План строится над статическими результатами одного запуска после успешной компиляции. */
export function planPartialValidation(ir: Spec, analysis: StaticAnalysis, blockers: readonly Diagnostic[],
    diagnostics: readonly Diagnostic[] = analysis.diagnostics): PartialValidationPlan {
  const context = contractDependencies(ir, analysis.data, analysis.behavior);
  const indices = new Map<Diagnostic, number>();
  for (const [index, diagnostic] of diagnostics.entries()) if (!indices.has(diagnostic)) indices.set(diagnostic, index);
  const shared = projection(ir, analysis, blockers, indices, context);
  const local = projection(ir, analysis, blockers, indices, context, shared.blockedProtocols);
  shared.local = local;
  shared.report.local = local.report;
  return shared;
}

function projection(ir: Spec, analysis: StaticAnalysis, blockers: readonly Diagnostic[], indices: ReadonlyMap<Diagnostic, number>,
    context: ReturnType<typeof contractDependencies>, blockedTopologies?: ReadonlyMap<string, number>): PartialValidationPlan {
  const { operations, types, definitions, rules, targets, signatures } = context;
  const graph = blockedTopologies ? context.local : context.connected;
  const protocols = blockedTopologies ? context.protocols : context.topologies;
  const seeds = new Map<number, Set<number>>(), global = new Set<number>(), blockerIndices = new Set<number>();
  const details = new Map<number, BlockingDiagnostic>();
  let globalDiagnostic: BlockingDiagnostic | undefined;
  let missingIndex = false;
  for (const diagnostic of blockers) {
    const index = indices.get(diagnostic);
    if (index === undefined) { missingIndex = true; continue; }
    blockerIndices.add(index);
    const anchors = targets(diagnostic);
    if (!anchors.size) global.add(index);
    if (!blockedTopologies) {
      const {code, rule, source} = diagnostic;
      const detail = {index, code, ...(rule !== undefined && {rule}), ...(source && {source})};
      details.set(index, detail);
      if (!anchors.size && (!globalDiagnostic || index < globalDiagnostic.index)) globalDiagnostic = detail;
    }
    for (const node of anchors) {
      let entries = seeds.get(node);
      if (!entries) seeds.set(node, entries = new Set());
      entries.add(index);
    }
  }
  const { causes, causeByNode, nearest } = graph.blocked(seeds, !blockedTopologies);
  const globalBarrier = global.size || missingIndex ? causes.push({ diagnosticIndices: [...global],
    dependencies: [], ...(missingIndex && { unknown: true }) }) - 1 : undefined;
  const joint = globalBarrier === undefined ? [] : Array.from({ length: globalBarrier }, (_, cause) =>
    causes.push({ diagnosticIndices: [], dependencies: [cause, globalBarrier] }) - 1);
  function causeForNode(node: number | undefined) {
    if (node === undefined) return globalBarrier;
    const cause = causeByNode.get(node);
    return cause === undefined ? globalBarrier : joint[cause] ?? cause;
  }
  function partition(index: ReadonlyMap<string, number>) {
    const allowed = new Set<string>(), blocked = new Map<string, number>();
    for (const [id, node] of index) {
      const cause = causeForNode(node);
      if (cause === undefined) allowed.add(id);
      else blocked.set(id, cause);
    }
    return { allowed, blocked };
  }
  const ops = partition(operations), machines = partition(protocols);
  const diagnosticIndices = (row?: Iterable<number>) => row === undefined ?
    [...blockerIndices].sort((a, b) => a - b) : causeDiagnostics(causes, row);

  const used = graph.reached([...operations.values(), ...protocols.values()]);
  const roots = new Set<number>();
  if (globalBarrier === undefined) {
    for (const id of ops.allowed) roots.add(operations.get(id)!);
    for (const id of machines.allowed) roots.add(protocols.get(id)!);
    for (const node of types.values()) if (!used.has(node) && !causeByNode.has(node)) roots.add(node);
    for (const node of context.structuralOwners.values()) if (!used.has(node) && !causeByNode.has(node)) roots.add(node);
  }
  const included = graph.reached(roots, node => !causeByNode.has(node));
  const accepted = (node: number | undefined) => node !== undefined && included.has(node);
  const selectedRules = ir.rules.filter(rule => accepted(rules.get(rule.id)));
  const selectedTypes = ir.types.filter(type => accepted(definitions.get(type.id)));
  // У самостоятельного Given есть собственное замыкание. Вместе с
  // инвариантами сохраняем декларации для их номинальных сравнений.
  const replayRoots = new Set<number>();
  for (const node of types.values()) if (!included.has(node) && causeForNode(node) === undefined) replayRoots.add(node);
  const replayIncluded = graph.reached(replayRoots, node => !included.has(node) && !causeByNode.has(node));
  const replayHas = (node: number | undefined) => node !== undefined && (included.has(node) || replayIncluded.has(node));
  const replayTypes = ir.types.filter(type => replayHas(definitions.get(type.id)));
  const replayRules = ir.rules.filter(rule => accepted(rules.get(rule.id)) || !!rule.subject && replayHas(rules.get(rule.id)));
  const ruleIds = new Set(selectedRules.map(rule => rule.id));
  const selectedOperations = ir.operations.filter(op => ops.allowed.has(op.id));
  const selectedDiagnostics = analysis.diagnostics.filter(diagnostic => {
    const anchors = targets(diagnostic);
    if (!anchors.size) return false;
    for (const anchor of anchors) if (!included.has(anchor)) return false;
    return true;
  });
  const spec: Spec = {
    operations: selectedOperations,
    types: selectedTypes,
    rules: selectedRules,
    operationAliases: Object.fromEntries(Object.entries(ir.operationAliases).filter(([, target]) => ops.allowed.has(target))),
    ...(ir.typeAliases && {typeAliases:ir.typeAliases}),
    formalizationExceptions: ir.formalizationExceptions.filter(exception => accepted(context.known(exception.owner))),
    diagnostics: ir.diagnostics,
    // Правила ссылаются на стабильные индексы общей таблицы происхождения.
    conditionSources: ir.conditionSources,
  };
  if (ir.structural) {
    const keep = new Set<string>();
    for (const [id, node] of context.structuralOwners) if (included.has(node)) keep.add(id);
    spec.structural = structuralProjection(ir.structural, keep, context.shellKinds, context.containment);
  }
  const replaySpec: Spec = { ...spec, types: replayTypes, rules: replayRules };
  useFixtureSubtypeSource(spec, ir);
  useFixtureSubtypeSource(replaySpec, ir);

  function analysisGraph(source: MultiDirectedGraph | undefined) {
    if (!source) return;
    const keep = new Set<string>();
    source.forEachNode((id, attributes) => {
      if (accepted(context.graphOwner(id, attributes))) keep.add(id);
    });
    return project(source, keep, (edge, from) => {
      if (typeof edge.rule === 'string' && !ruleIds.has(edge.rule)) return false;
      return edge.kind !== 'transition' || typeof from.protocol !== 'string' || !blockedTopologies?.has(from.protocol);
    });
  }
  const data = analysisGraph(analysis.data), behavior = analysisGraph(analysis.behavior);
  const localAnalysis: PartialAnalysisProjection = {
    diagnostics: selectedDiagnostics,
    ...(data && { data }), ...(behavior && { behavior }),
    ...(analysis.transitionOutcomes && { transitionOutcomes: analysis.transitionOutcomes.filter(row =>
      ops.allowed.has(row.operation) && machines.allowed.has(row.protocol) && ruleIds.has(row.rule)) }),
    ...(analysis.recoveryPlans && { recoveryPlans: analysis.recoveryPlans.filter(row =>
      ops.allowed.has(row.operation) && ruleIds.has(row.rule)) }),
    metrics: {
      structural: spec.structural ? graphMetrics(spec.structural) : null,
      ...(data && { data: graphMetrics(data) }), ...(behavior && { behavior: graphMetrics(behavior) }),
      protocols: Object.fromEntries(Object.entries(analysis.metrics.protocols).filter(([id]) =>
        machines.allowed.has(id) && !blockedTopologies?.has(id))),
    },
  };

  function rows(index: ReadonlyMap<string, number>) {
    return [...index].map(([id, cause]) => ({ id, cause }));
  }
  const report: PartialAnalysisReport = {
    status: selectedOperations.length || machines.allowed.size || selectedRules.length ? 'partial' : 'blocked',
    scope: globalBarrier === undefined ? 'local' : 'unknown',
    operations: [...ops.allowed], protocols: [...machines.allowed], rules: [...ruleIds],
    blockedOperations: rows(ops.blocked), blockedProtocols: rows(machines.blocked), causes,
    ...(globalBarrier !== undefined && { globalBarrier }),
  };
  function nodeOf(id: string, kind?: DependencyLookup) {
    let name: string | undefined = id;
    while (name !== undefined) {
      const stateProtocol = name.includes('.') ? protocols.get(protocolOf(name)) : undefined;
      const operation = operations.get(name) ?? (Object.hasOwn(ir.operationAliases, name) ?
        operations.get(ir.operationAliases[name]) : undefined);
      const node = kind === 'protocol' ? protocols.get(name) ?? stateProtocol : kind === 'type' ? context.known(name) :
        rules.get(name) ?? operation ?? stateProtocol ?? context.known(name) ?? context.graphTarget(name);
      if (node !== undefined) return node;
      name = arrayType(name);
    }
  }
  function nearestDiagnostic(id: string, kind?: DependencyLookup): NearestDiagnostic | undefined {
    const node = nodeOf(id, kind);
    const row = node === undefined ? undefined : nearest.get(node);
    if (node !== undefined && row) return { kind: 'dependency', node, distance: row.distance };
    if (globalBarrier !== undefined) return { kind: 'global-barrier' };
  }
  function explain(target: NearestDiagnostic): BlockerExplanation {
    if (target.kind === 'global-barrier') return { kind: 'global-barrier', ...(globalDiagnostic && {diagnostic:globalDiagnostic}) };
    const { nodes } = context;
    const { distance, diagnosticIndex, anchor } = nearest.get(target.node)!;
    const edges: PartialDependencyEdge[] = [];
    let from = target.node;
    for (let i = 0; i < Math.min(distance, blockedPathEdgeLimit); i++) {
      const { node, relation } = nearest.get(from)!.next!;
      edges.push({ from: nodes[from], to: nodes[node], ...relation });
      from = node;
    }
    return { kind: 'dependency', distance, start: nodes[target.node], anchor: nodes[anchor], edges,
      diagnostic: details.get(diagnosticIndex)!, ...(distance > blockedPathEdgeLimit && { truncated: true }) };
  }
  return { report, spec, replaySpec, analysis: localAnalysis, operations: ops.allowed, protocols: machines.allowed,
    blockedOperations: ops.blocked, blockedProtocols: machines.blocked,
    ...(blockedTopologies && { supportOperations: ir.operations.filter(operation =>
      !ops.allowed.has(operation.id) && accepted(signatures.get(operation.id))) }),
    causeOf: (id, kind) => causeForNode(nodeOf(id, kind)), diagnosticIndices,
    ...(!blockedTopologies && { paths: { nearest: nearestDiagnostic, explain } }),
    soleCauses: byDiagnostic => solePartialCauses(causes, byDiagnostic) };
}
