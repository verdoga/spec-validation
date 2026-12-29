import { writeJsonReport } from "./json-report.mjs";
import { metrics as coverageMetrics } from "./coverage.mjs";
import type { Diagnostic } from "./model.mjs";
import type { GraphMetrics } from "./analysis.mjs";
import type { Numeric } from "./exact.mjs";
import type { FormalizationSection } from "./formalization.mjs";
import type { ImpactReport } from "./impact-model.mjs";
import type { MutationReport, MutationResult, MutationSummary } from "./mutation-model.mjs";
import { skipLines, type SkipName } from "./skip-plan.mjs";
import type { ReportFormat, ValidationReport } from "./validation-report.mjs";

const graphNames = ["structural", "data", "behavior", "scenarios"] as const;
type Formalization = NonNullable<ValidationReport["formalization"]>;

function mutationReport(report: MutationReport, details: boolean) {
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

function formalizationReport(report: Formalization) {
  if (report.status !== "evaluated") return console.log("Формализация — " + report.reason);
  for (const [key, name] of [["operations", "операции"], ["models", "модели"], ["properties", "свойства"]] as const) {
    const { covered, total, percent, missing, exempt } = report[key];
    const rate = percent === null ? "нет требований" : percent.toFixed(2) + "%";
    console.log("Формализация, " + name + " — " + covered + "/" + total + " (" + rate +
      "), пропущено " + missing.length + ", исключено " + exempt.length);
    for (const { id, reason } of exempt.slice(0, 5)) console.log("  Исключение " + id + " — " + reason);
    for (const { id, source } of missing.slice(0, 5)) {
      const location = source ? [source.file, source.line, source.column].join(":") : "";
      console.log("  Нет правила " + id + " " + location);
    }
    if (missing.length > 5 || exempt.length > 5) console.log("  Все записи — --format json");
  }
}

function* diagnosticLines(diagnostics: readonly Diagnostic[]) {
  interface Group { first: Diagnostic; cause?: string; owners: Set<string | undefined>; unchecked: number }
  const groups = new Map<string | number, Group>();
  for (const [index, d] of diagnostics.entries()) {
    const {owner, source, message, severity, code} = d;
    const prefix = owner + " — ";
    const cause = owner && message.startsWith(prefix) ? message.slice(prefix.length) : undefined;
    const key = cause && source?.file && source.line && source.column
      ? JSON.stringify([severity, code, source.file, source.line, source.column, cause]) : index;
    let group = groups.get(key);
    if (!group) {
      group = {first:d, cause, owners:new Set(), unchecked:0};
      groups.set(key, group);
    }
    group.owners.add(owner);
    group.unchecked += d.uncheckedPaths?.length ?? 0;
  }
  for (const {first, cause, owners, unchecked} of groups.values()) {
    const {source, severity, code} = first;
    const place = source ? [source.file, source.line, source.column].filter(Boolean).join(":") : "";
    let message = owners.size > 1 ? cause + ". Специализаций " + owners.size + ", пример — " + first.owner : first.message;
    if (unchecked) message += ". Непроверенных путей " + unchecked;
    yield [severity, code, place, message].filter(Boolean).join(" ");
  }
}

function textReport(report: ValidationReport) {
  const {ok, diagnostics, metrics, stage, coverage, scenarios, sensitivity} = report;
  console.log((ok ? "OK " : "FAIL ") + stage);
  for (const line of skipLines(report)) console.log(line);
  if (report.cache) {
    const {status, file} = report.cache;
    console.log("Кеш (" + status + ") — " + file);
    if (status === "cleared") return;
  }
  if (metrics.operations !== undefined) {
    console.log("Операций " + metrics.operations + ", типов " + metrics.types + ", правил " + metrics.rules);
  }
  if (report.formalization && !report.skipReasons?.formalization) formalizationReport(report.formalization);
  const graphLine = (label: string, m: GraphMetrics) => console.log(label + " — узлов " + m.nodes + ", рёбер " + m.edges +
    ", ветвлений " + m.branches + ", циклических компонент " + m.cyclic + ", ранг " + m.rank);
  for (const kind of graphNames) {
    if (metrics[kind]) graphLine(kind, metrics[kind]);
  }
  for (const [name, m] of Object.entries(metrics.protocols ?? {})) graphLine("Протокол " + name, m);
  if (scenarios.length) console.log("Сценариев " + scenarios.length);
  for (const line of diagnosticLines(diagnostics)) console.error(line);
  if (coverage.status === "evaluated") {
    for (const metric of coverageMetrics) {
      const value = coverage[metric];
      const percent = value.percent === null ? "нет требований" : value.percent.toFixed(2) + "%";
      console.log(metric + " — " + value.covered + "/" + value.total + " (" + percent + ")");
      if (value.missing.length) console.log("  Пропущено — " + value.missing.join(", "));
    }
  } else if (!report.skipReasons?.coverage) console.log("Покрытие не оценивалось");
  if (sensitivity.status !== "not-evaluated") {
    console.log("Подмены состояний (" + sensitivity.status + ") — обнаружено " + sensitivity.detected + " из " + sensitivity.total +
      ", пропущено " + sensitivity.survived + ", без проверки " + sensitivity.untested);
  }
  if ("results" in report.mutations) mutationReport(report.mutations, stage === "mutations");
  designSummary(report);
  if (stage === "impact" && report.impact && "results" in report.impact) {
    for (const line of impactLines(report.impact)) console.log(line);
  }
  if (report.strong || ["boundaries","reachability","counterexamples"].includes(stage)) {
    const {boundaries, reachability, counterexamples} = report;
    const search = reachability && "sampleLimits" in reachability ? reachability : counterexamples;
    if (boundaries && "unsupported" in boundaries) printLimits("Ограничения анализа границ", boundaries.unsupported);
    if (search && "sampleLimits" in search) printLimits("Ограничения подбора значений", search.sampleLimits);
  }
  const {lines, total} = detailLines(report, 20);
  for (const line of lines) console.log("  "+line);
  if (total > lines.length) console.log("  Ещё строк "+(total-lines.length)+", полный отчёт — --format json");
  if (report.strong || (report.gherkin && "reason" in report.gherkin && report.gherkin.reason === "spec-only")) {
    for (const key of ["gherkin","coverage","mutations","sensitivity"] as const) {
      const section = report[key];
      if (!report.skipReasons?.[key] && section && "reason" in section && section.reason) console.log(key+" — "+section.reason);
    }
  }
  if (report.graphs) console.log("Графы\n" + JSON.stringify(report.graphs));
}

function* impactLines({results, mode}: ImpactReport) {
  const limit = 20;
  let total = 0;
  for (const row of results) {
    if (total++ < limit) {
      if ("counts" in row) {
        yield "  "+row.target+" → прямых операций "+row.counts.direct+
          ", косвенных "+row.counts.indirect+", сценариев "+row.counts.scenarios;
      } else {
        const ops = row.operations.slice(0, 10).join(", ") || "нет операций";
        const tail = row.operations.length > 10 ? ", ещё "+(row.operations.length-10) : "";
        yield "  "+row.target+" → "+ops+tail;
      }
    }
    if (!("chains" in row)) continue;
    for (let i=0; i<row.chains.length && total+i<limit; i++) {
      const c = row.chains[i];
      yield "    "+c.caller+" — "+c.origin+" → "+c.parameter+" ("+c.observations.length+" наблюдений)";
    }
    total += row.chains.length;
  }
  if (total > limit) yield "  Ещё строк "+(total-limit)+", полный отчёт — --format json";
  if (mode === "compact") yield "  Общий граф доступен в JSON. Для отдельной цели используйте --target.";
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

function printLimits(title: string, items: readonly Limit[]) {
  if (!items?.length) return;
  const max = 5;
  console.log("  "+title+" ("+items.length+")");
  for (const {operation,path,paths,rule,limit,reason,size,value} of items.slice(0,max)) {
    const details = [limit, reason];
    if (size !== undefined) details.push("размер "+size);
    if (value !== undefined) details.push("значение "+value);
    const focus = path ?? (paths?.length ? paths.slice(0,3).join(", ") : rule);
    console.log("    "+[operation,focus].filter(Boolean).join(" ")+" — "+details.filter(Boolean).join(", "));
  }
  if (items.length > max) console.log("    Ещё "+(items.length-max)+", полный отчёт — --format json");
}

function displayNumber(value: Numeric | null) {
  return typeof value === "object" ? value?.$integer ?? value : value;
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
  const total = lines.length + missing;
  if (points && missing) for (const p of points.points) {
    if (lines.length >= limit) break;
    if (!p.available || p.evidence.length) continue;
    const label = p.measure === "value" ? p.path : p.measure+"("+p.path+")";
    const place = [p.source?.file, p.source?.line, p.source?.column].filter(Boolean).join(":");
    const detail = [p.position, p.operator+" "+displayNumber(p.threshold), place].filter(Boolean).join(", ");
    lines.push("Без наблюдения — "+p.operation+" "+label+" = "+displayNumber(p.value)+" ("+detail+")");
  }
  return {lines:lines.slice(0,limit), total};
}

function designSummary(report: ValidationReport) {
  const {impact, complexity, termination, reachability, counterexamples, boundaries, minimize} = report;
  function line(name: SkipName, data: {status: string; reason?: string}, info?: string) {
    if (report.skipReasons?.[name]) return;
    const status = [data.status, data.reason].filter(Boolean).join(", ");
    console.log(name + " (" + status + ")" + (info ? " — " + info : ""));
  }
  // Даже при отсутствии целей impact указывает формат вывода и число операций.
  if (impact) line("impact", impact, "mode" in impact ?
    "обработано целей " + impact.processed + "/" + impact.total + ", формат " + impact.mode +
      ", операций " + impact.operations.length + ", сценариев " + impact.scenarios.length : undefined);
  if (complexity) line("complexity", complexity, complexity.status === "not-evaluated" ? undefined :
    "вызовов " + complexity.calls + ", циклов " + complexity.cyclic + ", точек сочленения " + complexity.articulations.length);
  if (termination) line("termination", termination, termination.status === "not-evaluated" ? undefined :
    "без выхода " + termination.withoutExit + ", замкнутых циклов " + termination.closedCycles);
  if (reachability) line("reachability", reachability, reachability.status === "not-evaluated" ? undefined :
    "подтверждено " + reachability.confirmed + "/" + reachability.total + ", неизвестно " + reachability.unknown);
  if (counterexamples) line("counterexamples", counterexamples, counterexamples.status === "not-evaluated" ? undefined :
    "примеров " + counterexamples.total);
  if (boundaries) line("boundaries", boundaries, boundaries.status === "not-evaluated" ? undefined :
    "граничных точек " + boundaries.covered + "/" + boundaries.total);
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
    const {missing, exempt} = section;
    return {...counts(section), missing: missing.slice(0,5), exempt: exempt.slice(0,5),
      missingCount: missing.length, exemptCount: exempt.length};
  }
  return {...brief, operations:group(report.operations), models:group(report.models), properties:group(report.properties)};
}

// Внутренний обмен с общим CLI. Сводка содержит только данные для summary(),
// включая все диагностики. Полный JSON при запросе идёт отдельным потоком.
function bridgeSummary(report: ValidationReport) {
  const {ok, stage, strong, diagnostics, metrics, coverage, mutations, formalization, impact, minimize} = report;
  const graphCounts: Record<string, Scalar | Counts> = counts(metrics);
  for (const key of graphNames) {
    if (metrics[key]) graphCounts[key] = counts(metrics[key]);
  }
  const coverageCounts: Record<string, Scalar | Counts> = counts(coverage);
  if (coverage.status === "evaluated") {
    for (const key of coverageMetrics) coverageCounts[key] = counts(coverage[key]);
  }
  return {
    ok, stage, strong, metrics:graphCounts, coverage:coverageCounts,
    skipped:report.skipped, skipReasons:report.skipReasons,
    diagnostics: diagnostics.map(({severity, code, message, source, owner, uncheckedPaths, stage, phase, timeoutSeconds}) =>
      ({severity, code, message, source, owner, uncheckedCount:uncheckedPaths?.length, stage, phase, timeoutSeconds})),
    cache: report.cache && counts(report.cache),
    gherkin: report.gherkin && counts(report.gherkin),
    sensitivity: counts(report.sensitivity),
    mutations: mutationSummary(mutations, stage === "mutations"),
    impact: impact && {...counts(impact), ...(stage === "impact" && "results" in impact && {lines:[...impactLines(impact)]})},
    complexity: report.complexity && counts(report.complexity),
    termination: report.termination && counts(report.termination),
    reachability: report.reachability && counts(report.reachability),
    counterexamples: report.counterexamples && counts(report.counterexamples),
    boundaries: report.boundaries && counts(report.boundaries),
    minimize: minimize && {...counts(minimize), ...("kept" in minimize && {keptCount:minimize.kept.length})},
    formalization: formalization && formalizationSummary(formalization),
  };
}

async function writeReport(report: ValidationReport) {
  const bridge = process.env.SPEC_VALIDATION_BRIDGE;
  if (!bridge) return writeJsonReport(report, process.stdout);
  const {format, overrides}: {format: ReportFormat; overrides?: string[]} = JSON.parse(bridge);
  const summary = bridgeSummary(report);
  if (format === "text") return writeJsonReport({...summary, graphs:report.graphs}, process.stdout);
  if (overrides?.length) report.overrides = overrides;
  console.log(JSON.stringify({summary}));
  return writeJsonReport(report, process.stdout);
}

export function renderReport(report: ValidationReport, format: ReportFormat) {
  return format === "json" ? writeReport(report) : textReport(report);
}
