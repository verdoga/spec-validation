import { metrics } from "./coverage.mjs";

export const designFields = ["impact", "complexity", "boundaries", "termination", "reachability", "counterexamples", "minimize"];
export function qualityChecks(result, options) {
  const { thresholds, strong } = options;
  const { diagnostics, coverage, mutations, sensitivity, boundaries } = result;
  const error = (code, message) => diagnostics.push({severity:"error", code, message});
  function minimum(name, section, label) {
    const limit = thresholds[name];
    const { percent, total, covered, detected, survived } = section ?? {};
    // У старой оценки sensitivity даже неубедительный повтор давал 0%.
    if (limit !== undefined) {
      if (!Number.isFinite(percent) || (name === "sensitivity" && !detected && !survived)) {
        error(name.toUpperCase()+"_MISSING", "Нет измерений для порога "+name);
      } else if (percent < limit) {
        error(name.toUpperCase()+"_LOW", label+" "+(covered ?? detected)+"/"+total+", порог "+limit+"%");
      }
    }
  }
  minimum("sensitivity", sensitivity, "Обнаружено подмен");
  minimum("mutations", mutations, "Обнаружено мутаций");
  minimum("boundaries", boundaries, "Проверено граничных точек");
  if (!strong) return;
  const warnings = diagnostics.filter(d => d.severity === "warning");
  if (warnings.length) error("STRONG_WARNING", "Предупреждений в строгом режиме — "+warnings.length);
  for (const key of ["termination", "reachability", "counterexamples", "complexity", "impact"]) {
    const section = result[key];
    if ((section?.status === "partial" && section.reason !== "no-terminal") || section?.truncated) {
      error("STRONG_INCOMPLETE", "Анализ завершён частично — "+key+" ("+(section.reason ?? "partial")+")");
    }
  }
  if (result.reachability?.unknown || result.reachability?.unreachable) {
    error("STRONG_REACHABILITY", "Не подтверждена достижимость всех состояний");
  }
  if (result.termination?.withoutExit) error("STRONG_TERMINATION", "Обнаружены состояния без пути к завершению");
  if (result.counterexamples?.total) error("STRONG_COUNTEREXAMPLES", "Получены контрпримеры к модели поведения");
  if (boundaries?.unsupported?.length || boundaries?.reason === "limit") {
    error("STRONG_INCOMPLETE", "Анализ границ неполон — " + (boundaries.reason === "limit" ? "limit" : "unsupported"));
  }
  if (!result.features.length || coverage.status !== "evaluated") return;
  for (const m of metrics) {
    if (coverage[m]?.total && coverage[m].percent < 100 && thresholds[m] === undefined) {
      error("COVERAGE_LOW", m+" "+coverage[m].covered+"/"+coverage[m].total+", порог 100%");
    }
  }
  function full(name, count, total) {
    if (total && count < total && thresholds[name] === undefined) {
      error(name.toUpperCase()+"_LOW", name+" "+count+"/"+total+", порог 100%");
    }
  }
  const applicable = sensitivity.results?.filter(row => row.reason !== "no-alternative");
  full("sensitivity", sensitivity.detected, applicable?.length);
  full("mutations", mutations.detected, mutations.total);
  full("boundaries", boundaries?.covered, boundaries?.total);
  if (result.minimize?.verified === false && result.minimize.total) {
    error("STRONG_INCOMPLETE", "Не подтверждено сохранение обязательств при сокращении сценариев");
  }
}
