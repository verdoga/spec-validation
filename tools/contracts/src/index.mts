import { compileInWorker, compileSpec } from "./compiler.mjs";
import { analyzeSpec, graphMetrics, type Analysis } from "./analysis.mjs";
import { defaultLimits, withComputeLimits } from "./compute-limits.mjs";
import { analyzeFormalization } from "./formalization.mjs";
import { runScenarios } from "./gherkin.mjs";
import { assessSensitivity } from "./sensitivity.mjs";
import { assessMutations, mutationKinds } from "./mutations.mjs";
import { copyValidationOptions, discoveryStages, fullStages, scoringStages, input, InputError } from "./pipeline-options.mjs";
import { analysisStages, graphPlan, graphStages } from "./stages.mjs";
import { designFields, qualityChecks } from "./quality.mjs";
import { exploreBehavior } from "./exploration.mjs";
import { analyzeBoundaries } from "./boundaries.mjs";
import { analyzeChanges } from "./changes.mjs";
import { analyzeFeasibility } from "./feasibility.mjs";
import { analyzePriorities } from "./priorities.mjs";
import { minimizeScenarios } from "./minimize.mjs";
import { analyzeImpact, scopeImpactTargets } from "./impact.mjs";
export { expandImpact } from "./impact.mjs";
import { analyzeComplexity, analyzeComplexityInputs } from "./complexity.mjs";
import { analyzeDataFlow } from "./dataflow.mjs";
import { analyzeResources, resourceEvents } from "./resources.mjs";
import { analyzeSystem, systemStateAt } from "./system-state.mjs";
import { analyzeCompleteness } from "./completeness.mjs";
import { phaseLimits, runTimed } from "./timeouts.mjs";
import { validationWorker } from "./worker-protocol.mjs";
import { progressPhase, ValidationInterrupted, withProgress, type ProgressListener, type ValidationProgress } from "./validation-progress.mjs";

export { compileSpec, analyzeSpec, graphMetrics, runScenarios, assessSensitivity, assessMutations, mutationKinds };
export { analyzeFormalization };
export { analyzeDataFlow, analyzeResources, analyzeSystem, systemStateAt, analyzeCompleteness };
export { missingDataFlow } from "./dataflow.mjs";
export { exploreBehavior, analyzeBoundaries, minimizeScenarios, analyzeImpact, analyzeComplexity };
export { analyzeInputWidth } from "./input-width.mjs";
export { analyzeInputUsage } from "./input-usage.mjs";
export { analyzeChanges, analyzeFeasibility, analyzePriorities };
export { expandChanges } from './changes.mjs';
export { analysisStages } from "./stages.mjs";
export { InputError } from "./pipeline-options.mjs";
export { ValidationInterrupted, type ValidationProgress } from "./validation-progress.mjs";
export { normalizeFocus, type AnalysisFocus, type FocusReport } from "./analysis-focus.mjs";
export { currentLimits, defaultLimits, maxLimits, normalizeLimits, parseComputeLimits, withComputeLimits,
  type ComputeLimits, type ComputeUsage } from "./compute-limits.mjs";
export { evaluateCondition, validateCondition, analyzeCondition, conditionPaths } from "./conditions.mjs";
export { validateExpression, expressionType, evaluateExpression, unknown } from "./conditions.mjs";
export { parseFeature } from "./gherkin.mjs";
export { validFixtureName, validFixturePath, type FixtureOptions, type FixtureSource } from "./named-fixtures.mjs";
export { simulate } from "./trace.mjs";
export { importGraph } from "./contract-graph.mjs";
export { vocabulary } from "./vocabulary.mjs";

import { assertAvailable, clearPrepared, fingerprint, readPrepared, readPreparedModel, writePrepared } from "./prepared-cache.mjs";
import { groupConditionDiagnostics } from "./diagnostic-groups.mjs";
import { comparisonTargets, createComparisonIndex, diagnosticCheck } from "./report-comparison-index.mjs";
import type { PreparedData, TemporaryFile } from "./prepared-cache.mjs";
import type { CompiledSpec, Diagnostic, Spec } from "./model.mjs";
import type { AnalysisStage } from "./stages.mjs";
import type { ProjectOptions, ValidationOptions } from "./pipeline-options.mjs";
import { recordSkips, type GraphName, type ValidationGraphs, type ValidationReport } from "./validation-report.mjs";
import { summarizeValidation } from "./validation-summary.mjs";
import { selectedSections } from "./validation-omissions.mjs";
import type { SensitivityReport, MutationReport } from "./mutation-model.mjs";
import { planPartialValidation, type PartialAnalysisProjection, type PartialValidationPlan } from "./partial-validation.mjs";
import { runPartialScenarios } from "./partial-scenarios.mjs";

export { skipCatalog, skipNames, type SkipName, type SkipPlan } from "./skip-plan.mjs";
export type { Analysis, GraphMetrics, ProtocolMetrics } from "./analysis.mjs";
export type { TransitionOutcome } from "./transition-outcomes.mjs";
export type { CompileOptions } from "./compiler.mjs";
export type { CompiledSpec, ConditionLimit, ConditionOrigin, ConditionPath, Diagnostic, Operation, Parameter, Rule,
  SourceLocation, Spec, SpecType, TransitionBranch, TransitionMissing, TransitionOverlap } from "./model.mjs";
export { groupConditionDiagnostics, type ConditionDiagnosticGroup } from "./diagnostic-groups.mjs";
export { compareReports, type ComparisonApplication, type ComparisonGroup, type ComparisonIndex, type ComparisonReason,
  type ReportComparison } from "./report-comparison.mjs";
export type { AnalysisStage, GraphStage, Stage } from "./stages.mjs";
export type { CacheOptions, ProjectOptions, ValidationOptions, ValidationThresholds } from "./pipeline-options.mjs";
export type { ExportedGraphs, GraphName, PartialAnalysisSection, ReportFormat, Skipped, ValidationMetrics,
  ValidationReport } from "./validation-report.mjs";
export type { PartialAnalysisReport } from "./partial-validation.mjs";
export type { BlockedScenarioPath, BlockerExplanation, BlockingDiagnostic, PartialDependencyEdge,
  PartialDependencyNode, PartialDependencyRelation, ScenarioPathTarget } from "./partial-paths.mjs";
export type { ScenarioReplay } from "./scenario-replay-report.mjs";
export type { ValidationSummary, VerificationCheck, VerificationFinding, VerificationSummary } from "./validation-summary.mjs";
export type { ValidationOmission, ValidationOmissionKind } from "./validation-omissions.mjs";
export type { Coverage, Metric, MetricCoverage } from "./coverage.mjs";
export type { Scenario, ScenarioGraph, Step, StateFlowOpenStep, ScenarioResult, EvaluatedScenario, ParsedScenario } from "./scenario-model.mjs";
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
export type { InputAnalysisScope, InputWidthReport, InputWidthSignal, InputExcessSignal } from "./input-width.mjs";
export type { InputUsageReport, InputPathUsage, InputPathStatus, InputUsageEvidence } from "./input-usage.mjs";
export type { ExplorationOptions, ExplorationReport, CounterexampleReport, ReachabilityReport } from "./exploration.mjs";
export type { TerminationReport } from "./termination.mjs";
export type { BoundaryPoint, BoundaryReport } from "./boundaries.mjs";
export type { ChangesBasis, ChangesBranch, ChangesCompactOperation, ChangesOptions, ChangesReport, ChangesResult,
  ChangesTables } from "./changes.mjs";
export type { FeasibilityConditionObservation, FeasibilityConditionObservations, FeasibilityDiagnosis, FeasibilityDiagnosisCategory,
  FeasibilityLimit, FeasibilityLimitCode, FeasibilityLimitPhase, FeasibilityUnknownSummary,
  FeasibilityOutcome, FeasibilityReason, FeasibilityReport, FeasibilityRule, FeasibilityState,
  FeasibilityWitness } from "./feasibility.mjs";
export type { PrioritiesReport, PriorityCause, PriorityTarget } from "./priorities.mjs";
export type { MinimizeOptions, MinimizeReport } from "./minimize.mjs";

export interface ValidationHooks {
  phase?: (name: string) => void;
  progress?: ProgressListener;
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
  const {phase: onPhase, progress, requestTemporary} = hooks;
  const options = copyValidationOptions(args);
  const limits = phaseLimits(options);
  // При каждой подготовке нужен свежий кеш модулей Node.js. Рабочий
  // поток запрашивает временный файл у родителя и не запускает второй поток.
  if (limits || (typeof options.prepare === "string" && !requestTemporary)) {
    return runTimed(options, limits, undefined, onPhase, progress);
  }
  let last: ValidationProgress | undefined;
  try {
    return await withProgress(snapshot => {
      last = snapshot;
      progress?.(snapshot);
    }, () => runProject(options, hooks, name => {
      onPhase?.(name);
      progressPhase(name);
    }));
  } catch (error) {
    if (!last || error instanceof InputError || error instanceof ValidationInterrupted) throw error;
    throw new ValidationInterrupted(error, last);
  }
}

async function runProject(options: ValidationOptions, hooks: ValidationHooks, phase: (name: string) => void) {
  phase("input");
  const opts = await input(options);
  const {root, stage, entries, features, strong} = opts;
  const result: ValidationReport = {
    stage, strong, ok: false, diagnostics: [], metrics: {}, entries, features, scenarios: [],
    coverage: {status: "not-evaluated"}, sensitivity: {status: "not-evaluated"}, mutations: {status: "not-evaluated"},
  };
  if (opts.stage === "clear-cache") {
    phase("cache");
    await clearPrepared(opts.clearCache, {root, beforeCommit:hooks.beforeCommit});
    result.cache = {status:"cleared", file:opts.clearCache};
    result.ok = true;
    result.summary = summarizeValidation(result);
    result.comparisonIndex = createComparisonIndex(undefined, result);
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
  const partialRequested = !focus && (wants("priorities") || designFields.some(key => selected.has(key) && !skip[key]) ||
    (features.length > 0 && selected.has("scenarios") && !skip.scenarios));
  const exportGraph = (name: GraphName) => opts.graphs && (!projection || name === projection);
  // Метрики и диагностики читаются независимо от живых графов.
  const needsGraph = (name: GraphName) => exportGraph(name) || wants("impact") ||
    (name === "structural" && (formalize || withBoundaries || wants("completeness") || wants("complexity"))) ||
    (name === "behavior" && wants("complexity"));
  const {diagnostics, metrics} = result;
  const graphs: Partial<ValidationGraphs> = {};
  const diagnosticChecks = new Map<Diagnostic, string>();
  function record(item: Diagnostic, check?: string) {
    diagnostics.push(item);
    if (check && diagnosticCheck(item) !== check) diagnosticChecks.set(item, check);
  }
  function append(items: readonly Diagnostic[], check?: string) {
    for (const item of items) record(item, check);
  }
  let staticDiagnostics: readonly Diagnostic[] | undefined;
  let blockingDiagnostics: readonly Diagnostic[] | undefined;
  let scenarioDiagnostics: readonly Diagnostic[] | undefined;
  let blocker: "compile-error" | "check-error" | undefined;
  let originalIr: Spec | undefined, ir: Spec | undefined;
  let analysisForDesign: PartialAnalysisProjection | PreparedData["analysis"] | Analysis | undefined;
  let partial: PartialValidationPlan | undefined;
  let compiled = false, gherkinRan = false, invalid = false;
  const markScoped = (section: string) => result.partialAnalysis?.sections.push(section);
  function omitDesign(reason: string) {
    for (const key of designFields) if (selected.has(key) && !skip[key] && !result[key]) result[key] = skipped(reason);
  }
  if (opts.graphs) result.graphs = {};
  function finish() {
    const conditionGroups = groupConditionDiagnostics(diagnostics);
    if (conditionGroups.length) result.conditionGroups = conditionGroups;
    if (wants("priorities")) {
      phase("priorities");
      result.priorities = analyzePriorities(originalIr, result);
    }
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
        result.partialAnalysis?.blockedScenarios?.length && !result.partialAnalysis.sections.includes("scenarios") ? "check-error" :
        invalid ? "scenario-error" : !result.scenarios.length ? "no-scenarios" : undefined));
    const gherkinReason = skip.gherkin ?? (specOnly ? "spec-only" :
      !scenariosSelected ? "stage" : features.length && blocker ? blocker : "no-scenarios");
    result.summary = summarizeValidation(result, {staticDiagnostics, blocker, blockingDiagnostics, gherkinRan, gherkinReason,
      scenarioReason, scenarioDiagnostics, scenarioError:invalid, compiled, specOnly, requireFormalization});
    result.comparisonIndex = createComparisonIndex(originalIr, result, {settings:opts,
      ...(diagnosticChecks.size && {diagnosticChecks}), evaluatedTargets:comparisonTargets(result)});
    return result;
  }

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
    originalIr = ir = source?.ir;
    compiled = source !== undefined;
    if (ir) append(ir.diagnostics, "compile");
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
        append(analysis.diagnostics, "check");
        if (!focus) Object.assign(metrics, analysis.metrics);
        if (analysis.data) graphs.data = analysis.data;
        if (analysis.behavior) graphs.behavior = analysis.behavior;
        // Логическое противоречие оставляет структуру связей пригодной
        // для поиска свидетельств. Ошибка всё равно блокирует успех.
        const inspect = strong || designFields.some(id => id === stage);
        const unsafe = analysis.diagnostics.filter(d => d.severity === "error" &&
          (!inspect || !["condition.contradiction","transition.overlap","transition.outcome-conflict"].includes(d.code)));
        if (unsafe.length) {
          blockingDiagnostics = unsafe;
          if (partialRequested) {
            // Полный кеш check обычно не содержит ошибок. При чтении
            // готовых статических ошибок нужны также все связи зависимостей.
            if (prepared && (!ir.structural || !analysis.data || !analysis.behavior)) {
              phase("cache");
              const restored = await readPrepared(prepared, {root, entries, limits});
              if ("analysis" in restored) {
                originalIr = ir = restored.ir;
                analysis = {...restored.analysis, diagnostics:analysis.diagnostics};
              }
            }
            if (prepared) phase("check");
            partial = planPartialValidation(ir, analysis, unsafe, diagnostics);
            result.partialAnalysis = {...partial.report, sections:[]};
          }
          if (partial?.report.status !== "partial") blocker = "check-error";
        }
        analysisForDesign = partial?.analysis ?? analysis;
        ir = partial?.spec ?? ir;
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
    const report = !originalIr || blocker === "compile-error" ? skipped("compile-error") :
      analyzeFormalization(originalIr, diagnostics);
    result.formalization = {required: opts.requireFormalization, ...report};
    if (opts.requireFormalization && report.status === "evaluated") {
      for (const {id, source, reason, dependsOn} of report.operations.missing) {
        diagnostics.push({severity: "error", code: "formalization.missing", operation: id, source, reason,
          ...(dependsOn && {dependsOn}), message: id + (dependsOn ? " — проверяемые правила исключены из зачёта из-за ошибок"
            : " — нет проверяемого поведенческого правила или обоснованного исключения")});
      }
    }
  }
  const {sensitivity: _sensitivity, mutations: _mutations, boundaries: _boundaries, ...thresholds} = opts.thresholds;
  const needsTrace = !skip.gherkin && ((!blocker && score) || features.length > 0);
  let linkedScenarios: ValidationReport["scenarios"] = [];
  if (needsTrace) {
    phase(skip.scenarios ? "gherkin" : "scenarios");
    const options = {root, features, fixtures: opts.fixtures, fixtureRoot: opts.fixtureRoot,
      measureCoverage: stage !== "priorities" && !skip.coverage};
    const scoped = features.length > 0 && partial && originalIr && !skip.scenarios ?
      await runPartialScenarios(originalIr, partial, options) : undefined;
    const run = scoped ?? await runScenarios(blocker || skip.scenarios ? null : ir, {
      ...options, thresholds: blocker || partial ? {} : thresholds,
    });
    gherkinRan = features.length > 0;
    const evaluatedScenarios = new Set(run.scenarios.filter(item => item.hits).map(item => item.id));
    for (const item of run.diagnostics) {
      record(item, item.scenario ? evaluatedScenarios.has(item.scenario) ? "scenarios" : "gherkin" : undefined);
    }
    result.scenarios = run.scenarios;
    if (!skip.coverage) result.coverage = run.coverage;
    linkedScenarios = scoped?.linked ?? run.scenarios;
    if (scoped && result.partialAnalysis) {
      if (scoped.blockedScenarios.length) result.partialAnalysis.blockedScenarios = scoped.blockedScenarios;
      if (scoped.blockedScenarioPaths.length) result.partialAnalysis.blockedScenarioPaths = scoped.blockedScenarioPaths;
      if (scoped.scenarioReplays.length) result.partialAnalysis.scenarioReplays = scoped.scenarioReplays;
      if (scoped.linked.length) markScoped("scenarios");
      if (scoped.localCoverage) {
        result.partialAnalysis.coverage = scoped.localCoverage;
        markScoped("coverage");
      }
    }
    scenarioDiagnostics = run.diagnostics.filter(d => d.severity === "error" &&
      !["COVERAGE_LOW","COVERAGE_EMPTY","COVERAGE_MISSING"].includes(d.code));
    invalid = scenarioDiagnostics.length > 0;
    if (features.length && ir && !blocker && !skip.scenarios && (!scoped || scoped.linked.length)) {
      metrics.scenarios = graphMetrics(run.graph);
      graphs.scenarios = run.graph;
    }
  }
  const unavailableTraces = partial && features.length && !linkedScenarios.length &&
    result.partialAnalysis?.blockedScenarios?.length ? "check-error" : undefined;
  const reason = opts.specOnly ? "spec-only" : blocker ?? unavailableTraces ??
    (invalid && (!partial || !linkedScenarios.some(s => s.status === "passed" || s.status === "negative")) ?
      "scenario-error" : !linkedScenarios.length ? "no-scenarios" : undefined);
  if (!skip.gherkin) {
    if (opts.specOnly) result.gherkin = skipped("spec-only");
    else if (strong || skip.scenarios || (features.length && (blocker || partial))) {
      result.gherkin = !features.length ? skipped("no-scenarios") :
        {status: invalid ? "failed" : "evaluated",
          linked: !blocker && !skip.scenarios && (!partial || linkedScenarios.length > 0)};
    }
  }
  const coverageReason = partial && features.length ? "check-error" : reason;
  if (coverageReason && selected.has("coverage") && !skip.coverage && result.coverage.status === "not-evaluated") {
    result.coverage = skipped(coverageReason);
  }
  if (reason) {
    if (selected.has("sensitivity") && !skip.sensitivity) result.sensitivity = skipped(reason);
    if (selected.has("mutations") && !skip.mutations) result.mutations = skipped(reason);
  }
  const scenarios = linkedScenarios.filter(s => s.status === "passed" || s.status === "negative");
  const replaySpec = partial?.replaySpec;
  const traces = {replaySpec, ...(graphs.scenarios && {scenarios:linkedScenarios, graph:graphs.scenarios})};
  const designGraphs = partial ? {
    structural:partial.spec.structural, data:analysisForDesign?.data, behavior:analysisForDesign?.behavior,
    scenarios:graphs.scenarios,
  } : graphs;
  const localPlan = partial?.local ?? partial;
  const localIr = localPlan?.report.status === "blocked" ? undefined : localPlan?.spec ?? (!blocker ? ir : undefined);
  function localPhase(section: string) {
    phase(section);
    if (partial?.local && result.partialAnalysis) {
      (result.partialAnalysis.localSections ??= []).push(section);
    } else markScoped(section);
  }
  function runComplexity(activeIr?: Spec) {
    const inputIr = localIr ?? activeIr;
    if (!wants("complexity") || !inputIr) return;
    phase("complexity");
    const scope = !partial ? "full" : partial.local && localIr ? "local" : "connected";
    if (partial && result.partialAnalysis) {
      const sections = scope === "local" ?
        (result.partialAnalysis.localSections ??= []) : result.partialAnalysis.sections;
      sections.push("complexity.inputWidth", "complexity.inputUsage");
    }
    const inputs = analyzeComplexityInputs(inputIr, {
      scope, supportOperations:localIr ? localPlan?.supportOperations : undefined,
    });
    if (activeIr) {
      markScoped("complexity");
      result.complexity = analyzeComplexity(activeIr, {graphs:designGraphs, inputs});
    } else if (blocker) {
      result.complexity = {...skipped(blocker), ...inputs};
    }
  }
  function runLocalAnalyses() {
    if (!localIr) return;
    if (withBoundaries) {
      localPhase("boundaries");
      result.boundaries = analyzeBoundaries(localIr, scenarios, {strong, supportOperations:localPlan?.supportOperations,
        replaySpec:localPlan?.replaySpec});
      append(result.boundaries.diagnostics, "boundaries");
    }
    if (wants("feasibility")) {
      localPhase("feasibility");
      result.feasibility = analyzeFeasibility(localIr);
      append(result.feasibility.diagnostics, "feasibility");
    }
    if (wants("changes")) {
      localPhase("changes");
      result.changes = analyzeChanges(localIr);
      append(result.changes.diagnostics, "changes");
    }
  }
  function runImpact(activeIr?: Spec) {
    if (!wants("impact") || (!activeIr && !(partial && targets))) return;
    phase("impact");
    const projected = activeIr && {ir:activeIr, graphs:impactGraphs(designGraphs)};
    let availableTargets = targets;
    if (partial && originalIr && result.partialAnalysis && targets) {
      const scope = scopeImpactTargets(targets, {original:{ir:originalIr, graphs:impactGraphs(graphs)}, projected,
        causeOf:partial.causeOf, causes:result.partialAnalysis.causes});
      if (scope.blocked.length) result.partialAnalysis.blockedImpactTargets = scope.blocked;
      append(scope.diagnostics, "impact");
      availableTargets = scope.available;
    }
    if (!projected) return;
    if (availableTargets && !availableTargets.length) result.impact = skipped("check-error");
    else {
      markScoped("impact");
      result.impact = analyzeImpact(projected.ir, {targets:availableTargets, graphs:projected.graphs, scenarios});
      append(result.impact.diagnostics, "impact");
    }
  }
  if (blocker) {
    runLocalAnalyses();
    runComplexity();
    runImpact();
    omitDesign(blocker);
    if (originalIr && partial?.report.scope === "local" && wants("completeness") &&
        staticDiagnostics?.every(d => d.severity !== "error" || completenessErrors.has(d.code))) {
      phase("completeness");
      result.completeness = analyzeCompleteness(originalIr, {
        checkError:true, diagnostics:staticDiagnostics, skip:result.skipped, specOnly,
        transitionOutcomes:result.transitionOutcomes ?? [],
      });
    }
    return finish();
  }
  if (ir) {
    let sensitivityReport: SensitivityReport | undefined;
    let mutationReport: MutationReport | undefined;
    if ((score || stage === "sensitivity") && !reason && !skip.sensitivity) {
      phase("sensitivity");
      markScoped("sensitivity");
      sensitivityReport = explainScore(assessSensitivity(ir, scenarios, {
        ...(strong && {budget:Number.MAX_SAFE_INTEGER}), replaySpec,
      }));
      result.sensitivity = sensitivityReport;
    }
    if (score && !reason && !skip.mutations) {
      phase("mutations");
      markScoped("mutations");
      mutationReport = explainScore(assessMutations(ir, scenarios, {...opts.mutations, replaySpec}));
      result.mutations = mutationReport;
    }
    // Передаём и отказавшие трассы. Каждый анализ определяет, что они подтверждают.
    if (wants("dataflow")) {
      phase("dataflow");
      markScoped("dataflow");
      result.dataflow = analyzeDataFlow(ir, traces);
      append(result.dataflow.diagnostics, "dataflow");
    }
    if (wants("resources")) {
      phase("resources");
      markScoped("resources");
      result.resources = analyzeResources(ir, traces);
      append(result.resources.diagnostics, "resources");
    }
    if (wants("system")) {
      phase("system");
      markScoped("system");
      // При --skip resources остаются только протоколы. Для отдельного
      // system получаем события без статического разбора путей ресурсов.
      const source = stage === "system" ? resourceEvents(ir, traces) :
        result.resources && "events" in result.resources ? result.resources : undefined;
      result.system = analyzeSystem(ir, {...traces, events:source?.events, eventsPartial:source?.eventsPartial});
      append(result.system.diagnostics, "system");
    }
    if (wants("completeness")) {
      phase("completeness");
      markScoped("completeness");
      const {dataflow, resources} = result;
      result.completeness = analyzeCompleteness(ir, {
        ...traces, skip:result.skipped, diagnostics:analysisForDesign?.diagnostics, specOnly,
        transitionOutcomes:analysisForDesign?.transitionOutcomes ?? [],
        dataflow:dataflow && "inputs" in dataflow ? dataflow : undefined,
        resources:resources && "events" in resources ? resources : undefined,
      });
    }
    runLocalAnalyses();
    const boundaryReport = result.boundaries && "points" in result.boundaries ? result.boundaries : undefined;
    if (discover) {
      phase(skip.termination ? "exploration" : "termination");
      const data = exploreBehavior(ir, {boundaries:boundaryReport, scenarios, strong, stage, replaySpec,
        enabled: {termination:wants("termination"), reachability:wants("reachability"), counterexamples:wants("counterexamples")},
        depth:opts.depth, budget:opts.explorationBudget}, skip.termination ? undefined : () => phase("exploration"));
      append(data.diagnostics);
      if (wants("termination")) { markScoped("termination"); result.termination = data.termination; }
      if (wants("reachability")) { markScoped("reachability"); result.reachability = data.reachability; }
      if (wants("counterexamples")) { markScoped("counterexamples"); result.counterexamples = data.counterexamples; }
    }
    runImpact(ir);
    runComplexity(ir);
    if (wants("minimize")) {
      if (reason) result.minimize = skipped(reason);
      else {
        phase("minimize");
        markScoped("minimize");
        result.minimize = minimizeScenarios(ir, scenarios, {
          strong, boundaries:partial?.local ? undefined : boundaryReport, mutations:mutationReport,
          sensitivity:sensitivityReport, replaySpec,
        });
        append(result.minimize.diagnostics, "minimize");
      }
    }
  }
  if (!partial) {
    phase("quality");
    qualityChecks(result, opts);
  }
  result.ok = !failed(diagnostics);
  finish();
  if (prepare && result.ok && savePrepared) {
    phase("cache");
    await savePrepared();
    result.cache = {status:"created", file:prepare};
  }
  return result;
}
