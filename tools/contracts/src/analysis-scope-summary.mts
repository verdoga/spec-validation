import { byMetric, metrics, type Metric, type MetricCoverage } from "./coverage.mjs";
import type { PartialAnalysisReport } from "./partial-validation.mjs";
import { causeDiagnostics, type PartialCause } from "./partial-causes.mjs";
import { diagnosticIndexReference, type OmissionDiagnostic } from "./validation-omissions.mjs";
import type { PartialAnalysisSection } from "./validation-report.mjs";

export type AnalysisArea = "connected" | "local";
export type CoverageCounts = Pick<MetricCoverage, "total" | "covered" | "percent">;
type CauseSummary = { diagnosticIndices: number[]; diagnosticCount: number };
type ScopedTarget = { id: string } & CauseSummary;
interface TargetCounts { total: number; examples: ScopedTarget[] }

export interface AreaSummary {
  status: PartialAnalysisReport["status"];
  scope: PartialAnalysisReport["scope"];
  sections: string[];
  operations: number;
  protocols: number;
  rules: number;
  blockedOperations: TargetCounts;
  blockedProtocols: TargetCounts;
  barrier?: CauseSummary;
}

export interface AnalysisScopeSummary {
  connected: AreaSummary;
  local?: AreaSummary;
  blockedScenarios?: TargetCounts;
  blockedImpactTargets?: TargetCounts;
  coverage?: { status: "evaluated"; metrics: Record<Metric, CoverageCounts> };
}

export const analysisAreaLabels: Record<AnalysisArea, string> = {connected:"связанная область", local:"локальная область"};
const exampleLimit = 3;

function causeSummary(causes: readonly PartialCause[], roots: Iterable<number>): CauseSummary {
  const indices = causeDiagnostics(causes, roots);
  return {diagnosticIndices:indices.slice(0, exampleLimit), diagnosticCount:indices.length};
}

function targetCounts<T extends { id: string }>(items: readonly T[], causes: readonly PartialCause[], roots: (row: T) => Iterable<number>): TargetCounts {
  return {total:items.length, examples:items.slice(0, exampleLimit).map(row => ({id:row.id, ...causeSummary(causes, roots(row))}))};
}

function summarizeArea(plan: PartialAnalysisReport, sections: string[]): AreaSummary {
  const {status, scope, operations, protocols, rules, causes, blockedOperations, blockedProtocols, globalBarrier} = plan;
  return {status, scope, sections, operations:operations.length, protocols:protocols.length, rules:rules.length,
    blockedOperations:targetCounts(blockedOperations, causes, row => [row.cause]),
    blockedProtocols:targetCounts(blockedProtocols, causes, row => [row.cause]),
    ...(globalBarrier !== undefined && {barrier:causeSummary(causes, [globalBarrier])})};
}

export function summarizeAnalysisScope(report: PartialAnalysisSection): AnalysisScopeSummary {
  const {local, sections, localSections, causes, coverage, blockedScenarios, blockedImpactTargets} = report;
  return {connected:summarizeArea(report, sections),
    ...(local && {local:summarizeArea(local, localSections ?? [])}),
    ...(blockedScenarios?.length && {blockedScenarios:targetCounts(blockedScenarios, causes, row => row.causes)}),
    ...(blockedImpactTargets?.length && {blockedImpactTargets:targetCounts(blockedImpactTargets, causes, row => [row.cause])}),
    ...(coverage && {coverage:{status:coverage.status, metrics:byMetric(key => {
      const {total, covered, percent} = coverage[key];
      return {total, covered, percent};
    })}})};
}

export function* analysisScopeLines({connected, local, blockedScenarios, blockedImpactTargets, coverage}: AnalysisScopeSummary,
    diagnostics: readonly OmissionDiagnostic[]) {
  function references({diagnosticIndices, diagnosticCount}: CauseSummary) {
    const shown = diagnosticIndices.map(index => diagnosticIndexReference(index, diagnostics));
    const remaining = diagnosticCount - shown.length;
    if (remaining) shown.push("ещё " + remaining + " в --format json");
    return shown.length ? shown.join(", ") : "причина не установлена";
  }
  function* targets(label: string, group?: TargetCounts) {
    if (!group?.total) return;
    const examples = group.examples.map(example => example.id + " — " + references(example));
    const remaining = group.total - examples.length;
    yield `  ${label} ${group.total}` + (examples.length ? ` (${examples.join(" • ")})` : "") +
      (remaining ? ", ещё " + remaining + " в --format json" : "");
  }
  for (const [name, area] of [["connected", connected], ["local", local]] as const) {
    if (!area) continue;
    const {status, scope, operations, protocols, rules, blockedOperations, blockedProtocols, sections, barrier} = area;
    const label = name === "connected" ? "Связанная область" : "Локальная область";
    yield `${label} после ошибок — операций ${operations}/${operations + blockedOperations.total}, ` +
      `протоколов ${protocols}/${protocols + blockedProtocols.total}, правил ${rules}` +
      (scope === "unknown" ? ", область ошибки не установлена" : status === "blocked" ? ", доступных деклараций нет" : "");
    yield "  Запущенные этапы — " + (sections.length ? sections.join(", ") : "нет");
    if (barrier) yield "  Общая причина — " + references(barrier);
    yield* targets("Заблокировано операций", blockedOperations);
    yield* targets("Заблокировано протоколов", blockedProtocols);
    if (name === "connected") {
      yield* targets("Заблокировано сценариев", blockedScenarios);
      yield* targets("Заблокировано целей impact", blockedImpactTargets);
    }
  }
  if (coverage) yield "Покрытие сценариями в связанной области — " + metrics.map(key => {
    const {covered, total} = coverage.metrics[key];
    return `${key} ${covered}/${total}`;
  }).join(", ");
}
