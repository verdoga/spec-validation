import { byMetric, metrics as coverageMetrics, type Metric } from "./coverage.mjs";
import type { AnalysisFocus, FocusReport } from "./analysis-focus.mjs";
import { analysisAreaLabels, analysisScopeLines, summarizeAnalysisScope, type AnalysisArea, type AnalysisScopeSummary,
  type CoverageCounts } from "./analysis-scope-summary.mjs";
import type { CompletenessMetric } from "./completeness.mjs";
import type { FormalizationSection } from "./formalization.mjs";
import type { Diagnostic, TransitionBranch, TransitionMissing } from "./model.mjs";
import { causeDiagnostics } from "./partial-causes.mjs";
import type { ValidationReport } from "./validation-report.mjs";
import { collectOmissions, omissionDetails, selectedSections, type OmissionDiagnostic, type OmissionObservation,
  type ValidationOmission } from "./validation-omissions.mjs";
import { focusSelectors, type SkipName } from "./skip-plan.mjs";
import type { TransitionOutcome } from "./transition-outcomes.mjs";

type NotEvaluated = { status: "not-evaluated"; reason: string };
type Evaluated = { status: "evaluated" | "partial"; reason?: string };
export type VerificationCheck = (NotEvaluated | Evaluated) & { errors?: number; scope?: AnalysisArea };
export interface VerificationFinding {
  check: string;
  label: string;
  count: number;
  reason?: string;
  details?: string[];
  diagnosticIndices?: number[];
}

export interface VerificationSummary {
  checks: Record<string, VerificationCheck>;
  confirmed: VerificationFinding[];
  violations: VerificationFinding[];
  unknown: VerificationFinding[];
  limits: VerificationFinding[];
}

interface RuleCounts {
  total: number;
  covered: number;
  percent: number | null;
  missing: number;
  exempt: number;
  unchecked: number;
}
type DescriptionCounts = Evaluated & Pick<CompletenessMetric, "total" | "checked" | "missing" | "unchecked" | "percent">;
type ValidationScope = { status: "requested"; target: AnalysisFocus } | {
  status: "partial";
  target: FocusReport["scope"];
  selectedRules: number;
  selectedRuleExamples: string[];
  dependencies: Record<keyof FocusReport["dependencies"], number>;
  dependencyErrors: number;
  outcome?: Pick<TransitionOutcome, "status" | "reason" | "rules" | "transition">;
};
export interface ValidationSummary {
  scope?: ValidationScope;
  partialAnalysis?: AnalysisScopeSummary;
  rulePresence: NotEvaluated | { status: "evaluated" } & Record<"operations" | "models" | "properties", RuleCounts>;
  descriptionCompleteness: NotEvaluated | Evaluated & Record<"structural" | "data" | "transfers" | "behavior",
    NotEvaluated | DescriptionCounts> & { gapCount: number; examplesTruncated?: true; scope?: AnalysisArea };
  verification: VerificationSummary;
  scenarioCoverage: NotEvaluated | Evaluated & { metrics: Record<Metric, CoverageCounts> };
  omissions?: ValidationOmission[];
}

interface SummaryContext {
  staticDiagnostics?: readonly Diagnostic[];
  gherkinRan?: boolean;
  gherkinReason?: string;
  scenarioError?: boolean;
  scenarioReason?: string;
  blockingDiagnostics?: readonly Diagnostic[];
  scenarioDiagnostics?: readonly Diagnostic[];
  requireFormalization?: boolean;
  compiled?: boolean;
  specOnly?: boolean;
  completed?: ReadonlySet<string>;
  blocker?: "compile-error" | "check-error" | "timeout";
}

const notEvaluated = (reason: string): NotEvaluated => ({status:"not-evaluated", reason});
const evaluated = (reason?: string): Evaluated => reason ? {status:"partial", reason} : {status:"evaluated"};

function ruleCounts({total, covered, percent, missing, exempt, unchecked}: FormalizationSection): RuleCounts {
  return {total, covered, percent, missing:missing.length, exempt:exempt.length, unchecked:unchecked?.length ?? 0};
}

function descriptionCounts({status, reason, total, checked, missing, unchecked, percent}: CompletenessMetric) {
  if (status === "not-evaluated") return notEvaluated(reason ?? "empty");
  return {status, reason, total, checked, missing, unchecked, percent:status === "partial" ? null : percent};
}

function summarizeScope({focus, requestedFocus, transitionOutcomes}: ValidationReport): ValidationScope | undefined {
  if (!focus) return requestedFocus && {status:"requested", target:requestedFocus};
  const {scope, selectedRules, dependencies, dependencyErrors} = focus;
  const match = scope.outcome === undefined ? undefined : transitionOutcomes?.find(row =>
    row.operation === scope.operation && row.state === scope.state && row.outcome === scope.outcome);
  return {status:"partial", target:scope, selectedRules:selectedRules.length, dependencyErrors:dependencyErrors.length,
    selectedRuleExamples:selectedRules.slice(0, 5),
    dependencies:{rules:dependencies.rules.length, operations:dependencies.operations.length, protocols:dependencies.protocols.length},
    ...(match && {outcome:{status:match.status, reason:match.reason, rules:match.rules,
      ...(match.transition !== undefined && {transition:match.transition})}})};
}

function staticReasons(diagnostics: readonly Diagnostic[]) {
  // Порядок задаёт основную причину в checks.check. В omissions попадают все группы.
  return {
    "condition.limit": diagnostics.filter(item => item.code === "condition.limit"),
    "transition-limit": diagnostics.filter(item => item.code === "transition.limit" ||
      item.code === "transition.missing" && item.reason === "limit"),
    limit: diagnostics.filter(item => item.code === "transition.outcome-limit" && item.reason === "limit"),
    "enumeration-unavailable": diagnostics.filter(item => item.transitionOverlap?.status === "unknown"),
    "incomplete-input": diagnostics.filter(item => item.code === "transition.gap" && item.reason === "incomplete-input"),
    "unchecked-paths": diagnostics.filter(item => item.uncheckedPaths?.length),
  };
}

function summarizeVerification(report: ValidationReport, context: SummaryContext, fallback: (key: string) => string,
    checkReasons: ReturnType<typeof staticReasons>, areas: ReadonlyMap<string, AnalysisArea>): VerificationSummary {
  const {staticDiagnostics, gherkinRan, scenarioError} = context;
  const {skipReasons, dataflow, resources, termination, reachability, counterexamples, boundaries} = report;
  const result: VerificationSummary = {checks:{}, confirmed:[], violations:[], unknown:[], limits:[]};
  const {checks, confirmed, violations, unknown, limits} = result;
  function add(group: VerificationFinding[], check: string, label: string, count: number, reason?: string, diagnosticIndices?: number[]) {
    if (count) group.push({check, label, count, ...(reason && {reason}), ...(diagnosticIndices?.length && {diagnosticIndices})});
  }
  const byDiagnostic = new Map(report.diagnostics.map((diagnostic, index) => [diagnostic, index]));
  const found = (predicate: (diagnostic: Diagnostic) => boolean) => (staticDiagnostics ?? []).filter(predicate);
  function indicesOf(diagnostics: readonly Diagnostic[]) {
    return diagnostics.flatMap(diagnostic => {
      const index = byDiagnostic.get(diagnostic);
      return index === undefined ? [] : [index];
    });
  }
  function addDiagnostics(group: VerificationFinding[], label: string, diagnostics: Diagnostic[], reason?: string,
      count = diagnostics.length) {
    add(group, "check", label, count, reason, indicesOf(diagnostics));
  }
  const missingTransitions = found(d => d.code === "transition.missing");
  function addMissing(group: VerificationFinding[], label: string, category: keyof TransitionMissing) {
    const sources = missingTransitions.filter(d => d.transitionMissing?.[category]);
    const count = sources.reduce((sum, d) => sum + (d.transitionMissing?.[category] ?? 0), 0);
    addDiagnostics(group, label, sources, undefined, count);
  }
  const {"condition.limit":conditionLimits, "transition-limit":transitionLimits, limit:outcomeLimits,
    "enumeration-unavailable":possibleOverlaps, "incomplete-input":possibleGaps, "unchecked-paths":unchecked} = checkReasons;
  const guardLimits = transitionLimits.filter(d => d.code === "transition.limit");
  const uncountedMissingLimits = transitionLimits.filter(d => d.code === "transition.missing" && !d.transitionMissing?.limited);
  const contradictions = found(d => d.code === "condition.contradiction");
  const outcomeConflicts = found(d => d.code === "transition.outcome-conflict");
  const provenOverlaps = found(d => d.transitionOverlap?.status === "confirmed");
  const excludedOutcomes = report.transitionOutcomes?.filter(row => row.status === "forbidden").length ?? 0;
  const staticExcluded = new Set([...conditionLimits, ...transitionLimits, ...outcomeLimits]);
  const shownErrors = new Set([...contradictions, ...outcomeConflicts, ...provenOverlaps]);
  const otherErrors = found(d => d.severity === "error" && !staticExcluded.has(d) && !shownErrors.has(d));
  const uncheckedPaths = unchecked.reduce((sum, diagnostic) => sum + (diagnostic.uncheckedPaths?.length ?? 0), 0);
  const errors = otherErrors.length + [...shownErrors].filter(d => d.severity === "error").length;
  const staticPartial = Object.entries(checkReasons).find(([, diagnostics]) => diagnostics.length)?.[0];
  checks.compile = context.compiled ? evaluated() : notEvaluated(fallback("compile"));
  checks.check = staticDiagnostics ? {...evaluated(staticPartial), errors} : notEvaluated(fallback("check"));
  if (context.compiled && context.blocker === "compile-error") {
    add(violations, "compile", "Ошибки компиляции TypeSpec", context.blockingDiagnostics?.length ?? 0);
  }
  add(confirmed, "check", "Исключённые исходы переходов", excludedOutcomes);
  addDiagnostics(confirmed, "Состояния с избыточными запретами исходов", found(d => d.code === "transition.outcome-redundant"),
    "requires-excludes-state");
  addDiagnostics(violations, "Противоречия условий", contradictions);
  addDiagnostics(violations, "Противоречия об исходах переходов", outcomeConflicts);
  addDiagnostics(violations, "Пересечения охран", provenOverlaps, "common-input");
  addDiagnostics(violations, "Входы без действующей охраны", found(d => d.code === "transition.gap" && !!d.witness));
  addMissing(violations, "Явно разрешённые исходы без перехода", "allowed");
  addDiagnostics(violations, "Другие ошибки статической проверки", otherErrors);
  addDiagnostics(unknown, "Возможные пересечения охран", possibleOverlaps, "enumeration-unavailable");
  addDiagnostics(unknown, "Возможные пропуски охран без полного допустимого входа", possibleGaps, "incomplete-input");
  addMissing(unknown, "Исходы без перехода и без доказанного запрета", "unknown");
  add(unknown, "check", "Пути в правилах, которые не удалось проверить", uncheckedPaths);
  addDiagnostics(limits, "Условия, анализ которых достиг предела", conditionLimits);
  addDiagnostics(limits, "Группы охран, анализ которых достиг предела", guardLimits);
  addMissing(limits, "Исходы без перехода, анализ которых достиг предела", "limited");
  addDiagnostics(limits, "Другие исходы без перехода, анализ которых достиг предела", uncountedMissingLimits);
  addDiagnostics(limits, "Проверки исходов, достигшие предела", outcomeLimits, "limit");
  const protocols = Object.values(report.metrics.protocols ?? {});
  if (protocols.length) {
    const unreachable = protocols.reduce((total, protocol) => total + protocol.unreachable.length, 0);
    const total = protocols.reduce((total, protocol) => total + protocol.nodes, 0);
    add(confirmed, "check", "Структурно достижимые состояния по графу статической проверки", total - unreachable, "topology");
    add(violations, "check", "Структурно недостижимые состояния по графу статической проверки", unreachable, "topology");
  }
  if (report.recoveryPlans?.length) {
    let verified = 0, violated = 0, unchecked = 0;
    for (const {status} of report.recoveryPlans) {
      if (status === "verified") verified++;
      else if (status === "violated") violated++;
      else unchecked++;
    }
    checks.recoveryPlans = {...evaluated(unchecked ? "unchecked-plan" : undefined), errors:violated};
    add(confirmed, "recoveryPlans", "Проверенные абстрактные модели сбоя", verified, "abstract-fault-model");
    add(violations, "recoveryPlans", "Нарушения в абстрактных моделях сбоя", violated, "recovery-violation");
    add(unknown, "recoveryPlans", "Модели сбоя с отклонёнными объявлениями", unchecked, "unchecked-plan");
  }
  const timeout = report.diagnostics.find(diagnostic => diagnostic.code === "TIMEOUT");
  if (timeout) add(limits, timeout.phase ?? "timeout", "Превышено время проверки", 1,
    timeout.timeoutSeconds === undefined ? undefined : timeout.timeoutSeconds + " с");

  let passed = 0, negative = 0, invalid = 0, uncertain = 0;
  for (const {status, hits} of report.scenarios) {
    if (!hits) continue;
    if (status === "passed") passed++;
    else if (status === "negative") negative++;
    else if (status === "invalid") invalid++;
    else if (status === "unknown") uncertain++;
  }
  checks.gherkin = gherkinRan ? evaluated() : notEvaluated(context.gherkinReason ?? fallback("gherkin"));
  checks.scenarios = passed + negative + invalid + uncertain ? evaluated(scenarioError ? "scenario-error" : undefined)
    : notEvaluated(skipReasons?.scenarios ?? context.scenarioReason ?? fallback("scenarios"));
  add(confirmed, "scenarios", "Успешные сценарии", passed);
  add(confirmed, "scenarios", "Сценарии с ожидаемым отказом", negative);
  add(violations, "scenarios", "Несовпадения с ожиданиями сценариев", invalid);
  add(unknown, "scenarios", "Сценарии с неопределённым результатом", uncertain);

  const {system, impact, complexity, minimize, sensitivity, mutations, feasibility, changes, priorities} = report;
  const sections = {dataflow, resources, system, boundaries, termination, reachability, counterexamples,
    impact, complexity, minimize, sensitivity, mutations, feasibility, changes, priorities};
  for (const [name, value] of Object.entries(sections)) {
    let reason = value && "reason" in value ? value.reason : undefined;
    if (value && "truncated" in value && value.truncated && !reason) reason = "budget";
    if (name === "resources" && resources && "diagnostics" in resources && resources.status === "partial" &&
        resources.diagnostics.some(item => item.code === "resource.limit")) reason = "limit";
    if (name === "system" && reason === "no-scenarios" && context.scenarioReason && context.scenarioReason !== "stage") {
      reason = context.scenarioReason;
    }
    if (value?.status === "evaluated") checks[name] = {status:"evaluated"};
    else if (value?.status === "partial") checks[name] = evaluated(reason ?? "unknown");
    else checks[name] = notEvaluated(reason ?? fallback(name));
    if (["limit", "budget"].includes(reason ?? "") && !["reachability", "counterexamples", "feasibility"].includes(name)) {
      add(limits, name, "Анализ достиг предела", 1, reason);
    }
  }
  for (const [key, scope] of areas) {
    const check = checks[key];
    if (!check) continue;
    checks[key] = {...check, ...(check.status === "evaluated" && evaluated("partial-analysis")), scope};
  }
  if (feasibility && "results" in feasibility) {
    const errors = feasibility.diagnostics.filter(item => item.severity === "error");
    const conflicts = errors.reduce((count, {value}) => count + (typeof value === "number" ? value : 1), 0);
    if (errors.length) checks.feasibility.errors = errors.length;
    add(confirmed, "feasibility", "Исходы с допустимым примером", feasibility.possible);
    add(confirmed, "feasibility", "Доказанно исключённые исходы", feasibility.impossible, undefined, indicesOf(feasibility.diagnostics));
    add(violations, "feasibility", "Противоречия объявленных отказов с постусловиями", conflicts, undefined, indicesOf(errors));
    add(unknown, "feasibility", "Исходы с неустановленной выполнимостью", feasibility.unknown);
    if (feasibility.reason === "limit") add(limits, "feasibility", "Анализ достиг предела", 1, feasibility.reason);
    if (feasibility.examplesTruncated) add(limits, "feasibility", "Предел вывода примеров выполнимости", 1, "output-limit");
  }
  if (changes && "totals" in changes) {
    const {preserved, unknown:unchecked, limitedOperations} = changes.totals;
    const withCode = (...codes: string[]) => indicesOf(changes.diagnostics.filter(item => codes.includes(item.code)));
    add(confirmed, "changes", "Доказанная сохранность полей по ветвям", preserved);
    add(unknown, "changes", "Поля по ветвям с неустановленной сохранностью", unchecked, undefined,
      withCode("changes.unknown", "changes.unknown-fields"));
    add(limits, "changes", "Операции, для которых анализ изменений достиг предела", limitedOperations, "analysis-limit",
      withCode("changes.limit"));
    const outputLimits = withCode("changes.diagnostics-limit");
    add(limits, "changes", "Предел вывода диагностик анализа изменений", outputLimits.length, "output-limit", outputLimits);
  }
  if (priorities?.status === "partial" && priorities.reason === "unknown-dependencies") {
    add(unknown, "priorities", "Неполная оценка зависимостей для плана исправлений", 1, priorities.reason);
  }
  if (report.partialAnalysis?.blockedScenarios?.length) {
    const {causes, blockedScenarios} = report.partialAnalysis;
    add(unknown, "scenarios", "Сценарии, заблокированные ошибками зависимостей", blockedScenarios.length,
      "blocked-dependencies", causeDiagnostics(causes, blockedScenarios.flatMap(row => row.causes)));
  }
  if (report.partialAnalysis?.blockedImpactTargets?.length) {
    const {causes, blockedImpactTargets} = report.partialAnalysis;
    add(unknown, "impact", "Цели анализа влияния, заблокированные ошибками зависимостей", blockedImpactTargets.length,
      "blocked-dependencies", causeDiagnostics(causes, blockedImpactTargets.map(row => row.cause)));
  }
  const thresholdErrors = report.diagnostics.filter(item => item.severity === "error" &&
    /^(?:(?:COVERAGE|SENSITIVITY|MUTATIONS|BOUNDARIES)_(?:LOW|EMPTY|MISSING)|THRESHOLD_INVALID)$/.test(item.code));
  add(violations, "quality", "Нарушения порогов качества", thresholdErrors.length, undefined, indicesOf(thresholdErrors));
  if (resources && "contracts" in resources) {
    add(violations, "resources", "Утечки ресурсов на путях контракта", resources.contracts.leaks);
    add(violations, "resources", "Утечки ресурсов в сценариях", resources.leaks);
    add(unknown, "resources", "Неопределённые случаи с ресурсами", resources.unknown);
  }
  if (termination && "withoutExit" in termination) {
    add(violations, "termination", "Состояния без пути к выходу по объявленным переходам", termination.withoutExit);
    add(unknown, "termination", "Циклы без подтверждения завершимости при наличии выхода по объявленным переходам", termination.openCycles);
  }
  if (reachability && "confirmed" in reachability) {
    add(confirmed, "reachability", "Состояния с подтверждённым путём", reachability.confirmed);
    add(unknown, "reachability", "Состояния, для которых путь не подтверждён", reachability.unknown);
  }
  if (counterexamples && "results" in counterexamples) {
    add(violations, "counterexamples", "Воспроизводимые контрпримеры", counterexamples.total);
  }
  for (const key of ["reachability", "counterexamples"] as const) {
    const search = report[key];
    if (search && "limits" in search) for (const reason of search.limits) {
      add(limits, key, "Ограничение поиска", 1, reason);
    }
  }
  return result;
}

/** Собирает сводку из результатов фаз без повторной проверки и новых выводов о модели. */
export function summarizeValidation(report: ValidationReport, context: SummaryContext = {}): ValidationSummary {
  const {formalization, completeness, coverage, partialAnalysis, skipReasons} = report;
  const {blocker, scenarioReason, scenarioError} = context;
  const selected = selectedSections(report.stage, context.requireFormalization ?? formalization?.required);
  function fallback(key: string): string {
    const skip = skipReasons?.[key as SkipName];
    if (skip) return skip;
    if (!selected.has(key)) return "stage";
    if (context.specOnly && ["gherkin", "scenarios", "coverage", "sensitivity", "mutations", "minimize"].includes(key)) {
      return "spec-only";
    }
    if (context.completed?.has(key)) return "report-unavailable";
    if (blocker) return blocker;
    return scenarioReason && ["gherkin", "scenarios", "coverage", "sensitivity", "mutations", "minimize"].includes(key)
      ? scenarioReason : "stage";
  }
  const checkReasons = staticReasons(context.staticDiagnostics ?? []);
  const areas = new Map<string, AnalysisArea>();
  for (const key of partialAnalysis?.sections ?? []) areas.set(key, "connected");
  for (const key of partialAnalysis?.localSections ?? []) areas.set(key, "local");
  const completenessScope = areas.get("completeness");
  const verification = summarizeVerification(report, context, fallback, checkReasons, areas);
  const scope = summarizeScope(report);
  const summary: ValidationSummary = {
    ...(scope && {scope}),
    ...(partialAnalysis && {partialAnalysis:summarizeAnalysisScope(partialAnalysis)}),
    rulePresence: formalization?.status === "evaluated" ? {status:"evaluated", operations:ruleCounts(formalization.operations),
      models:ruleCounts(formalization.models), properties:ruleCounts(formalization.properties)}
      : notEvaluated(formalization?.reason ?? fallback("formalization")),
    descriptionCompleteness: completeness && "structural" in completeness && completeness.status !== "not-evaluated"
      ? {status:completenessScope ? "partial" : completeness.status,
        reason:completeness.reason ?? (completenessScope && "partial-analysis"), structural:descriptionCounts(completeness.structural),
        data:descriptionCounts(completeness.data), transfers:descriptionCounts(completeness.data.categories.transfers),
        behavior:descriptionCounts(completeness.behavior), gapCount:completeness.gapCount,
        examplesTruncated:completeness.examplesTruncated, ...(completenessScope && {scope:completenessScope})}
      : notEvaluated(completeness?.reason ?? fallback("completeness")),
    verification,
    scenarioCoverage: !partialAnalysis && coverage.status === "evaluated" && verification.checks.scenarios.status !== "not-evaluated"
      ? {...evaluated(scenarioError ? "scenario-error" : undefined), metrics:byMetric(key => {
        const {total, covered, percent} = coverage[key];
        return {total, covered, percent};
      })}
      : notEvaluated(skipReasons?.coverage ?? ("reason" in coverage ? coverage.reason : undefined) ??
        (partialAnalysis?.coverage ? "check-error" : fallback("coverage"))),
  };
  const observations: OmissionObservation[] = [];
  function observe(section: string, status: VerificationCheck, diagnostics?: readonly Diagnostic[], scope = status.scope) {
    if (status.reason && status.reason !== "partial-analysis") {
      observations.push({section, reason:status.reason, partial:status.status === "partial", diagnostics, scope});
    }
  }
  if (partialAnalysis) {
    for (const [scope, plan, sections] of [["connected", partialAnalysis, partialAnalysis.sections],
      ["local", partialAnalysis.local, partialAnalysis.localSections]] as const) {
      if (!plan || !sections?.length) continue;
      const diagnosticIndices = causeDiagnostics(plan.causes, plan.causes.keys());
      for (const section of sections) observations.push({section, scope, reason:"partial-analysis", partial:true, diagnosticIndices});
    }
    for (const finding of verification.unknown) if (finding.reason === "blocked-dependencies") {
      observations.push({section:finding.check, scope:"connected", reason:finding.reason, partial:areas.has(finding.check),
        diagnosticIndices:finding.diagnosticIndices});
    }
  }
  for (const [key, check] of Object.entries(verification.checks)) {
    if (key === "recoveryPlans") {
      const rejected = new Set(report.recoveryPlans?.filter(plan => plan.status === "unchecked").map(plan => plan.rule));
      const causes = context.staticDiagnostics?.filter(item => item.severity === "error" && item.rule && rejected.has(item.rule));
      observe(key, check, causes);
      continue;
    }
    if (key === "check" && check.status !== "not-evaluated") {
      for (const [reason, diagnostics] of Object.entries(checkReasons)) {
        if (diagnostics.length) observe(key, evaluated(reason), diagnostics);
      }
      continue;
    }
    const details = report[key as keyof ValidationReport];
    const diagnostics = details && typeof details === "object" && "diagnostics" in details ? details.diagnostics : undefined;
    observe(key, check, diagnostics?.filter(item => {
      if (key === "resources") return check.reason === "limit" ? item.code === "resource.limit" : item.code === "resource.unknown";
      if (key === "system") return item.code === "system.trace";
      if (key === "impact") return item.code === "impact.unknown";
      if (key === "changes" && check.reason === "unsupported-snapshot") return item.code === "changes.snapshot";
      return item.conditionLimit || /(?:limit|graph)$/i.test(item.code);
    }));
  }
  observe("formalization", summary.rulePresence);
  observe("coverage", summary.scenarioCoverage);
  if (summary.descriptionCompleteness.reason !== "check-error" || summary.descriptionCompleteness.status === "not-evaluated") {
    observe("completeness", summary.descriptionCompleteness);
  }
  if ("transfers" in summary.descriptionCompleteness) {
    for (const key of ["structural", "data", "transfers", "behavior"] as const) {
      observe(key === "transfers" ? "completeness.data.categories.transfers" : "completeness." + key,
        summary.descriptionCompleteness[key], undefined, completenessScope);
    }
  }
  if (report.dataflow && "transfers" in report.dataflow && report.dataflow.transfers.status !== "evaluated") {
    const {status, reason} = report.dataflow.transfers;
    const traceReason = reason === "no-observations" && scenarioReason !== "stage" ? scenarioReason : undefined;
    const diagnostics = status === "partial" ? report.dataflow.diagnostics.filter(item => item.code === "DATAFLOW_GRAPH") : undefined;
    observe("dataflow.transfers", status === "partial" ? evaluated(reason) : notEvaluated(traceReason ?? reason ?? "no-observations"),
      diagnostics, areas.get("dataflow"));
  }
  if (report.system && "resourceEvents" in report.system && skipReasons?.resources) {
    observe("system.resourceEvents", notEvaluated(skipReasons.resources));
  }
  // Когда список входов известен, отсутствие сценариев не исчезает после
  // снятия запрета компиляции или проверки. Учитываем обе причины.
  const readEmptyScenarios = context.gherkinRan && !report.scenarios.length &&
    (context.scenarioDiagnostics ?? []).every(item => item.code === "EMPTY_FEATURE" || item.code === "EMPTY_EXAMPLES");
  const knownEmptyScenarios = !report.features.length || readEmptyScenarios;
  if ((blocker === "check-error" || blocker === "compile-error") && knownEmptyScenarios &&
      !context.specOnly && !skipReasons?.scenarios) {
    const usesScenarios = new Set(["scenarios", "coverage", "sensitivity", "mutations", "minimize", "system",
      "dataflow.transfers", "completeness.data.categories.transfers"]);
    const blocked = observations.filter(({section, reason}) => reason === blocker && usesScenarios.has(section));
    for (const {section} of blocked) observe(section, notEvaluated("no-scenarios"));
  }
  if (blocker === "timeout") {
    const phase = report.diagnostics.find(item => item.code === "TIMEOUT")?.phase;
    if (phase && !selected.has(phase) && phase !== "exploration") observe(phase, notEvaluated("timeout"));
  }
  summary.omissions = collectOmissions(report, observations, context);
  return summary;
}

function percentText(percent: number | null): string {
  if (percent === null) return "нет требований";
  const fraction = percent % 1;
  if (fraction === 0.125 || fraction === 0.625) percent = Math.floor(percent * 100) / 100;
  return percent.toFixed(2) + "%";
}

const statusText = ({status, reason}: Evaluated | NotEvaluated) => reason && !reason.startsWith("skip:")
  ? status + ", " + reason : status;

export type VerdictDiagnostic = Pick<Diagnostic, "transitionOverlap">;

function branchText({target, source}: TransitionBranch) {
  return target + (source ? ` (${source.file}:${source.line}:${source.column})` : "");
}

function* scopeLines(scope: ValidationScope) {
  const labels = {operation:"операция", state:"состояние", outcome:"исход", rule:"правило"};
  const target = focusSelectors.flatMap(key => {
    const value = scope.target[key];
    return value === undefined ? [] : [labels[key] + " " + value];
  });
  if (scope.status === "requested") {
    yield "Запрошена частичная проверка — " + target.join(", ") + ". Результат недоступен";
    return;
  }
  if (scope.target.protocol && scope.target.state === undefined) target.push("протокол " + scope.target.protocol);
  yield "Частичная проверка — " + target.join(", ");
  const {selectedRules, selectedRuleExamples, dependencies: {rules, operations, protocols}, dependencyErrors, outcome} = scope;
  yield `  Выбрано правил ${selectedRules}, зависимостей ${rules + operations + protocols} ` +
    `(правил ${rules}, операций ${operations}, протоколов ${protocols}), правил контекста с ошибками ${dependencyErrors}`;
  if (selectedRuleExamples.length) {
    const remaining = selectedRules - selectedRuleExamples.length;
    yield "  Выбранные правила — " + selectedRuleExamples.join(", ") +
      (remaining ? ", ещё правил " + remaining + ", полный список — --format json" : "");
  }
  if (outcome) {
    const rules = outcome.rules.slice(0, 5);
    const remaining = outcome.rules.length - rules.length;
    yield `  Анализ исхода — ${outcome.status}, причина ${outcome.reason}` +
      (outcome.transition ? ", переход " + outcome.transition : "") + (rules.length ? ", правила " + rules.join(", ") : "") +
      (remaining ? ", ещё правил " + remaining + ", полный список — --format json" : "");
  }
}

/** Показываем счётчики статического прохода. Подробные цели остаются в JSON. */
export function* computationLines({limits, usage}: Pick<ValidationReport, "limits" | "usage">) {
  if (!limits && !usage) return;
  yield usage ? "Расход вычислений статической проверки" : "Лимиты вычислений — данные о расходе недоступны";
  for (const name of ["condition-nodes", "condition-work", "condition-depth", "outcome-work"] as const) {
    const measured = usage?.[name], threshold = limits?.[name];
    const values: string[] = [];
    if (threshold !== undefined) values.push("порог " + threshold);
    if (measured) values.push(`максимум ${measured.max}`, `суммарно ${measured.total}`,
      (name === "outcome-work" ? "проверок исходов с отсечкой " : "обходов условий с отсечкой ") + measured.hits);
    yield `  ${name} — ${values.join(", ")}`;
  }
}

/** Краткое заключение перед показателями и подробностями проверок. */
export function* validationVerdictLines({scope, partialAnalysis, verification}: ValidationSummary,
    diagnostics: readonly VerdictDiagnostic[] = []) {
  const exampleLimit = 5;
  if (scope) yield* scopeLines(scope);
  yield "Заключение о рисках" + (scope?.status === "partial" ? " в выбранной области"
    : partialAnalysis ? " при частичном анализе" : "");
  for (const [label, findings] of [["Подтверждённые свойства", verification.confirmed],
    ["Подтверждённые дефекты", verification.violations], ["Открытые вопросы", verification.unknown],
    ["Пределы анализа", verification.limits]] as const) {
    const texts = findings.map(({label, check, count, reason}) => {
      const area = verification.checks[check]?.scope;
      return label + ` (${count}` + (label === "Анализ достиг предела" || label === "Ограничение поиска" ? `, ${check}, ${reason}` : "") +
        (area && reason !== "blocked-dependencies" ? ", " + analysisAreaLabels[area] : "") + ")";
    });
    yield `  ${label} — ${texts.join(", ") || "в этой проверке не выявлены"}`;
    const pairs = findings.flatMap(({diagnosticIndices = [], reason}) => {
      if (reason !== "common-input" && reason !== "enumeration-unavailable") return [];
      return diagnosticIndices.flatMap(index => diagnostics[index]?.transitionOverlap ?? []);
    });
    const byTarget = Map.groupBy(pairs, pair => pair.branches[0].target !== pair.branches[1].target);
    const examples = [...(byTarget.get(true) ?? []), ...(byTarget.get(false) ?? [])].slice(0, exampleLimit);
    for (const {operation, from, outcome, branches, status} of examples) {
      yield `    ${operation}, из ${from} при ${outcome} → ${branches.map(branchText).join(" или ")} — ` +
        (status === "confirmed" ? "найден общий допустимый вход" : "перебор недоступен");
    }
    if (pairs.length > exampleLimit) yield `    Ещё пар ${pairs.length - exampleLimit}, подробности — --format json`;
  }
}

/** Один и тот же текст четырёх показателей для обоих CLI. */
export function* validationSummaryLines({rulePresence, descriptionCompleteness, verification, scenarioCoverage, omissions,
    partialAnalysis}: ValidationSummary,
    diagnostics: readonly OmissionDiagnostic[] = []) {
  if (partialAnalysis) yield* analysisScopeLines(partialAnalysis, diagnostics);
  yield "Наличие правил — " + statusText(rulePresence);
  if (rulePresence.status === "evaluated") for (const [key, name] of [
    ["operations", "операции"], ["models", "модели"], ["properties", "свойства"],
  ] as const) {
    const {total, covered, percent, missing, exempt, unchecked} = rulePresence[key];
    yield `  Формализация, ${name} — ${covered}/${total} (${percentText(percent)}), пропущено ${missing}, исключено ${exempt}` +
      (unchecked ? `, не проверено ${unchecked}` : "");
  }

  const description = "Полнота описания — completeness — " + statusText(descriptionCompleteness);
  if (descriptionCompleteness.status === "not-evaluated") yield description;
  else {
    const names = ["structural", "data", "transfers", "behavior"] as const;
    const values = names.map(key => {
      const value = descriptionCompleteness[key];
      if (value.status === "not-evaluated") return key + "=" + (value.reason.startsWith("skip:") ? "not-evaluated" : value.reason);
      const rate = value.percent === null ? statusText(value) : percentText(value.percent);
      return `${key}=${value.checked}/${value.total} (${rate})` + (value.unchecked ? `, не проверено ${value.unchecked}` : "");
    });
    const labels = descriptionCompleteness.scope ? [analysisAreaLabels[descriptionCompleteness.scope]] : [];
    yield [description, ...labels, ...values, "gapCount=" + descriptionCompleteness.gapCount].join(", ") +
      (descriptionCompleteness.examplesTruncated ? ", примеры сокращены" : "");
  }

  const {checks} = verification;
  yield "Фактические проверки";
  const grouped = Map.groupBy(Object.entries(checks), ([, check]) => check.status === "not-evaluated" && !check.scope ? check.reason : undefined);
  for (const [name, check] of grouped.get(undefined) ?? []) {
    yield `  ${name} — ${statusText(check)}` + (check.scope ? `, ${analysisAreaLabels[check.scope]}` : "") +
      (check.errors ? `, ошибок ${check.errors}` : "");
  }
  for (const [reason, entries] of grouped) if (reason !== undefined && !reason.startsWith("skip:")) {
    yield "  " + entries.map(([name]) => name).join(", ") + " — not-evaluated, " + reason;
  }
  yield "Покрытие сценариями — " + statusText(scenarioCoverage) + (partialAnalysis ? ", весь проект" : "");
  if (scenarioCoverage.status !== "not-evaluated") for (const key of coverageMetrics) {
    const {total, covered, percent} = scenarioCoverage.metrics[key];
    yield `  ${key} — ${covered}/${total} (${percentText(percent)})`;
  }
  if (omissions) yield* omissionDetails(omissions, diagnostics);
}
