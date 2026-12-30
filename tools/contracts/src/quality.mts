import { metrics } from "./coverage.mjs";
import { localAnalysisStages, strictTraceStages, traceAnalysisStages } from "./stages.mjs";
import type { ProjectOptions } from "./pipeline-options.mjs";
import type { ValidationReport } from "./validation-report.mjs";

export const designFields = [...traceAnalysisStages, "impact", "complexity", "boundaries", "termination",
  "reachability", "counterexamples", "minimize", ...localAnalysisStages] as const;

type Score = "sensitivity" | "mutations" | "boundaries";

export function qualityChecks(result: ValidationReport, {thresholds, strong}: Pick<ProjectOptions, "thresholds" | "strong">) {
  const { diagnostics, coverage, mutations, sensitivity, boundaries, minimize, reachability, termination } = result;
  const error = (code: string, message: string) => diagnostics.push({severity:"error", code, message});

  function minimum(name: Score, label: string) {
    const limit = thresholds[name];
    if (limit === undefined) return;
    const section = result[name];
    // Неубедительный повтор sensitivity не даёт измерения даже при числовом проценте.
    if (!section || !("percent" in section) || section.percent === null || !Number.isFinite(section.percent) ||
        (name === "sensitivity" && "detected" in section && !section.detected && !section.survived)) {
      error(name.toUpperCase()+"_MISSING", "Нет измерений для порога "+name);
    } else if (section.percent < limit) {
      const count = "covered" in section ? section.covered : section.detected;
      error(name.toUpperCase()+"_LOW", label+" "+count+"/"+section.total+", порог "+limit+"%");
    }
  }
  minimum("sensitivity", "Обнаружено подмен");
  minimum("mutations", "Обнаружено мутаций");
  minimum("boundaries", "Проверено граничных точек");
  if (!strong) return;
  const warnings = diagnostics.filter(d => d.severity === "warning");
  if (warnings.length) error("STRONG_WARNING", "Предупреждений в строгом режиме — "+warnings.length);
  // Информационная оценка completeness не меняет результат строгой проверки.
  for (const key of [...strictTraceStages, "termination", "reachability", "counterexamples", "complexity", "impact"] as const) {
    const section = result[key];
    if (!section) continue;
    const reason = "reason" in section ? section.reason : undefined;
    if ((section.status === "partial" && reason !== "no-terminal") || ("truncated" in section && section.truncated) ||
        (reason === "limit" && strictTraceStages.some(name => name === key))) {
      error("STRONG_INCOMPLETE", "Анализ завершён частично — "+key+" ("+(reason ?? "partial")+")");
    }
  }
  if (reachability && "unknown" in reachability && (reachability.unknown || reachability.unreachable)) {
    error("STRONG_REACHABILITY", "Не подтверждена достижимость всех состояний");
  }
  if (termination && "withoutExit" in termination && termination.withoutExit) {
    error("STRONG_TERMINATION", "Обнаружены состояния без пути к завершению");
  }
  if (result.counterexamples?.total) error("STRONG_COUNTEREXAMPLES", "Получены контрпримеры к модели поведения");
  if (boundaries && (("unsupported" in boundaries && boundaries.unsupported.length) || boundaries.reason === "limit")) {
    error("STRONG_INCOMPLETE", "Анализ границ неполон — " + (boundaries.reason === "limit" ? "limit" : "unsupported"));
  }
  if (!result.features.length) return;
  // Явный пропуск покрытия не отменяет строгие пороги остальных измерений.
  if (coverage.status !== "evaluated" && (!result.skipReasons?.coverage || result.skipReasons.scenarios ||
      !result.scenarios.length)) return;
  if (coverage.status === "evaluated") for (const m of metrics) {
    const {total, covered, percent} = coverage[m];
    if (total && (percent ?? 0) < 100 && thresholds[m] === undefined) {
      error("COVERAGE_LOW", m+" "+covered+"/"+total+", порог 100%");
    }
  }
  function full(name: Score, count: number, total: number) {
    if (total && count < total && thresholds[name] === undefined) {
      error(name.toUpperCase()+"_LOW", name+" "+count+"/"+total+", порог 100%");
    }
  }
  if ("results" in sensitivity) {
    const applicable = sensitivity.results.filter(row => row.reason !== "no-alternative");
    full("sensitivity", sensitivity.detected, applicable.length);
  }
  if ("detected" in mutations) full("mutations", mutations.detected, mutations.total);
  if (boundaries && "covered" in boundaries) full("boundaries", boundaries.covered, boundaries.total);
  if (minimize && "verified" in minimize && !minimize.verified && minimize.total) {
    error("STRONG_INCOMPLETE", "Не подтверждено сохранение обязательств при сокращении сценариев");
  }
}
