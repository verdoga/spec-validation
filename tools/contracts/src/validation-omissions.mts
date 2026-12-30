import { fullStages, scoringStages } from "./pipeline-options.mjs";
import type { AnalysisArea } from "./analysis-scope-summary.mjs";
import { designFields } from "./quality.mjs";
import { skipNames, type SkipName } from "./skip-plan.mjs";
import { analysisStages, graphPlan } from "./stages.mjs";
import type { Diagnostic } from "./model.mjs";
import type { ValidationReport } from "./validation-report.mjs";

export type ValidationOmissionKind = "global-gate" | "diagnostic" | "timeout" | "explicit-skip" |
  "dependent-skip" | "stage" | "limit" | "not-applicable" | "incomplete";

/** Область одной причины. Индексы относятся к diagnostics текущего отчёта. */
export interface ValidationOmission {
  kind: ValidationOmissionKind;
  reason: string;
  sections: string[];
  scope?: AnalysisArea;
  diagnosticIndices?: number[];
  phase?: string;
  timeoutSeconds?: number;
}

export const verificationFields = ["compile", "check", "gherkin", "scenarios", "sensitivity", "mutations",
  ...designFields.filter(key => key !== "completeness")] as const;
type Section = typeof verificationFields[number] | "formalization" | "completeness" | "coverage" | "priorities";

export function selectedSections(stage: string, requireFormalization = false): ReadonlySet<string> {
  const selected = new Set<Section>();
  const features = analysisStages.find(item => item.id === stage)?.features;
  const full = fullStages.some(key => key === stage);
  const score = scoringStages.some(key => key === stage);
  if (stage !== "gherkin" && stage !== "clear-cache") {
    selected.add("compile");
    if (!graphPlan(stage, requireFormalization).compileOnly) selected.add("check");
  }
  if (features && features !== "none") {
    selected.add("gherkin");
    if (stage !== "gherkin") {
      selected.add("scenarios");
      if (stage !== "priorities") selected.add("coverage");
    }
  }
  if (score || stage === "sensitivity") selected.add("sensitivity");
  if (score) selected.add("mutations");
  if (requireFormalization || full || stage === "formalization") selected.add("formalization");
  for (const key of designFields) if (full || stage === key) selected.add(key);
  if (full || stage === "priorities") selected.add("priorities");
  if (stage === "minimize" || stage === "reachability" || stage === "counterexamples") selected.add("boundaries");
  return selected;
}

const limitReasons = new Set(["limit", "budget", "condition.limit", "depth", "value-depth", "value-size", "combinations", "values"]);
const isLimit = (reason: string) => limitReasons.has(reason) || reason.endsWith("-limit") || reason.endsWith("-budget");
const isGlobal = (reason: string) => reason === "check-error" || reason === "compile-error";

export interface OmissionObservation {
  section: string;
  reason: string;
  partial?: boolean;
  diagnostics?: readonly Diagnostic[];
  diagnosticIndices?: readonly number[];
  scope?: AnalysisArea;
}
interface OmissionContext {
  blockingDiagnostics?: readonly Diagnostic[];
  scenarioDiagnostics?: readonly Diagnostic[];
}

/** Общие барьеры не дублируют диагностики для каждого заблокированного раздела. */
export function collectOmissions(report: ValidationReport, observations: readonly OmissionObservation[],
    {blockingDiagnostics, scenarioDiagnostics}: OmissionContext): ValidationOmission[] {
  const byItem = new Map(report.diagnostics.map((item, index) => [item, index]));
  const groups = new Map<string, { omission: ValidationOmission; indices: Set<number> }>();
  const timeout = report.diagnostics.find(item => item.code === "TIMEOUT");
  function add({section, reason, diagnostics, partial, diagnosticIndices, scope}: OmissionObservation) {
    const kind: ValidationOmissionKind = reason.startsWith("skip:")
      ? reason.slice(5) === section ? "explicit-skip" : "dependent-skip"
      : isGlobal(reason) && !scope ? "global-gate"
      : reason === "timeout" || reason === "report-unavailable" ? "timeout"
      : isLimit(reason) ? "limit" : reason === "stage" ? "stage"
      : diagnostics?.length || diagnosticIndices?.length || reason === "scenario-error" ? "diagnostic"
      : partial ? "incomplete" : "not-applicable";
    const shared = kind === "global-gate" || kind === "timeout" || reason === "scenario-error" || reason === "partial-analysis";
    const key = [kind, reason, scope, !shared && (diagnostics?.length || diagnosticIndices?.length) ? section : undefined].join(" ");
    let group = groups.get(key);
    if (!group) {
      group = {omission:{kind, reason, sections:[], ...(scope && {scope})}, indices:new Set()};
      groups.set(key, group);
      // Эти причины распространяются на всю указанную область.
      if (kind === "global-gate") diagnostics = blockingDiagnostics;
      if (reason === "scenario-error") diagnostics = scenarioDiagnostics;
      if (kind === "timeout" && timeout) {
        diagnostics = [timeout];
        group.omission.phase = timeout.phase;
        group.omission.timeoutSeconds = timeout.timeoutSeconds;
      }
    } else if (shared) diagnostics = undefined;
    if (!group.omission.sections.includes(section)) group.omission.sections.push(section);
    if (diagnosticIndices && !group.indices.size) for (const index of diagnosticIndices) group.indices.add(index);
    for (const diagnostic of diagnostics ?? []) {
      const index = byItem.get(diagnostic);
      if (index !== undefined) group.indices.add(index);
    }
  }
  for (const key of skipNames) {
    const reason = report.skipReasons?.[key];
    if (reason) add({section:key, reason});
  }
  for (const observation of observations) {
    const {section, reason} = observation;
    if (report.skipReasons?.[section as SkipName] === reason) continue;
    add(observation);
  }
  return [...groups.values()].map(({omission, indices}) => indices.size
    ? {...omission, diagnosticIndices:[...indices].sort((a, b) => a - b)} : omission);
}

export type OmissionDiagnostic = Pick<Diagnostic, "code" | "id" | "conditionLimit">;

export function diagnosticIndexReference(index: number, diagnostics: readonly OmissionDiagnostic[]) {
  const diagnostic = diagnostics[index];
  const reference = diagnostic?.id ?? `diagnostics[${index}]`;
  return diagnostic ? `${reference} (${diagnostic.code})` : reference;
}

export function diagnosticReferences(diagnostics: readonly OmissionDiagnostic[]) {
  const codes = new Map(diagnostics.flatMap(({id, code}) => id ? [[id, code] as const] : []));
  return (ids?: readonly string[]) => ids?.length
    ? ", причины " + ids.map(id => codes.has(id) ? `${id} (${codes.get(id)})` : id).join(", ") : "";
}

export function* omissionDetails(omissions: readonly ValidationOmission[], diagnostics: readonly OmissionDiagnostic[]) {
  const globallyBlocked = new Set(omissions.filter(item => item.kind === "global-gate").flatMap(item => item.sections));
  for (const omission of omissions) {
    const {kind, reason, sections, diagnosticIndices, phase, timeoutSeconds, scope} = omission;
    if (kind === "explicit-skip" || kind === "dependent-skip") continue;
    if (reason === "no-scenarios") {
      const alsoBlocked = sections.filter(section => globallyBlocked.has(section));
      if (alsoBlocked.length) yield `  Нет сценариев (no-scenarios) — ${alsoBlocked.join(", ")}`;
      continue;
    }
    if (!diagnosticIndices?.length && reason !== "report-unavailable") continue;
    const label = kind === "global-gate" ? "Общий запрет запуска" : reason === "report-unavailable"
      ? "Результат завершённой фазы недоступен" : reason === "partial-analysis" ? "Проверка ограничена доступной областью"
      : reason === "blocked-dependencies" ? "Ошибки зависимостей исключили цели" : "Причина неполной проверки";
    const deadline = phase ? `, фаза ${phase}${timeoutSeconds === undefined ? "" : ", " + timeoutSeconds + " с"}` : "";
    const area = scope === "connected" ? ", связанная область" : scope === "local" ? ", локальная область" : "";
    yield `  ${label} (${reason}${deadline}${area}) — ${sections.join(", ")}`;
    const shown = diagnosticIndices?.slice(0, 5) ?? [];
    for (const index of shown) {
      const diagnostic = diagnostics[index];
      if (!diagnostic) continue;
      const limit = diagnostic.conditionLimit;
      const suffix = limit ? ` — ${limit.kind}, порог ${limit.threshold}, получено ${limit.observed}, ${limit.path}` : "";
      yield `    ${diagnosticIndexReference(index, diagnostics)}${suffix}`;
    }
    const remaining = (diagnosticIndices?.length ?? 0) - shown.length;
    if (remaining) yield `    Ещё причин ${remaining}, полный список — --format json`;
  }
}
