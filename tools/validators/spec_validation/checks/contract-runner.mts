import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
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

function progress(stderr: string) {
  const prefix = "SPEC_VALIDATION_PHASE=";
  let active: string | undefined;
  const errors = [];
  for (const line of stderr.split(/\r?\n/)) {
    if (!line.startsWith(prefix)) errors.push(line);
    else {
      const phase = line.slice(prefix.length);
      if (phase === "report" || isContractPhase(phase)) active = phase;
    }
  }
  return { active, errors: errors.join("\n").trim() };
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

function readResult(output: Awaited<ReturnType<typeof runNode>>, fd?: number, overrides?: string[], text = false): Result {
  const { code, stdout, stderr } = output;
  const { errors } = progress(stderr);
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
  if (overrides?.length) report.overrides = overrides;
  const result: Result = {
    id: "contracts", ok: report.ok && code === 0, message: summary(report),
    ...(reportOffset === undefined ? { report } : { reportOffset }),
  };
  const timeout = report.diagnostics?.find(item => item.code === "TIMEOUT");
  if (timeout) {
    result.code = timeout.code;
    result.phase = timeout.phase;
    result.timeoutSeconds = timeout.timeoutSeconds;
    if (!text) result.message = timeout.message;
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
  const bridge = text || reportPath !== undefined
    ? JSON.stringify({ format: text ? "text" : "json", overrides: options.overrides }) : undefined;
  const env = { SPEC_VALIDATION_PHASE_PROGRESS: "1", SPEC_VALIDATION_BRIDGE: bridge };
  let fd: number | undefined;
  try {
    if (reportPath !== undefined) fd = openSync(reportPath, "wx+", 0o600);
    const output = await run(args, { phase: "contracts", timeout, stdout: fd, env });
    const result = readResult(output, fd, options.overrides, text);
    remaining();
    return result;
  } catch (error) {
    if (error instanceof TimedOut) {
      const failure: Result = error.result();
      const { active } = progress(error.stderr);
      if (active) {
        failure.activePhase = active;
        failure.message += ", текущая фаза — " + active;
      }
      return failure;
    }
    if (reportPath !== undefined && error instanceof Error && "errno" in error) {
      throw new Error("Не удалось сформировать отчёт контрактов — " + error.message, { cause: error });
    }
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
