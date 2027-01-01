import type { Analysis, GraphMetrics } from "./analysis.mjs";
import type { AnalysisFocus, FocusReport } from "./analysis-focus.mjs";
import type { BoundaryReport } from "./boundaries.mjs";
import type { ChangesReport } from "./changes.mjs";
import type { CompletenessReport } from "./completeness.mjs";
import type { ComputeLimits, ComputeUsage } from "./compute-limits.mjs";
import type { ComplexityInputs, ComplexityReport } from "./complexity.mjs";
import type { Coverage } from "./coverage.mjs";
import type { DataFlowReport } from "./dataflow.mjs";
import type { ConditionDiagnosticGroup } from "./diagnostic-groups.mjs";
import type { ExplorationReport } from "./exploration.mjs";
import type { FeasibilityReport } from "./feasibility.mjs";
import type { FormalizationReport } from "./formalization.mjs";
import type { ImpactReport } from "./impact-model.mjs";
import type { MinimizeReport } from "./minimize.mjs";
import type { Diagnostic, StructuralGraph } from "./model.mjs";
import type { MutationReport, SensitivityReport } from "./mutation-model.mjs";
import type { BlockedScenarioPath } from "./partial-paths.mjs";
import type { PartialAnalysisReport } from "./partial-validation.mjs";
import type { PrioritiesReport } from "./priorities.mjs";
import type { ResourceReport } from "./resources.mjs";
import type { ComparisonIndex } from "./report-comparison-index.mjs";
import { skipNames, type SkipName, type SkipPlan } from "./skip-plan.mjs";
import type { Scenario, ScenarioGraph } from "./scenario-model.mjs";
import type { ScenarioReplay } from "./scenario-replay-report.mjs";
import type { SystemReport } from "./system-state.mjs";
import type { ValidationSummary } from "./validation-summary.mjs";
import type { ValidationProgress } from "./validation-progress.mjs";

export type ReportFormat = "text" | "json";
/** Рабочий поток сам вывел отчёт. Повторно передавать его целиком не нужно. */
export interface RenderedReport { ok: boolean; rendered: true }

export interface ValidationMetrics extends Partial<Analysis["metrics"]> {
  operations?: number;
  types?: number;
  rules?: number;
  scenarios?: GraphMetrics;
}

export interface ValidationGraphs extends Pick<Analysis, "data" | "behavior"> {
  structural: StructuralGraph;
  scenarios?: ScenarioGraph;
}
export type GraphName = keyof ValidationGraphs;
export type ExportedGraphs = {
  [K in GraphName]?: ReturnType<NonNullable<ValidationGraphs[K]>["export"]>;
};

/** У пропущенной проверки нет счётчиков. У проведённой без наблюдений они остаются. */
export interface Skipped { status: "not-evaluated"; reason?: string }
export interface PartialAnalysisSection extends PartialAnalysisReport {
  /** Проверки, запущенные для этой области. Их собственные статусы сохраняются. */
  sections: string[];
  localSections?: string[];
  coverage?: Extract<Coverage, {status: "evaluated"}>;
  blockedScenarios?: {id: string; causes: number[]}[];
  blockedScenarioPaths?: BlockedScenarioPath[];
  scenarioReplays?: ScenarioReplay[];
  blockedImpactTargets?: {id: string; cause: number}[];
}
export interface ValidationReport extends Partial<Omit<ExplorationReport, "diagnostics">> {
  progress?: ValidationProgress;
  ok: boolean;
  summary?: ValidationSummary;
  stage: string;
  strong: boolean;
  diagnostics: Diagnostic[];
  focus?: FocusReport;
  requestedFocus?: AnalysisFocus;
  limits?: ComputeLimits;
  usage?: ComputeUsage;
  conditionGroups?: ConditionDiagnosticGroup[];
  partialAnalysis?: PartialAnalysisSection;
  comparisonIndex?: ComparisonIndex;
  transitionOutcomes?: Analysis["transitionOutcomes"];
  recoveryPlans?: Analysis["recoveryPlans"];
  metrics: ValidationMetrics;
  entries: string[];
  features: string[];
  scenarios: Scenario[];
  coverage: Coverage | Skipped;
  sensitivity: SensitivityReport | Skipped;
  mutations: MutationReport | Skipped;
  gherkin?: { status: "failed" | "evaluated"; linked: boolean } | Skipped;
  graphs?: ExportedGraphs;
  cache?: { status: "created" | "reused" | "cleared"; file: string };
  formalization?: { required: boolean } & (FormalizationReport | Skipped);
  dataflow?: DataFlowReport | Skipped;
  resources?: ResourceReport | Skipped;
  system?: SystemReport | Skipped;
  completeness?: CompletenessReport | Skipped;
  boundaries?: BoundaryReport | Skipped;
  feasibility?: FeasibilityReport | Skipped;
  changes?: ChangesReport | Skipped;
  impact?: ImpactReport | Skipped;
  complexity?: ComplexityReport | (Skipped & Partial<ComplexityInputs>);
  minimize?: MinimizeReport | Skipped;
  priorities?: PrioritiesReport | Skipped;
  overrides?: string[];
  skipped?: SkipName[];
  skipReasons?: SkipPlan;
}

/** Отмечаем исключённые разделы до старта работ, даже если проверка прервётся. */
export function recordSkips(report: ValidationReport, plan: SkipPlan) {
  const skipped = skipNames.filter(key => plan[key]);
  if (!skipped.length) return;
  report.skipped = skipped;
  report.skipReasons = plan;
  for (const key of skipped) {
    const section = {status: "not-evaluated", reason: plan[key]!} as const;
    switch (key) {
      // У режима, требования и списка сценариев нет собственного раздела со статусом.
      case "strong":
      case "require-formalization":
      case "scenarios":
        break;
      case "formalization":
        report.formalization = {required:false, ...section};
        break;
      // Отделяем составной отчёт, чтобы TypeScript не строил пересечение
      // всех вариантов статусов при записи по динамическому ключу.
      case "completeness":
        report.completeness = section;
        break;
      case "feasibility":
        report.feasibility = section;
        break;
      case "changes":
        report.changes = section;
        break;
      case "priorities":
        report.priorities = section;
        break;
      default:
        report[key] = section;
    }
  }
}
