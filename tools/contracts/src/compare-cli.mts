import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";
import { parseArgs } from "node:util";
import { savedReport, type SavedReport } from "./report-comparison-input.mjs";
import { readComparisonJson } from "./report-comparison-json.mjs";
import { compareSavedReports, comparisonLines, type ComparisonReason } from "./report-comparison.mjs";
import { InputError } from "./skip-plan.mjs";
import type { ReportFormat } from "./validation-report.mjs";

const maxReportGiB = 4;
const maxReportBytes = maxReportGiB * 1024 * 1024 * 1024;

export interface ComparisonCommand {
  before: string;
  after: string;
  format: ReportFormat;
}

export function comparisonCommand(args: readonly string[]): ComparisonCommand | undefined {
  if (!args.some(arg => arg === "--compare" || arg.startsWith("--compare="))) return;
  const usage = "Укажите --compare BEFORE AFTER [--format text|json]";
  const parameter = {type:"string", multiple:true} as const;
  let parsed;
  try {
    parsed = parseArgs({args:[...args], options:{compare:parameter, format:parameter}, allowPositionals:true, tokens:true});
  } catch {
    throw new InputError(usage);
  }
  const {values, tokens, positionals} = parsed;
  const compare = tokens.find(token => token.kind === "option" && token.name === "compare");
  const after = tokens.find(token => token.kind === "positional");
  if (values.compare?.length !== 1 || !values.compare[0] || positionals.length !== 1 || !positionals[0] ||
      compare?.kind !== "option" || after?.index !== compare.index + (compare.inlineValue ? 1 : 2) ||
      tokens.some(token => token.kind === "option-terminator")) throw new InputError(usage);
  const format = values.format?.[0] ?? "text";
  if ((values.format?.length ?? 0) > 1 || format !== "text" && format !== "json") {
    throw new InputError("Укажите --format text или --format json один раз");
  }
  return {before:values.compare[0], after:positionals[0], format};
}

async function readReport(path: string, label: string): Promise<SavedReport> {
  const prefix = `${label} (${path})`;
  const invalidFile = () => new InputError(prefix + " — ожидается обычный файл");
  const sizeExceeded = () => new InputError(prefix + ` — размер отчёта превышает ${maxReportGiB} ГиБ`);
  try {
    if (!(await stat(path)).isFile()) throw invalidFile();
    // Повторная проверка уже открытого файла защищает от замены пути между вызовами.
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    let value: unknown;
    try {
      const info = await file.stat();
      if (!info.isFile()) throw invalidFile();
      if (info.size > maxReportBytes) throw sizeExceeded();
      const chunks = file.createReadStream({start:0, end:info.size, highWaterMark:256 * 1024});
      value = await readComparisonJson(chunks, info.size);
    } finally {
      await file.close();
    }
    return savedReport(value, prefix);
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError(prefix + " — " + (error instanceof Error ? error.message : String(error)));
  }
}

const reasonLabels: Record<ComparisonReason, string> = {
  "legacy-report":"нет индекса модели",
  "identity-unavailable":"не удалось сопоставить сообщение",
  "identity-ambiguous":"несколько возможных совпадений",
  "target-missing":"цель отсутствует",
  "check-not-evaluated":"проверка не выполнена",
  "scope-changed":"изменилась область или настройки проверки",
  timeout:"превышено время проверки",
  "analysis-incomplete":"анализ неполон",
  "target-blocked":"проверка цели заблокирована",
  "not-previously-checked":"предыдущая проверка не подтверждена",
};

export async function printComparison({before, after, format}: ComparisonCommand): Promise<void> {
  const oldReport = await readReport(before, "Исходный отчёт");
  const newReport = await readReport(after, "Новый отчёт");
  const result = compareSavedReports(oldReport, newReport);
  if (format === "json") console.log(JSON.stringify(result));
  else {
    for (const line of comparisonLines(result)) console.log(line);
    const reasons = new Map<ComparisonReason, number>();
    for (const applications of [result.notRechecked, result.ambiguous]) {
      for (const {reason} of applications) if (reason) reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
    }
    if (reasons.size) console.log("Причины — " + [...reasons].map(([reason, count]) => `${reasonLabels[reason]} (${count})`).join(", "));
  }
}
