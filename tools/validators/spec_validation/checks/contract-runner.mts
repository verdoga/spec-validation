import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { ReportBridge } from "@spec-validation/contracts/src/cli-report.mjs";
import { progressPrefix, progressText, ValidationInterrupted, type ValidationProgress }
  from "@spec-validation/contracts/src/validation-progress.mjs";
import type { Result } from "../cli.mjs";
import type { ContractOptions, Format, Timeouts } from "../plan.mjs";
import { runNode, TimedOut } from "../process.mjs";
import { deadline, TOOLKIT } from "../runtime.mjs";
import { focusSelectors } from "../skips.mjs";
import { isContractPhase } from "../timeout-options.mjs";
import { summary, type ContractReport } from "./summary.mjs";

const cli = join(TOOLKIT, "tools/contracts/src/cli.mjs");

export async function listStages(format: Format, vocabulary = false): Promise<number> {
  const flag = vocabulary ? "--vocabulary" : "--list-stages";
  const result = await runNode([cli, flag, "--format", format], { phase: "contracts", timeout: 30 });
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  return result.code;
}

function isPhase(value: unknown): value is string {
  return typeof value === "string" && (value === "report" || isContractPhase(value));
}

function checkpoint(value: unknown): value is ValidationProgress {
  if (!value || typeof value !== "object" || !("phase" in value) || !isPhase(value.phase)) return false;
  const data = value as Record<string, unknown>;
  return ["group", "operation", "path", "rule", "unit"].every(key =>
    data[key] === undefined || typeof data[key] === "string" && data[key].length <= 160) &&
    ["completed", "total", "limit", "items"].every(key =>
      data[key] === undefined || typeof data[key] === "number" && Number.isSafeInteger(data[key]) && data[key] >= 0);
}

function progress() {
  const prefix = "SPEC_VALIDATION_PHASE=";
  let active: string | undefined;
  let latest: ValidationProgress | undefined;
  function line(text: string): boolean {
    if (text.startsWith(progressPrefix)) {
      if (text.length <= 4096) {
        try {
          const snapshot: unknown = JSON.parse(text.slice(progressPrefix.length));
          if (checkpoint(snapshot)) {
            active = snapshot.phase;
            latest = snapshot;
          }
        } catch { /* Оборванная строка не заменяет последнюю целую отметку. */ }
      }
      return true;
    }
    if (text.startsWith(prefix)) {
      const phase = text.slice(prefix.length);
      if (isPhase(phase)) {
        active = phase;
        if (latest?.phase !== phase) latest = undefined;
      }
      return true;
    }
    return false;
  }
  const rest = (stderr: string) => stderr.split(/\r?\n/).filter(text => !line(text)).join("\n").trim();
  return {line, rest, get active() { return active; }, get latest() { return latest; }};
}

function contractCommand(root: string, options: ContractOptions, limits: Timeouts) {
  const args = [cli, "--root", root, "--format", "json"];
  function option(name: string, value?: string | number) {
    if (value !== undefined) args.push(`--${name}=${value}`);
  }
  // Путь кеша разрешает сам CLI контрактов относительно рабочего каталога.
  option("prepare", options.prepare);
  option("prepared", options.prepared);
  option("clear-cache", options.clearCache);
  option("stage", options.stage);
  for (const name of focusSelectors) option(name, options[name]);
  for (const [name, value] of Object.entries(options.limits ?? {})) option("limit", `${name}=${value}`);
  for (const name of options.skip ?? []) option("skip", name);
  const phases = Object.entries(limits).filter(([key]) => isContractPhase(key));
  for (const [name, seconds] of phases) args.push("--timeout", `${name}=${seconds}`);
  for (const entry of options.entries ?? []) option("entry", entry);
  for (const feature of options.features ?? []) option("feature", feature);
  for (const [name, file] of Object.entries(options.fixtures ?? {})) option("fixture", `${name}=${file}`);
  for (const kind of options.mutationKinds ?? []) option("mutation-kind", kind);
  if (options.strong) args.push("--strong");
  if (options.requireFormalization) args.push("--require-formalization");
  if (options.specOnly) args.push("--spec-only");
  for (const target of options.targets ?? []) option("target", target);
  option("depth", options.depth);
  option("exploration-budget", options.explorationBudget);
  option("mutation-budget", options.mutationBudget);
  for (const [metric, minimum] of Object.entries(options.thresholds ?? {})) {
    option("threshold", `${metric}=${minimum}`);
  }
  if (options.graphs) args.push("--graphs");
  // Даже нулевой лимит фазы отменяет стандартные 300 секунд. Явный общий лимит сохраняется.
  return { args, timeout: limits.contracts ?? (phases.length ? undefined : 300) };
}

/** Сводка занимает первую строку, остальной JSON остаётся в файле до выдачи результата. */
function readHeader(fd: number) {
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const decoder = new StringDecoder("utf8");
  let line = "", offset = 0;
  for (;;) {
    const count = readSync(fd, buffer, 0, buffer.length, offset);
    if (!count) return { line: line + decoder.end(), offset };
    const chunk = buffer.subarray(0, count);
    const end = chunk.indexOf(10);
    if (end >= 0) return { line: line + decoder.end(chunk.subarray(0, end)), offset: offset + end + 1 };
    line += decoder.write(chunk);
    offset += count;
  }
}

function complete(fd: number, offset: number): boolean {
  const { size } = fstatSync(fd);
  const tail = Buffer.alloc(2);
  return size >= offset + 3 && readSync(fd, tail, 0, 2, size - 2) === 2 && tail.toString() === "}\n";
}

function isReport(value: unknown): value is ContractReport {
  return !!value && typeof value === "object" && "ok" in value && typeof value.ok === "boolean" &&
    (!("diagnostics" in value) || Array.isArray(value.diagnostics));
}

function readResult(output: Awaited<ReturnType<typeof runNode>>, errors: string, fd?: number,
                    overrides?: string[], text = false): Result {
  const { code, stdout, signal } = output;
  if (signal) throw new Error(`Процесс контрактов завершён сигналом ${signal}` + (errors ? "\n" + errors : ""));
  const { line, offset } = fd === undefined ? { line: stdout, offset: 0 } : readHeader(fd);
  if (!line.trim()) throw new Error(errors || `Node.js завершился с кодом ${code}`);
  const incomplete = errors || "Не получен полный отчёт контрактов";
  let report: unknown;
  try {
    report = JSON.parse(line);
  } catch {
    throw new Error(incomplete);
  }
  // Ошибки параметров возвращаются одним коротким JSON без заголовка.
  let reportOffset: number | undefined;
  if (fd !== undefined && report !== null && typeof report === "object" && "summary" in report) {
    report = report.summary;
    if (!complete(fd, offset)) throw new Error(incomplete);
    reportOffset = offset;
  }
  if (!isReport(report) || (reportOffset !== undefined && code !== (report.ok ? 0 : 1))) throw new Error(incomplete);
  if (report.progress !== undefined && !checkpoint(report.progress)) throw new Error(incomplete);
  if (overrides?.length) report.overrides = overrides;
  const failure = reportOffset === undefined && report.diagnostics?.find(item => item.code === "FAILURE");
  if (failure) {
    return {id:"contracts", ok:false, code:failure.code, message:summary(report),
      ...(report.progress && {progress:report.progress, activePhase:report.progress.phase})};
  }
  const result: Result = {
    id: "contracts", ok: report.ok && code === 0, message: summary(report),
    ...(reportOffset === undefined ? { report } : { reportOffset }),
  };
  const timeout = report.diagnostics?.find(item => item.code === "TIMEOUT");
  if (timeout) {
    result.code = timeout.code;
    result.phase = timeout.phase;
    result.timeoutSeconds = timeout.timeoutSeconds;
    if (report.progress) result.progress = report.progress;
    if (!text) result.message = timeout.message + (report.progress?.group ? "\n" + progressText(report.progress) : "");
  }
  if (code === 2) result.inputError = true;
  return result;
}

/** Без сокращения и пути API возвращает весь отчёт. Файлом владеет вызывающий CLI. */
export async function check(root: string, options: ContractOptions, text = false, limits: Timeouts = {},
                            reportPath?: string, run: typeof runNode = runNode): Promise<Result> {
  const remaining = deadline("contracts", limits.contracts);
  if (!statSync(cli, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Не найден ${cli}. Проверьте SPEC_VALIDATION_HOME.`);
  }
  const { args, timeout } = contractCommand(root, options, limits);
  const bridge: ReportBridge = {
    format: text ? "text" : reportPath !== undefined ? "json" : undefined,
    overrides: options.overrides, fixtureRoot: options.fixtureRoot,
  };
  const bridgeEnv = bridge.format || bridge.fixtureRoot ? JSON.stringify(bridge) : undefined;
  const env = { SPEC_VALIDATION_PHASE_PROGRESS: "1", SPEC_VALIDATION_CHECKPOINTS: "1", SPEC_VALIDATION_BRIDGE: bridgeEnv };
  const observed = progress();
  let fd: number | undefined;
  try {
    if (reportPath !== undefined) fd = openSync(reportPath, "wx+", 0o600);
    const output = await run(args, { phase: "contracts", timeout, stdout: fd, env, stderrLine:observed.line });
    const result = readResult(output, observed.rest(output.stderr), fd, options.overrides, text);
    remaining();
    return result;
  } catch (error) {
    if (error instanceof TimedOut) {
      const failure: Result = error.result();
      observed.rest(error.stderr);
      const { active, latest } = observed;
      if (active) {
        failure.activePhase = active;
      }
      if (latest) failure.progress = latest;
      if (latest?.group) failure.message += "\n" + progressText(latest);
      else if (active) failure.message += ", текущая фаза — " + active;
      return failure;
    }
    const failure = reportPath !== undefined && error instanceof Error && "errno" in error
      ? new Error("Не удалось сформировать отчёт контрактов — " + error.message, { cause: error }) : error;
    const latest = observed.latest ?? (observed.active ? {phase:observed.active} : undefined);
    throw latest ? new ValidationInterrupted(failure, latest) : failure;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
