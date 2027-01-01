import { Console } from "node:console";
import type { Writable } from "node:stream";
import { writeJsonReport } from "./json-report.mjs";
import { boundaryPointsByEvidence } from "./boundary-records.mjs";
import { metrics as coverageMetrics } from "./coverage.mjs";
import { analysisPhaseLines, summarizeAnalysisPhases } from "./analysis-phase-summary.mjs";
import { analysisAreaLabels } from "./analysis-scope-summary.mjs";
import { analysisDetailLines } from "./analysis-detail-lines.mjs";
import { diagnosticLines } from "./diagnostic-groups.mjs";
import { progressText } from "./validation-progress.mjs";
import type { GraphMetrics } from "./analysis.mjs";
import type { Numeric } from "./exact.mjs";
import type { FormalizationSection } from "./formalization.mjs";
import { formalizationMatrixLines } from "./formalization-matrix.mjs";
import type { CompletenessMetric, CompletenessReport } from "./completeness.mjs";
import type { DataFlowReport } from "./dataflow.mjs";
import type { MutationReport, MutationResult, MutationSummary } from "./mutation-model.mjs";
import { blockedScenarioPathLines } from "./partial-paths.mjs";
import { scenarioReplayLines } from "./scenario-replay-report.mjs";
import { skipLines, type SkipName } from "./skip-plan.mjs";
import type { ReportFormat, ValidationReport } from "./validation-report.mjs";
import { computationLines, validationSummaryLines, validationVerdictLines } from "./validation-summary.mjs";
import { diagnosticReferences, type OmissionDiagnostic } from "./validation-omissions.mjs";

const graphNames = ["structural", "data", "behavior", "scenarios"] as const;
type Formalization = NonNullable<ValidationReport["formalization"]>;

function mutationReport(console: Console, report: MutationReport, details: boolean) {
  const rate = (value: MutationSummary) => value.percent === null ? "без оценки" : value.percent.toFixed(2) + "%";
  const summary = (value: MutationSummary) => value.detected + "/" + value.total + " (" + rate(value) + ")" +
    ", пропущено " + value.survived + ", без проверки " + value.untested + ", исключено " + value.skipped;
  console.log("Мутации (" + report.status + ") — обнаружено " + summary(report));
  const budget = report.budget === Number.MAX_SAFE_INTEGER ? ", без стандартной отсечки" : "/" + report.budget;
  console.log("  Повторов " + report.replays + budget + (report.truncated ? ", достигнут лимит" : ""));
  for (const [kind, value] of Object.entries(report.byKind)) {
    if (details || value.total || value.skipped) console.log("  " + kind + " — " + summary(value));
  }
  if (details) {
    for (const item of report.results) {
      if (item.status === "detected") continue;
      console.log("  " + [item.status, item.kind, item.rule, item.reason].filter(Boolean).join(" "));
    }
  }
}

function formalizationReport(console: Console, report: Formalization, counts: boolean, diagnostics: readonly OmissionDiagnostic[]) {
  if (report.status !== "evaluated") {
    if (counts) console.log("Формализация — " + report.reason);
    return;
  }
  const reasons = diagnosticReferences(diagnostics);
  for (const [key, name] of [["operations", "операции"], ["models", "модели"], ["properties", "свойства"]] as const) {
    const { covered, total, percent, missing, exempt, unchecked = [] } = report[key];
    const rate = percent === null ? "нет требований" : percent.toFixed(2) + "%";
    if (counts) console.log("Формализация, " + name + " — " + covered + "/" + total + " (" + rate +
      "), пропущено " + missing.length + ", исключено " + exempt.length +
      (unchecked.length ? ", не проверено " + unchecked.length : ""));
    for (const { id, reason } of exempt.slice(0, 5)) console.log("  Исключение " + id + " — " + reason);
    for (const { id, source, reason, dependsOn } of missing.slice(0, 5)) {
      const location = source ? [source.file, source.line, source.column].join(":") : "";
      const label = dependsOn?.length ? "Правила отклонены у " : reason === "no-checkable-rule" ? "Нет применимого правила у " : "Нет правила у ";
      console.log("  " + label + id + " " + location + reasons(dependsOn));
    }
    for (const { id, rule, dependsOn } of unchecked.slice(0, 5)) {
      console.log("  Не проверено " + id + " — предел анализа правила " + rule + reasons(dependsOn));
    }
    if (missing.length > 5 || exempt.length > 5 || unchecked.length > 5) console.log("  Все записи — --format json");
  }
}

function textReport(console: Console, report: ValidationReport) {
  const {ok, diagnostics, metrics, stage, coverage, scenarios, sensitivity} = report;
  console.log((ok ? "OK " : "FAIL ") + stage);
  if (report.summary && stage !== "clear-cache") {
    for (const line of validationVerdictLines(report.summary, diagnostics)) console.log(line);
  }
  for (const line of skipLines(report, report.summary?.omissions)) console.log(line);
  if (report.cache) {
    const {status, file} = report.cache;
    console.log("Кеш (" + status + ") — " + file);
    if (status === "cleared") return;
  }
  if (metrics.operations !== undefined) {
    console.log("Операций " + metrics.operations + ", типов " + metrics.types + ", правил " + metrics.rules);
  }
  for (const line of computationLines(report)) console.log(line);
  if (report.summary) for (const line of validationSummaryLines(report.summary, diagnostics)) console.log(line);
  for (const line of blockedScenarioPathLines(report.partialAnalysis?.blockedScenarioPaths)) console.log(line);
  for (const line of scenarioReplayLines(report.partialAnalysis?.scenarioReplays)) console.log(line);
  for (const line of analysisPhaseLines(report)) console.log(line);
  if (report.formalization && !report.skipReasons?.formalization) {
    formalizationReport(console, report.formalization, !report.summary, diagnostics);
    if (stage === "formalization" && report.formalization.status === "evaluated") {
      for (const line of formalizationMatrixLines(report.formalization.matrix)) console.log(line);
    }
  }
  const graphLine = (label: string, m: GraphMetrics) => console.log(label + " — узлов " + m.nodes + ", рёбер " + m.edges +
    ", ветвлений " + m.branches + ", циклических компонент " + m.cyclic + ", ранг " + m.rank);
  for (const kind of graphNames) {
    if (metrics[kind]) graphLine(kind, metrics[kind]);
  }
  for (const [name, m] of Object.entries(metrics.protocols ?? {})) graphLine("Протокол " + name, m);
  if (scenarios.length) console.log("Сценариев " + scenarios.length);
  for (const line of diagnosticLines(diagnostics, report.conditionGroups)) console.error(line);
  if (report.progress?.group) console.error(progressText(report.progress));
  if (coverage.status === "evaluated") {
    for (const metric of coverageMetrics) {
      const value = coverage[metric];
      if (!report.summary) {
        const percent = value.percent === null ? "нет требований" : value.percent.toFixed(2) + "%";
        console.log(metric + " — " + value.covered + "/" + value.total + " (" + percent + ")");
      }
      if (value.missing.length && report.summary?.scenarioCoverage.status !== "not-evaluated") {
        console.log((report.summary ? "  Пропущено (" + metric + ") — " : "  Пропущено — ") + value.missing.join(", "));
      }
    }
  } else if (!report.summary && !report.skipReasons?.coverage) console.log("Покрытие не оценивалось");
  if (sensitivity.status !== "not-evaluated") {
    console.log("Подмены состояний (" + sensitivity.status + ") — обнаружено " + sensitivity.detected + " из " + sensitivity.total +
      ", пропущено " + sensitivity.survived + ", без проверки " + sensitivity.untested);
  }
  if ("results" in report.mutations) mutationReport(console, report.mutations, stage === "mutations");
  designSummary(console, report);
  for (const line of analysisDetailLines(report, "impact")) console.log(line);
  if (report.strong || ["boundaries","reachability","counterexamples"].includes(stage)) {
    const {boundaries, reachability, counterexamples} = report;
    const search = reachability && "sampleLimits" in reachability ? reachability : counterexamples;
    if (boundaries && "unsupported" in boundaries) printLimits(console, "Ограничения анализа границ", boundaries.unsupported);
    if (search && "sampleLimits" in search) printLimits(console, "Ограничения подбора значений", search.sampleLimits);
  }
  const {lines, total} = detailLines(report, 20);
  for (const line of lines) console.log("  "+line);
  if (total > lines.length) {
    const more = total - lines.length;
    if (stage === "completeness" || stage === "dataflow") console.log("  Ещё пропусков " + more + ". Подробности — --format json");
    else console.log("  Ещё строк "+more+", полный отчёт — --format json");
  }
  if (report.strong || (report.gherkin && "reason" in report.gherkin && report.gherkin.reason === "spec-only")) {
    for (const key of ["gherkin","coverage","mutations","sensitivity"] as const) {
      const section = report[key];
      if (report.summary && (key === "coverage" || report.summary.verification.checks[key])) continue;
      if (!report.skipReasons?.[key] && section && "reason" in section && section.reason) console.log(key+" — "+section.reason);
    }
  }
  if (report.graphs) console.log("Графы\n" + JSON.stringify(report.graphs));
}

interface Limit {
  operation: string;
  path?: string;
  paths?: readonly string[];
  rule?: string;
  limit?: string;
  reason?: string;
  size?: number;
  value?: Numeric | null;
}

function printLimits(console: Console, title: string, items: readonly Limit[]) {
  if (!items?.length) return;
  const max = 5;
  console.log("  "+title+" ("+items.length+")");
  for (const {operation,path,paths,rule,limit,reason,size,value} of items.slice(0,max)) {
    const details = [limit, reason];
    if (size !== undefined) details.push("размер "+size);
    if (value !== undefined) details.push("значение "+displayNumber(value));
    const focus = path ?? (paths?.length ? paths.slice(0,3).join(", ") : rule);
    console.log("    "+[operation,focus].filter(Boolean).join(" ")+" — "+details.filter(Boolean).join(", "));
  }
  if (items.length > max) console.log("    Ещё "+(items.length-max)+", полный отчёт — --format json");
}

function displayNumber(value: Numeric | null) {
  return typeof value === "object" ? value?.$integer ?? value?.$rational?.join("/") ?? value : value;
}

function flowCounts({inputs, results}: DataFlowReport) {
  // При исчерпании поиска незамкнутый конец ещё может иметь связь.
  const unchecked = (inputs.percent === null ? inputs.missing : 0) + (results.percent === null ? results.missing : 0);
  return {missing:inputs.missing + results.missing - unchecked, unchecked};
}

function completenessSummary({structural, data, behavior, gapCount, examplesTruncated}: CompletenessReport) {
  function ratio(name: string, metric: CompletenessMetric) {
    const rate = metric.percent === null ? metric.reason ?? metric.status : metric.percent.toFixed(2) + "%";
    return name + " " + metric.checked + "/" + metric.total + " (" + rate + ")" +
      (metric.unchecked ? ", не проверено " + metric.unchecked : "");
  }
  return [ratio("structural", structural), ratio("data", data), ratio("transfers", data.categories.transfers),
    ratio("behavior", behavior), "пропусков " + gapCount].join(", ") + (examplesTruncated ? ", примеры сокращены" : "");
}

function detailLines(report: ValidationReport, limit: number) {
  const {stage, boundaries, termination, reachability, counterexamples, complexity, minimize} = report;
  const show = (key: string) => report.strong || key === stage;
  const lines: string[] = [];
  if (show("counterexamples") && counterexamples && "results" in counterexamples) for (const c of counterexamples.results) {
    const path = c.steps.map(s => s.operation+"("+JSON.stringify(s.arguments)+")");
    lines.push(c.code+" — "+[c.initial,...path].join(" → "));
  }
  if (show("termination") && termination && "protocols" in termination) for (const p of Object.values(termination.protocols)) {
    if (p.withoutExit.length) lines.push("Нет выхода — "+p.withoutExit.join(", "));
  }
  if (show("reachability") && reachability && "protocols" in reachability) for (const p of Object.values(reachability.protocols)) {
    if (p.unknown.length) lines.push("Путь не подтверждён (unknown) — "+p.unknown.join(", "));
    if (p.unreachable.length) lines.push("Недостижимо — "+p.unreachable.join(", "));
  }
  if (show("complexity") && complexity?.status === "evaluated") {
    if (complexity.articulations.length) lines.push("Точки сочленения — "+complexity.articulations.join(", "));
    for (const group of complexity.cycles) lines.push("Циклическая компонента — "+group.join(", "));
  }
  if (show("minimize") && minimize && "verified" in minimize && minimize.verified) {
    lines.push("Сохранить — "+minimize.kept.join(", "));
    if (minimize.removed.length) lines.push("Кандидаты на исключение — "+minimize.removed.join(", "));
  }
  const points = show("boundaries") && boundaries && "points" in boundaries ? boundaries : undefined;
  const missing = points?.missing.length ?? 0;
  const flow = stage === "dataflow" && report.dataflow && "findings" in report.dataflow ? report.dataflow : undefined;
  let total = lines.length + missing;
  if (stage === "completeness" && report.completeness && "gaps" in report.completeness) {
    const {gaps, gapCount} = report.completeness;
    total += gapCount;
    for (const {graph, check, source, owner, message} of gaps.slice(0, limit)) {
      const place = [source?.file, source?.line, source?.column].filter(Boolean).join(":");
      lines.push([graph, check, place, owner].filter(Boolean).join(" ") + " — " + message);
    }
  }
  if (flow) {
    total += flowCounts(flow).missing;
    for (const item of flow.findings) {
      if (lines.length >= limit) break;
      // Необъявленные передачи уже перечислены в diagnostics.
      if (item.code === "DATAFLOW_UNDECLARED") continue;
      const group = item.code === "DATAFLOW_INPUT_MISSING" ? flow.inputs : flow.results;
      if (group.percent === null) continue;
      const place = [item.source?.file, item.source?.line, item.source?.column].filter(Boolean).join(":");
      lines.push([item.code, place, item.owner, item.site].filter(Boolean).join(" ") + " — " + item.message);
    }
  }
  if (points && missing && lines.length < limit) for (const p of boundaryPointsByEvidence(points.points, false)) {
    if (lines.length >= limit) break;
    const label = p.measure === "value" ? p.path : p.measure+"("+p.path+")";
    const place = [p.source?.file, p.source?.line, p.source?.column].filter(Boolean).join(":");
    const detail = [p.position, p.operator+" "+displayNumber(p.threshold), place].filter(Boolean).join(", ");
    lines.push("Без наблюдения — "+p.operation+" "+label+" = "+displayNumber(p.value)+" ("+detail+")");
  }
  return {lines:lines.slice(0,limit), total};
}

function designSummary(console: Console, report: ValidationReport) {
  const {dataflow, resources, system, completeness} = report;
  const {impact, complexity, termination, reachability, counterexamples, boundaries, minimize} = report;
  function line(name: SkipName, data: {status: string; reason?: string}, info?: string) {
    if (report.skipReasons?.[name]) return;
    if (!info && report.summary?.verification.checks[name] && data.status === "not-evaluated") return;
    const scope = report.summary?.verification.checks[name]?.scope;
    const status = [data.status, data.reason, scope && analysisAreaLabels[scope]].filter(Boolean).join(", ");
    console.log(name + " (" + status + ")" + (info ? " — " + info : ""));
  }
  if (dataflow && "inputs" in dataflow) {
    const linked = (group: {linked: number; total: number}) => group.linked + "/" + group.total;
    const {missing, unchecked} = flowCounts(dataflow);
    line("dataflow", dataflow,
      "связаны входы " + linked(dataflow.inputs) + ", результаты " + linked(dataflow.results) +
      ", передачи " + linked(dataflow.transfers) + (dataflow.transfers.reason ? " (" + dataflow.transfers.reason + ")" : "") +
      ", пропусков в контракте " + missing + ", передач без правила " + dataflow.transfers.missing +
      (unchecked ? ", не проверено " + unchecked : "") + (dataflow.missingIndex ? ", примеры сокращены" : ""));
  } else if (dataflow) line("dataflow", dataflow);
  if (resources) line("resources", resources, "contracts" in resources ?
    "путей в контрактах " + resources.contracts.paths + ", утечек " + resources.contracts.leaks +
    ". В сценариях получено " + resources.acquired +
    ", освобождено " + resources.released + ", утечек " + resources.leaks + ", неопределённых случаев " + resources.unknown : undefined);
  if (system) line("system", system, "scenarios" in system ?
    "протоколов " + system.initial.length + ", сценариев " + system.scenarios.length +
    ", изменений " + system.changes + ", события ресурсов — " + system.resourceEvents : undefined);
  if (completeness && !report.summary) line("completeness", completeness,
    "structural" in completeness ? completenessSummary(completeness) : undefined);
  // Даже при отсутствии целей impact указывает формат вывода и число операций.
  if (impact) line("impact", impact, "mode" in impact ?
    "обработано целей " + impact.processed + "/" + impact.total + ", формат " + impact.mode +
      ", операций " + impact.operations.length + ", сценариев " + impact.scenarios.length : undefined);
  if (complexity) {
    line("complexity", complexity, complexity.status === "not-evaluated" ? undefined :
      "вызовов " + complexity.calls + ", циклов " + complexity.cyclic + ", точек сочленения " + complexity.articulations.length);
    if (!report.skipReasons?.complexity && complexity.inputWidth && complexity.inputUsage) {
      for (const detail of analysisDetailLines(report, "complexity")) console.log(detail);
    }
  }
  if (termination) line("termination", termination, termination.status === "not-evaluated" ? undefined :
    "без выхода " + termination.withoutExit + ", замкнутых циклов " + termination.closedCycles);
  if (reachability) line("reachability", reachability, reachability.status === "not-evaluated" ? undefined :
    "подтверждено " + reachability.confirmed + "/" + reachability.total + ", неизвестно " + reachability.unknown);
  if (counterexamples) line("counterexamples", counterexamples, counterexamples.status === "not-evaluated" ? undefined :
    "примеров " + counterexamples.total);
  if (boundaries) {
    line("boundaries", boundaries, boundaries.status === "not-evaluated" ? undefined :
      "граничных точек " + boundaries.covered + "/" + boundaries.total);
    if (!report.skipReasons?.boundaries && "growth" in boundaries) {
      for (const detail of analysisDetailLines(report, "boundaries")) console.log(detail);
    }
  }
  if (minimize) line("minimize", minimize, minimize.status === "not-evaluated" ? undefined :
    "оставить " + minimize.kept.length + "/" + minimize.total + ", проверено " + (minimize.verified ? "да" : "нет"));
}

type Scalar = string | number | boolean | null | undefined;
type Counts = Record<string, Scalar>;

function counts(data: object): Counts {
  const entries: [string, unknown][] = Object.entries(data);
  return Object.fromEntries(entries.filter((entry): entry is [string, Scalar] => {
    const value = entry[1];
    return value == null || typeof value === "number" || typeof value === "boolean" || typeof value === "string";
  }));
}

function mutationSummary(mutations: ValidationReport["mutations"], details: boolean) {
  const brief = counts(mutations);
  if (!("results" in mutations)) return brief;
  const results: Pick<MutationResult, "status" | "kind" | "rule" | "reason">[] = [];
  if (details) for (const {status, kind, rule, reason} of mutations.results) {
    if (status !== "detected") results.push({status, kind, rule, reason});
  }
  return {...brief, byKind: mutations.byKind, results};
}

function formalizationSummary(report: Formalization) {
  const brief = counts(report);
  if (report.status !== "evaluated") return brief;
  function group(section: FormalizationSection) {
    const {missing, exempt, unchecked} = section;
    return {...counts(section), missing: missing.slice(0,5), exempt: exempt.slice(0,5),
      missingCount: missing.length, exemptCount: exempt.length,
      ...(unchecked && {unchecked: unchecked.slice(0,5), uncheckedCount: unchecked.length})};
  }
  return {...brief, operations:group(report.operations), models:group(report.models), properties:group(report.properties)};
}

// Внутренний обмен с общим CLI. Сводка содержит только данные для summary(),
// включая все диагностики. Полный JSON при запросе идёт отдельным потоком.
function bridgeSummary(report: ValidationReport) {
  const {dataflow, resources, system, completeness, complexity} = report;
  const {ok, stage, strong, diagnostics, metrics, coverage, mutations, formalization, impact, minimize} = report;
  const computation = [...computationLines(report)];
  const scenarioPaths = [...blockedScenarioPathLines(report.partialAnalysis?.blockedScenarioPaths)];
  const scenarioReplays = [...scenarioReplayLines(report.partialAnalysis?.scenarioReplays)];
  const graphCounts: Record<string, Scalar | Counts> = counts(metrics);
  for (const key of graphNames) {
    if (metrics[key]) graphCounts[key] = counts(metrics[key]);
  }
  const coverageCounts: Record<string, Scalar | Counts> = counts(coverage);
  if (coverage.status === "evaluated") {
    for (const key of coverageMetrics) coverageCounts[key] = counts(coverage[key]);
  }
  return {
    ok, stage, strong, metrics:graphCounts, coverage:coverageCounts, summary:report.summary, progress:report.progress,
    partialAnalysis:report.summary?.partialAnalysis,
    ...summarizeAnalysisPhases(report),
    ...(computation.length && {computation}),
    ...(scenarioPaths.length && {scenarioPaths}),
    ...(scenarioReplays.length && {scenarioReplays}),
    skipped:report.skipped, skipReasons:report.skipReasons,
    conditionGroups: report.conditionGroups,
    diagnostics: diagnostics.map(({severity, code, message, source, owner, id, dependsOn, conditionLimit, conditionOrigin, conditionPath,
      uncheckedPaths, stage, phase, timeoutSeconds, transitionOverlap, transitionMissing, witness, reason, limit, checked,
      operation, protocol, state, value, fixture, path, rule, scenario}) =>
      ({severity, code, message, source, owner, id, dependsOn, conditionLimit, conditionOrigin, conditionPath,
        uncheckedCount:uncheckedPaths?.length, stage, phase, timeoutSeconds, transitionOverlap, transitionMissing, witness, reason, limit, checked,
        ...(fixture && {fixture, path, rule, scenario}),
        ...(transitionMissing && {operation, protocol, state}), ...(code === "transition.gap" && reason === "incomplete-input" && {value})})),
    cache: report.cache && counts(report.cache),
    gherkin: report.gherkin && counts(report.gherkin),
    sensitivity: counts(report.sensitivity),
    mutations: mutationSummary(mutations, stage === "mutations"),
    dataflow: dataflow && {...counts(dataflow), ...("inputs" in dataflow && {
      inputs:counts(dataflow.inputs), results:counts(dataflow.results), transfers:counts(dataflow.transfers),
    })},
    resources: resources && {...counts(resources), ...("contracts" in resources && {contracts:counts(resources.contracts)})},
    system: system && {...counts(system), ...("scenarios" in system && {
      initialCount:system.initial.length, scenarioCount:system.scenarios.length,
    })},
    completeness: completeness && {...counts(completeness), ...("structural" in completeness && {
      structural:counts(completeness.structural), behavior:counts(completeness.behavior),
      data:{...counts(completeness.data), categories:{transfers:counts(completeness.data.categories.transfers)}},
      ...(stage === "completeness" && {gaps:completeness.gaps.slice(0,20)}),
    })},
    impact: impact && {...counts(impact), ...(stage === "impact" && "results" in impact && {
      lines:[...analysisDetailLines(report, "impact")],
    })},
    complexity: complexity && {...counts(complexity), ...(complexity.inputWidth && complexity.inputUsage && {
      inputWidth:counts(complexity.inputWidth), inputUsage:counts(complexity.inputUsage),
      lines:[...analysisDetailLines(report, "complexity")],
    })},
    termination: report.termination && counts(report.termination),
    reachability: report.reachability && counts(report.reachability),
    counterexamples: report.counterexamples && counts(report.counterexamples),
    boundaries: report.boundaries && {...counts(report.boundaries), ...("growth" in report.boundaries && {
      lines:[...analysisDetailLines(report, "boundaries")],
    })},
    minimize: minimize && {...counts(minimize), ...("kept" in minimize && {keptCount:minimize.kept.length})},
    formalization: formalization && formalizationSummary(formalization),
    ...(stage === "formalization" && formalization?.status === "evaluated" && {
      formalizationMatrix: formalizationMatrixLines(formalization.matrix),
    }),
  };
}

export interface ReportBridge {
  format?: ReportFormat;
  overrides?: string[];
  fixtureRoot?: string;
}

export function readReportBridge(): ReportBridge | undefined {
  const bridge = process.env.SPEC_VALIDATION_BRIDGE;
  return bridge ? JSON.parse(bridge) : undefined;
}

async function writeReport(report: ValidationReport, output: Writable) {
  const {format, overrides} = readReportBridge() ?? {};
  if (!format) return writeJsonReport(report, output);
  const summary = bridgeSummary(report);
  if (format === "text") return writeJsonReport({...summary, graphs:report.graphs}, output);
  if (overrides?.length) report.overrides = overrides;
  return writeJsonReport(report, output, {summary});
}

export function renderReport(report: ValidationReport, format: ReportFormat, output: Writable = process.stdout) {
  return format === "json" ? writeReport(report, output) : textReport(new Console(output, process.stderr), report);
}
