import { expandChanges, type ChangesReport, type ChangesResult } from "./changes.mjs";
import { analysisAreaLabels } from "./analysis-scope-summary.mjs";
import type { FeasibilityOutcome } from "./feasibility.mjs";
import type { PriorityCause } from "./priorities.mjs";
import { diagnosticIndexReference, type OmissionDiagnostic } from "./validation-omissions.mjs";
import type { Skipped, ValidationReport } from "./validation-report.mjs";
import type { ValidationSummary } from "./validation-summary.mjs";

interface FeasibilityCounts {
  status: string;
  reason?: string;
  total: number;
  possible: number;
  impossible: number;
  unknown: number;
  examplesTruncated?: true;
  examples?: (Pick<FeasibilityOutcome, "operation" | "outcome" | "status" | "reason"> & { witness?: string })[];
}

interface ChangesCounts {
  status: string;
  reason: string;
  totals: ChangesReport["totals"];
  examples?: (Pick<ChangesResult, "operation" | "newPath" | "status" | "reason"> & { branch: string; rule?: string })[];
}

interface PrioritiesCounts {
  status: string;
  reason?: string;
  causeCount: number;
  causes: (Omit<PriorityCause, "affectedOperations"> & { affectedOperationCount: number; diagnosticCount: number })[];
}

interface AnalysisPhaseSummary {
  feasibility?: FeasibilityCounts | Skipped;
  changes?: ChangesCounts | Skipped;
  priorities?: PrioritiesCounts | Skipped;
}

export interface AnalysisPhaseData {
  stage?: string;
  feasibility?: ValidationReport["feasibility"] | FeasibilityCounts;
  changes?: ValidationReport["changes"] | ChangesCounts;
  priorities?: ValidationReport["priorities"] | PrioritiesCounts;
}

const sectionExamples = 5;
const compactExamples = 3;

function feasibilityCounts(feasibility: AnalysisPhaseData["feasibility"], details: boolean): AnalysisPhaseSummary["feasibility"] {
  if (!feasibility || !("results" in feasibility)) return feasibility;
  const {status, reason, total, possible, impossible, unknown, examplesTruncated, results} = feasibility;
  const summary: FeasibilityCounts = {status, reason, total, possible, impossible, unknown, examplesTruncated};
  if (details && results.length) {
    const examples = new Set<FeasibilityOutcome>();
    for (const status of ["possible", "impossible", "unknown"]) {
      const example = results.find(row => row.status === status);
      if (example) examples.add(example);
    }
    for (const row of results) {
      if (examples.size >= sectionExamples) break;
      examples.add(row);
    }
    summary.examples = [...examples].map(({operation, outcome, status, reason, witness}) => {
      const value = witness && JSON.stringify({arg:witness.arg, result:witness.result});
      return {operation, outcome, status, reason, ...(value && {witness:value.length <= 160 ? value : "--format json"})};
    });
  }
  return summary;
}

function changesCounts(changes: AnalysisPhaseData["changes"], details: boolean): AnalysisPhaseSummary["changes"] {
  if (!changes || !("results" in changes)) return changes;
  const {status, reason, totals} = changes;
  const summary: ChangesCounts = {status, reason, totals};
  if (details && totals.fields) {
    const examples: NonNullable<ChangesCounts["examples"]> = [];
    for (const {operation, branch, newPath, status, reason, basis} of expandChanges(changes)) {
      const guards = branch.guards.slice(0, compactExamples).map(({path, value}) => `${path}=${value}`);
      if (branch.guards.length > guards.length) guards.push(`ещё ${branch.guards.length - guards.length}`);
      examples.push({operation, newPath, status, reason, branch:[branch.outcome, ...guards].join(", "), rule:basis[0]?.rule});
      if (examples.length >= sectionExamples) break;
    }
    summary.examples = examples;
  }
  return summary;
}

function priorityCounts(priorities: AnalysisPhaseData["priorities"], limit: number): AnalysisPhaseSummary["priorities"] {
  if (!priorities || "causeCount" in priorities || !("causes" in priorities)) return priorities;
  if (priorities.status === "not-evaluated") return {status:priorities.status, reason:priorities.reason};
  const {status, causes} = priorities;
  return {status, reason:"reason" in priorities ? priorities.reason : undefined, causeCount:causes.length,
    causes:causes.slice(0, limit).map(({affectedOperations, diagnosticIndices, examples, blockedExamples, ...cause}) => ({...cause,
      affectedOperationCount:affectedOperations.length, diagnosticCount:diagnosticIndices.length,
      diagnosticIndices:diagnosticIndices.slice(0, compactExamples), examples:examples.slice(0, compactExamples),
      blockedExamples:blockedExamples.slice(0, compactExamples)}))};
}

/** Сохраняем счётчики и небольшую выборку. Полные свидетельства передаются в теле JSON. */
export function summarizeAnalysisPhases({stage, feasibility, changes, priorities}: AnalysisPhaseData): AnalysisPhaseSummary {
  return {feasibility:feasibilityCounts(feasibility, stage === "feasibility"),
    changes:changesCounts(changes, stage === "changes"),
    priorities:priorityCounts(priorities, stage === "priorities" ? sectionExamples : compactExamples)};
}

function location(source?: PriorityCause["source"]) {
  return source ? [source.file, source.line, source.column].filter(value => value !== undefined).join(":") : "";
}

export function* analysisPhaseLines(report: AnalysisPhaseData & {
  summary?: ValidationSummary; diagnostics?: readonly OmissionDiagnostic[];
}) {
  const {summary, diagnostics = []} = report;
  const {feasibility, changes, priorities} = summarizeAnalysisPhases(report);
  function heading(name: string, label: string, section: {status: string; reason?: string}) {
    const scope = summary?.verification.checks[name]?.scope;
    const status = [section.status, section.reason, scope && analysisAreaLabels[scope]].filter(Boolean).join(", ");
    return `${label} (${name}, ${status})`;
  }
  if (feasibility && "total" in feasibility) {
    yield heading("feasibility", "Выполнимость исходов", feasibility) + ` — исходов ${feasibility.total}, ` +
      `с допустимым примером ${feasibility.possible}, исключено условиями ${feasibility.impossible}, неизвестно ${feasibility.unknown}` +
      (feasibility.examplesTruncated ? ", примеры в отчёте сокращены" : "");
    for (const {operation, outcome, status, reason, witness} of feasibility.examples ?? []) {
      yield `  ${operation} → ${outcome} — ${status} (${reason})` + (witness ? ", пример " + witness : "");
    }
    if (feasibility.examples && feasibility.total > feasibility.examples.length) {
      yield `  Ещё исходов ${feasibility.total - feasibility.examples.length}, подробности — --format json`;
    }
  }
  if (changes && "totals" in changes) {
    const {operations, snapshots, branches, excludedBranches, fields, preserved, allowed, unknown, limitedOperations} = changes.totals;
    yield heading("changes", "Поля снимков", changes) + ` — снимки у ${snapshots}/${operations} операций, ` +
      `ветвей ${branches}, исключено ${excludedBranches}, полей по ветвям ${fields}, сохранность доказана ${preserved}, ` +
      `изменения допускаются ${allowed}, неизвестно ${unknown}` + (limitedOperations ? ", операций с пределом " + limitedOperations : "");
    for (const {operation, branch, newPath, status, reason, rule} of changes.examples ?? []) {
      yield `  ${operation} (${branch}), ${newPath} — ${status} (${reason})` + (rule ? ", правило " + rule : "");
    }
    if (changes.examples && fields > changes.examples.length) {
      yield `  Ещё полей по ветвям ${fields - changes.examples.length}, подробности — --format json`;
    }
  }
  if (priorities && "causeCount" in priorities) {
    yield heading("priorities", "План исправлений", priorities) + ` — причин ${priorities.causeCount}`;
    for (const {code, severity, source, diagnosticIndices, diagnosticCount, affectedOperationCount,
      unlockedChecks, blockedChecks, examples, blockedExamples} of priorities.causes) {
      const references = diagnosticIndices.map(index => diagnosticIndexReference(index, diagnostics));
      if (diagnosticCount > references.length) references.push(`ещё ${diagnosticCount - references.length}`);
      yield `  ${[code, severity, location(source)].filter(Boolean).join(" ")} — операций ${affectedOperationCount}, ` +
        `затронуто проверок ${blockedChecks}, разблокирует одна правка ${unlockedChecks}` +
        (references.length ? ", диагностики " + references.join(", ") : "");
      if (examples.length) yield "    Разблокируемые проверки — " + examples.map(({section, target}) => section + " " + target).join(", ");
      if (blockedExamples.length) yield "    Дополнительные или неизвестные препятствия — " + blockedExamples.map(({section, target}) =>
        section + " " + target).join(", ");
    }
    if (priorities.causeCount > priorities.causes.length) {
      yield `  Ещё причин ${priorities.causeCount - priorities.causes.length}, подробности — --format json`;
    }
  }
}
