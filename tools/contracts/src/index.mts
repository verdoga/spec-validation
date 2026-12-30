import { compileInWorker, compileSpec } from "./compiler.mjs";
import { analyzeSpec, graphMetrics, type Analysis } from "./analysis.mjs";
import { defaultLimits, withComputeLimits } from "./compute-limits.mjs";
import { analyzeFormalization } from "./formalization.mjs";
import { runScenarios } from "./gherkin.mjs";
import { assessSensitivity } from "./sensitivity.mjs";
import { assessMutations, mutationKinds } from "./mutations.mjs";
import { copyValidationOptions, discoveryStages, fullStages, scoringStages, input } from "./pipeline-options.mjs";
import { analysisStages, graphPlan, graphStages } from "./stages.mjs";
import { designFields, qualityChecks } from "./quality.mjs";
import { exploreBehavior } from "./exploration.mjs";
import { analyzeBoundaries } from "./boundaries.mjs";
import { minimizeScenarios } from "./minimize.mjs";
import { analyzeImpact } from "./impact.mjs";
export { expandImpact } from "./impact.mjs";
import { analyzeComplexity } from "./complexity.mjs";
import { analyzeDataFlow } from "./dataflow.mjs";
import { analyzeResources, resourceEvents } from "./resources.mjs";
import { analyzeSystem, systemStateAt } from "./system-state.mjs";
import { analyzeCompleteness } from "./completeness.mjs";
import { phaseLimits, runTimed } from "./timeouts.mjs";
import { validationWorker } from "./worker-protocol.mjs";

export { compileSpec, analyzeSpec, graphMetrics, runScenarios, assessSensitivity, assessMutations, mutationKinds };
export { analyzeFormalization };
export { analyzeDataFlow, analyzeResources, analyzeSystem, systemStateAt, analyzeCompleteness };
export { missingDataFlow } from "./dataflow.mjs";
export { exploreBehavior, analyzeBoundaries, minimizeScenarios, analyzeImpact, analyzeComplexity };
export { analysisStages } from "./stages.mjs";
export { InputError } from "./pipeline-options.mjs";
export { normalizeFocus, type AnalysisFocus, type FocusReport } from "./analysis-focus.mjs";
export { currentLimits, defaultLimits, maxLimits, normalizeLimits, parseComputeLimits, withComputeLimits,
  type ComputeLimits, type ComputeUsage } from "./compute-limits.mjs";
export { evaluateCondition, validateCondition, analyzeCondition, conditionPaths } from "./conditions.mjs";
export { validateExpression, expressionType, evaluateExpression, unknown } from "./conditions.mjs";
export { parseFeature } from "./gherkin.mjs";
export { simulate } from "./trace.mjs";
export { importGraph } from "./contract-graph.mjs";
export { vocabulary } from "./vocabulary.mjs";

import { assertAvailable, clearPrepared, fingerprint, readPrepared, readPreparedModel, writePrepared } from "./prepared-cache.mjs";
import { groupConditionDiagnostics } from "./diagnostic-groups.mjs";
import type { PreparedData, TemporaryFile } from "./prepared-cache.mjs";
import type { CompiledSpec, Diagnostic, Spec } from "./model.mjs";
import type { AnalysisStage } from "./stages.mjs";
import type { ProjectOptions, ValidationOptions } from "./pipeline-options.mjs";
import { recordSkips, type GraphName, type ValidationGraphs, type ValidationReport } from "./validation-report.mjs";
import { summarizeValidation } from "./validation-summary.mjs";
import { selectedSections } from "./validation-omissions.mjs";
import type { SensitivityReport, MutationReport } from "./mutation-model.mjs";

export { skipCatalog, skipNames, type SkipName, type SkipPlan } from "./skip-plan.mjs";
export type { Analysis, GraphMetrics, ProtocolMetrics } from "./analysis.mjs";
export type { TransitionOutcome } from "./transition-outcomes.mjs";
export type { CompileOptions } from "./compiler.mjs";
export type { CompiledSpec, ConditionLimit, ConditionOrigin, ConditionPath, Diagnostic, Operation, Parameter, Rule,
  SourceLocation, Spec, SpecType, TransitionBranch, TransitionMissing, TransitionOverlap } from "./model.mjs";
export { groupConditionDiagnostics, type ConditionDiagnosticGroup } from "./diagnostic-groups.mjs";
export type { AnalysisStage, GraphStage, Stage } from "./stages.mjs";
export type { CacheOptions, ProjectOptions, ValidationOptions, ValidationThresholds } from "./pipeline-options.mjs";
export type { ExportedGraphs, GraphName, ReportFormat, Skipped, ValidationMetrics, ValidationReport } from "./validation-report.mjs";
export type { ValidationSummary, VerificationCheck, VerificationFinding, VerificationSummary } from "./validation-summary.mjs";
export type { ValidationOmission, ValidationOmissionKind } from "./validation-omissions.mjs";
export type { Coverage, Metric, MetricCoverage } from "./coverage.mjs";
export type { Scenario, ScenarioGraph, Step, ScenarioResult, EvaluatedScenario, ParsedScenario } from "./scenario-model.mjs";
export type { DataFlowFinding, DataFlowReport } from "./dataflow.mjs";
export type { ResourceEvent, ResourceFinding, ResourceReport } from "./resources.mjs";
export type { SystemReport } from "./system-state.mjs";
export type { CompletenessOptions, CompletenessReport, CompletenessGap, CompletenessSection,
  CompletenessMetric, CompletenessGraph, CompletenessStatus } from "./completeness.mjs";
export type { MutationKind, MutationOptions, MutationReport, MutationResult, MutationSummary } from "./mutations.mjs";
export type { SensitivityReport, SensitivityResult } from "./sensitivity.mjs";
export type { FormalizationReport, FormalizationSection } from "./formalization.mjs";
export type { FormalizationFacet, FormalizationRuleStatus, FormalizationWitness, OperationFormalization } from "./formalization-matrix.mjs";
export type { ImpactDetail, ImpactReport } from "./impact-model.mjs";
export type { ComplexityReport } from "./complexity.mjs";
export type { ExplorationOptions, ExplorationReport, CounterexampleReport, ReachabilityReport } from "./exploration.mjs";
export type { TerminationReport } from "./termination.mjs";
export type { BoundaryPoint, BoundaryReport } from "./boundaries.mjs";
export type { MinimizeOptions, MinimizeReport } from "./minimize.mjs";

export interface ValidationHooks {
  phase?: (name: string) => void;
  requestTemporary?: () => Promise<TemporaryFile>;
  beforeCommit?: () => Promise<void>;
}

const failed = (diagnostics: Diagnostic[]) => diagnostics.some(d => d.severity === "error");
const skipped = (reason: string) => ({status: "not-evaluated", reason} as const);
// Эти ошибки оставляют форму правил пригодной для подсчёта полноты.
const completenessErrors = new Set([
  "condition.path", "condition.arity", "condition.type", "condition.event", "condition.contradiction",
  "flow.type", "call.collection", "call.element", "transition.overlap", "transition.outcome-conflict",
]);

function explainScore<T extends SensitivityReport | MutationReport>(section: T): T {
  if (section.status === "not-evaluated") {
    section.reason = !section.total ? "no-applicable-rules" : section.truncated ? "budget" : "no-observations";
  }
  return section;
}

function impactGraphs({structural, data, behavior, scenarios}: Partial<ValidationGraphs>): ValidationGraphs {
  if (!structural || !data || !behavior) throw new Error("Для анализа влияния нужны все три графа");
  return {structural, data, behavior, scenarios};
}

/** Пропуски независимых этапов имеют собственные причины. */
export async function runValidation(args: ValidationOptions = {}, hooks: ValidationHooks = {}): Promise<ValidationReport> {
  const {phase = () => {}, requestTemporary, beforeCommit} = hooks;
  const options = copyValidationOptions(args);
  const limits = phaseLimits(options);
  // При каждой подготовке нужен свежий кеш модулей Node.js. Рабочий
  // поток запрашивает временный файл у родителя и не запускает второй поток.
  if (limits || (typeof options.prepare === "string" && !requestTemporary)) {
    return runTimed(options, limits, undefined, phase);
  }
  phase("input");
  const opts = await input(options);
  const {root, stage, entries, features, strong} = opts;
  const result: ValidationReport = {
    stage, strong, ok: false, diagnostics: [], metrics: {}, entries, features, scenarios: [],
    coverage: {status: "not-evaluated"}, sensitivity: {status: "not-evaluated"}, mutations: {status: "not-evaluated"},
  };
  if (opts.stage === "clear-cache") {
    phase("cache");
    await clearPrepared(opts.clearCache, {root, beforeCommit});
    result.cache = {status:"cleared", file:opts.clearCache};
    result.ok = true;
    result.summary = summarizeValidation(result);
    return result;
  }
  return withComputeLimits(opts.limits ?? defaultLimits, () => validateProject(opts, result, hooks, phase));
}

async function validateProject(opts: ProjectOptions, result: ValidationReport, hooks: ValidationHooks, phase: (name: string) => void) {
  const {root, stage, entries, features, strong, targets, prepare, prepared, skip, specOnly,
    requireFormalization, focus, limits} = opts;
  const {requestTemporary, beforeCommit} = hooks;
  if (limits) result.limits = limits;
  recordSkips(result, skip);
  const full = fullStages.some(id => id === stage);
  const wants = (key: AnalysisStage & keyof typeof skip) => (full || stage === key) && !skip[key];
  const score = scoringStages.some(id => id === stage);
  const scenariosSelected = analysisStages.some(info => info.id === stage && info.features !== "none");
  const {compileOnly, projection} = graphPlan(stage, opts.requireFormalization);
  const formalize = wants("formalization") || opts.requireFormalization;
  const discover = discoveryStages.some(wants);
  const selected = selectedSections(stage, opts.requireFormalization);
  const withBoundaries = selected.has("boundaries") && !skip.boundaries;
  const exportGraph = (name: GraphName) => opts.graphs && (!projection || name === projection);
  // Метрики и диагностики читаются независимо от живых графов.
  const needsGraph = (name: GraphName) => exportGraph(name) || wants("impact") ||
    (name === "structural" && (formalize || withBoundaries || wants("completeness"))) ||
    (name === "behavior" && wants("complexity"));
  const {diagnostics, metrics} = result;
  const graphs: Partial<ValidationGraphs> = {};
  const append = (items: Diagnostic[]) => { for (const item of items) diagnostics.push(item); };
  let staticDiagnostics: readonly Diagnostic[] | undefined;
  let blockingDiagnostics: readonly Diagnostic[] | undefined;
  let scenarioDiagnostics: readonly Diagnostic[] | undefined;
  let blocker: "compile-error" | "check-error" | undefined;
  let compiled = false, gherkinRan = false, invalid = false;
  if (opts.graphs) result.graphs = {};
  function finish() {
    const out = result.graphs;
    if (out && Object.keys(graphs).length) {
      phase("graphs");
      if (graphs.structural && exportGraph("structural")) out.structural = graphs.structural.export();
      if (graphs.data && exportGraph("data")) out.data = graphs.data.export();
      if (graphs.behavior && exportGraph("behavior")) out.behavior = graphs.behavior.export();
      if (graphs.scenarios && exportGraph("scenarios")) out.scenarios = graphs.scenarios.export();
    }
    const scenarioReason = skip.scenarios ?? (specOnly ? "spec-only" :
      !scenariosSelected ? "stage" : blocker ?? (stage === "gherkin" ? "no-spec" :
        invalid ? "scenario-error" : !result.scenarios.length ? "no-scenarios" : undefined));
    const gherkinReason = skip.gherkin ?? (specOnly ? "spec-only" :
      !scenariosSelected ? "stage" : features.length && blocker ? blocker : "no-scenarios");
    result.summary = summarizeValidation(result, {staticDiagnostics, blocker, blockingDiagnostics, gherkinRan, gherkinReason,
      scenarioReason, scenarioDiagnostics, scenarioError:invalid, compiled, specOnly, requireFormalization});
    const conditionGroups = groupConditionDiagnostics(diagnostics);
    if (conditionGroups.length) result.conditionGroups = conditionGroups;
    return result;
  }

  let ir: Spec | undefined;
  let savePrepared: (() => Promise<void>) | undefined;
  if (stage !== "gherkin") {
    let source: PreparedData | {ir: Spec} | undefined;
    let fresh: CompiledSpec | undefined;
    let key: string | undefined;
    if (prepared) {
      phase("cache");
      source = focus ? {ir:await readPreparedModel(prepared, {root, entries})} :
        await readPrepared(prepared, {root, entries, graphs:graphStages.filter(needsGraph), limits});
      result.cache = {status:"reused", file:prepared};
    } else if (!entries.length) {
      diagnostics.push({severity:"error", code:"MISSING_SPEC", message:"Нет точек входа .tsp"});
    } else {
      if (prepare) {
        phase("cache");
        await assertAvailable(prepare);
        key = await fingerprint(root, entries);
      }
      phase("compile");
      const compile = validationWorker in hooks ? compileInWorker : compileSpec;
      fresh = await compile(opts);
      source = {ir:fresh};
    }
    ir = source?.ir;
    compiled = source !== undefined;
    if (ir) append(ir.diagnostics);
    if (!source || !ir || failed(diagnostics)) {
      blocker = "compile-error";
      blockingDiagnostics = diagnostics.filter(d => d.severity === "error");
      if (focus) result.requestedFocus = focus;
    }
    else {
      if (!focus) {
        metrics.operations = ir.operations.length;
        metrics.types = ir.types.length;
        metrics.rules = ir.rules.length;
        if (ir.structural) graphs.structural = ir.structural;
      }
      let freshAnalysis: Analysis | undefined;
      if (compileOnly) {
        if ("analysis" in source) metrics.structural = source.analysis.metrics.structural;
        else if (source.ir.structural) metrics.structural = graphMetrics(source.ir.structural);
      } else {
        let analysis: PreparedData["analysis"] | Analysis;
        if ("analysis" in source) analysis = source.analysis;
        else {
          phase("check");
          freshAnalysis = analyzeSpec(source.ir, focus);
          analysis = freshAnalysis;
        }
        if (freshAnalysis?.focus) result.focus = freshAnalysis.focus;
        if (analysis.usage) result.usage = analysis.usage;
        staticDiagnostics = analysis.diagnostics;
        if (analysis.transitionOutcomes?.length) result.transitionOutcomes = analysis.transitionOutcomes;
        if (analysis.recoveryPlans?.length) result.recoveryPlans = analysis.recoveryPlans;
        append(analysis.diagnostics);
        if (!focus) Object.assign(metrics, analysis.metrics);
        if (analysis.data) graphs.data = analysis.data;
        if (analysis.behavior) graphs.behavior = analysis.behavior;
        // Логическое противоречие оставляет структуру связей пригодной
        // для поиска свидетельств. Ошибка всё равно блокирует успех.
        const inspect = strong || designFields.some(id => id === stage);
        const unsafe = analysis.diagnostics.filter(d => d.severity === "error" &&
          (!inspect || !["condition.contradiction","transition.overlap","transition.outcome-conflict"].includes(d.code)));
        if (unsafe.length) {
          blocker = "check-error";
          blockingDiagnostics = unsafe;
        }
      }
      // Записываем свежий результат после проверки качества выбранного этапа.
      if (prepare && key !== undefined && fresh) {
        const fingerprint = key, ir = fresh;
        savePrepared = () => writePrepared(prepare, {root, entries, fingerprint, ir,
          analysis:freshAnalysis, limits, requestTemporary, beforeCommit});
      }
    }
  }
  // Отсутствие обязательств не мешает проверять имеющиеся правила и трассы.
  if (formalize) {
    if (blocker !== "compile-error") phase("formalization");
    const report = !ir || blocker === "compile-error" ? skipped("compile-error") : analyzeFormalization(ir, diagnostics);
    result.formalization = {required: opts.requireFormalization, ...report};
    if (opts.requireFormalization && report.status === "evaluated") {
      for (const {id, source, reason, dependsOn} of report.operations.missing) {
        diagnostics.push({severity: "error", code: "formalization.missing", operation: id, source, reason,
          ...(dependsOn && {dependsOn}), message: id + (dependsOn ? " — проверяемые правила исключены из зачёта из-за ошибок"
            : " — нет проверяемого поведенческого правила или обоснованного исключения")});
      }
    }
  }
  const finishBlocked = (reason: "compile-error" | "check-error") => {
    for (const key of designFields) if (selected.has(key) && !skip[key]) result[key] = skipped(reason);
    for (const key of ["coverage", "sensitivity", "mutations"] as const) {
      const section = result[key];
      if (selected.has(key) && !skip[key] && section.status === "not-evaluated" && !("reason" in section && section.reason)) {
        result[key] = skipped(specOnly ? "spec-only" : reason);
      }
    }
    if (ir && reason === "check-error" && wants("completeness") &&
        staticDiagnostics?.every(d => d.severity !== "error" || completenessErrors.has(d.code))) {
      phase("completeness");
      result.completeness = analyzeCompleteness(ir, {
        checkError:true, diagnostics:staticDiagnostics, skip:result.skipped, specOnly:opts.specOnly,
        transitionOutcomes:result.transitionOutcomes ?? [],
      });
    }
    return finish();
  };
  if (blocker && !strong) return finishBlocked(blocker);
  const {sensitivity, mutations, boundaries, ...thresholds} = opts.thresholds;
  const needsTrace = !skip.gherkin && (score || features.length > 0);
  if (needsTrace) {
    phase(skip.scenarios ? "gherkin" : "scenarios");
    const run = await runScenarios(blocker || skip.scenarios ? null : ir, {
      root, features, thresholds: blocker ? {} : thresholds, measureCoverage: !skip.coverage,
    });
    gherkinRan = features.length > 0;
    append(run.diagnostics);
    result.scenarios = run.scenarios;
    if (!skip.coverage) result.coverage = run.coverage;
    scenarioDiagnostics = run.diagnostics.filter(d => d.severity === "error" &&
      !["COVERAGE_LOW","COVERAGE_EMPTY","COVERAGE_MISSING"].includes(d.code));
    invalid = scenarioDiagnostics.length > 0;
    if (features.length && ir && !blocker && !skip.scenarios) {
      metrics.scenarios = graphMetrics(run.graph);
      graphs.scenarios = run.graph;
    }
  }
  const reason = opts.specOnly ? "spec-only" : blocker ?? (invalid ? "scenario-error" : !result.scenarios.length ? "no-scenarios" : undefined);
  if (!skip.gherkin) {
    if (opts.specOnly) result.gherkin = skipped("spec-only");
    else if (strong || skip.scenarios) result.gherkin = !features.length ? skipped("no-scenarios") :
      {status: invalid ? "failed" : "evaluated", linked: !blocker && !skip.scenarios};
  }
  if (reason) {
    if (selected.has("coverage") && !skip.coverage && result.coverage.status === "not-evaluated") result.coverage = skipped(reason);
    if (selected.has("sensitivity") && !skip.sensitivity) result.sensitivity = skipped(reason);
    if (selected.has("mutations") && !skip.mutations) result.mutations = skipped(reason);
  }
  if (blocker) return finishBlocked(blocker);
  if (ir) {
    const scenarios = result.scenarios.filter(s => s.status === "passed" || s.status === "negative");
    let sensitivityReport: SensitivityReport | undefined;
    let mutationReport: MutationReport | undefined;
    if ((score || stage === "sensitivity") && !reason && !skip.sensitivity) {
      phase("sensitivity");
      sensitivityReport = explainScore(assessSensitivity(ir, scenarios, strong ? {budget:Number.MAX_SAFE_INTEGER} : {}));
      result.sensitivity = sensitivityReport;
    }
    if (score && !reason && !skip.mutations) {
      phase("mutations");
      mutationReport = explainScore(assessMutations(ir, scenarios, opts.mutations));
      result.mutations = mutationReport;
    }
    // Передаём и отказавшие трассы. Каждый анализ определяет, что они подтверждают.
    const traces = graphs.scenarios ? {scenarios:result.scenarios, graph:graphs.scenarios} : {};
    if (wants("dataflow")) {
      phase("dataflow");
      result.dataflow = analyzeDataFlow(ir, traces);
      append(result.dataflow.diagnostics);
    }
    if (wants("resources")) {
      phase("resources");
      result.resources = analyzeResources(ir, traces);
      append(result.resources.diagnostics);
    }
    if (wants("system")) {
      phase("system");
      // При --skip resources остаются только протоколы. Для отдельного
      // system получаем события без статического разбора путей ресурсов.
      const source = stage === "system" ? resourceEvents(ir, traces) :
        result.resources && "events" in result.resources ? result.resources : undefined;
      result.system = analyzeSystem(ir, {...traces, events:source?.events, eventsPartial:source?.eventsPartial});
      append(result.system.diagnostics);
    }
    if (wants("completeness")) {
      phase("completeness");
      const {dataflow, resources} = result;
      result.completeness = analyzeCompleteness(ir, {
        ...traces, skip:result.skipped, diagnostics:staticDiagnostics, specOnly:opts.specOnly,
        transitionOutcomes:result.transitionOutcomes ?? [],
        dataflow:dataflow && "inputs" in dataflow ? dataflow : undefined,
        resources:resources && "events" in resources ? resources : undefined,
      });
    }
    if (withBoundaries) {
      phase("boundaries");
      result.boundaries = analyzeBoundaries(ir, scenarios, {strong});
      append(result.boundaries.diagnostics);
    }
    const boundaryReport = result.boundaries && "points" in result.boundaries ? result.boundaries : undefined;
    if (discover) {
      phase(skip.termination ? "exploration" : "termination");
      const data = exploreBehavior(ir, {boundaries:boundaryReport, scenarios, strong, stage,
        enabled: {termination:wants("termination"), reachability:wants("reachability"), counterexamples:wants("counterexamples")},
        depth:opts.depth, budget:opts.explorationBudget}, skip.termination ? undefined : () => phase("exploration"));
      append(data.diagnostics);
      if (wants("termination")) result.termination = data.termination;
      if (wants("reachability")) result.reachability = data.reachability;
      if (wants("counterexamples")) result.counterexamples = data.counterexamples;
    }
    if (wants("impact")) {
      phase("impact");
      result.impact = analyzeImpact(ir, {targets, graphs:impactGraphs(graphs), scenarios});
      append(result.impact.diagnostics);
    }
    if (wants("complexity")) {
      phase("complexity");
      result.complexity = analyzeComplexity(ir, {graphs});
    }
    if (wants("minimize")) {
      if (reason) result.minimize = skipped(reason);
      else {
        phase("minimize");
        result.minimize = minimizeScenarios(ir, scenarios, {
          strong, boundaries:boundaryReport, mutations:mutationReport, sensitivity:sensitivityReport,
        });
        append(result.minimize.diagnostics);
      }
    }
  }
  phase("quality");
  qualityChecks(result, opts);
  result.ok = !failed(diagnostics);
  finish();
  if (prepare && result.ok && savePrepared) {
    phase("cache");
    await savePrepared();
    result.cache = {status:"created", file:prepare};
  }
  return result;
}
