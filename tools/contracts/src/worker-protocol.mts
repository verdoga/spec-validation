import type { ValidationOptions } from "./pipeline-options.mjs";
import type { TemporaryFile } from "./prepared-cache.mjs";
import type { ReportTypes } from "./report-transfer.mjs";
import type { RenderedReport, ReportFormat, ValidationReport } from "./validation-report.mjs";

export interface WorkerRequest {
  options: ValidationOptions;
  format?: ReportFormat;
  sequence: Int32Array<SharedArrayBuffer>;
}

// API получает данные вместе с указателями для восстановления типов.
// Для CLI поток передаёт только признак завершения потоковой выдачи.
export type WorkerMessage =
  | { type: "phase"; phase?: string; at: number; id: number; failed: boolean }
  | { type: "cacheTemporary" | "cacheCommit" }
  | { type: "failure"; input: boolean; message: string }
  | { type: "result"; report: ValidationReport; types: ReportTypes }
  | { type: "result"; report: RenderedReport; types?: undefined };

export type ParentMessage = TemporaryFile | "commit" | "ready";
