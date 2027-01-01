import type { ValidationOptions } from "./pipeline-options.mjs";
import type { TemporaryFile } from "./prepared-cache.mjs";
import type { ReportTypes } from "./report-transfer.mjs";
import type { BoundaryArchives } from "./boundary-records.mjs";
import type { RenderedReport, ReportFormat, ValidationReport } from "./validation-report.mjs";
import type { ValidationProgress } from "./validation-progress.mjs";

// Наличие пользовательского requestTemporary не означает изоляцию.
export const validationWorker = Symbol("validation-worker");

export interface WorkerRequest {
  options: ValidationOptions;
  format?: ReportFormat;
  sequence: Int32Array<SharedArrayBuffer>;
}

// API получает данные вместе с указателями для восстановления типов.
// Для CLI передаём части отчёта с подтверждением записи каждой части.
export type WorkerMessage =
  | { type: "phase"; phase?: string; at: number; id: number; failed: boolean }
  | { type: "progress"; id: number; snapshot: ValidationProgress }
  | { type: "cacheTemporary" | "cacheCommit" }
  | { type: "output"; chunk: Uint8Array }
  | { type: "failure"; input: boolean; message: string }
  | { type: "result"; report: ValidationReport; types: ReportTypes; boundaryArchives?: BoundaryArchives }
  | { type: "result"; report: RenderedReport; types?: undefined; boundaryArchives?: undefined };

export type ParentMessage = TemporaryFile | "commit" | "ready" | "written";
