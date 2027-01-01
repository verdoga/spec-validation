/** Командный интерфейс независимых проверок спецификаций. */
import { createReadStream, statSync } from "node:fs";
import { join } from "node:path";
import type { Writable } from "node:stream";
import * as contracts from "./checks/contract-runner.mjs";
import { targetPath } from "./checks/files.mjs";
import {
  CliSyntaxError, formatOf, help, list, listSkips, parse, plan, type Config, type RunPlan, type Timeouts,
} from "./plan.mjs";
import { temporaryDirectory, TimedOut } from "./process.mjs";
import { failure, runIsolated } from "./runner.mjs";
import { contractSource } from "./runtime.mjs";
import { skipLines } from "./skips.mjs";
import { load } from "./suite.mjs";
import type { ValidationProgress } from "@spec-validation/contracts/src/validation-progress.mjs";

const { comparisonCommand, printComparison }: typeof import("@spec-validation/contracts/src/compare-cli.mjs") =
  await import(contractSource("compare-cli"));

export interface Result {
  id: string;
  ok: boolean;
  message: string;
  code?: string;
  phase?: string;
  timeoutSeconds?: number;
  activePhase?: string;
  progress?: ValidationProgress;
  inputError?: boolean;
  report?: { graphs?: unknown; [key: string]: unknown };
  /** Смещение начала JSON в файле контрактов. В итоговый результат не входит. */
  reportOffset?: number;
}

/** Вставляем полный отчёт без повторного разбора графов и с учётом скорости получателя. */
export async function writeResults(ok: boolean, results: readonly Result[], reportPath?: string,
                                   output: Writable = process.stdout, skipReasons: Record<string, string> = {}): Promise<void> {
  const write = (chunk: string | Buffer) => new Promise<void>((resolve, reject) => {
    output.write(chunk, error => error ? reject(error) : resolve());
  });
  const skipped = Object.keys(skipReasons);
  const header = skipped.length ? { ok, skipped, skipReasons } : { ok };
  if (!reportPath) return write(JSON.stringify({ ...header, results }, null, 2) + "\n");
  await write(JSON.stringify(header).slice(0, -1) + ',"results":[');
  for (const [index, { reportOffset, ...fields }] of results.entries()) {
    if (index) await write(",");
    const json = JSON.stringify(fields);
    if (reportOffset === undefined) await write(json);
    else {
      await write(json.slice(0, -1) + ',"report":');
      for await (const chunk of createReadStream(reportPath, { start: reportOffset })) await write(chunk);
      await write("}");
    }
  }
  await write("]}\n");
}

function print(item: Result): void {
  const out = item.ok ? process.stdout : process.stderr;
  out.write(`${item.ok ? "OK  " : "FAIL"} ${item.id} — ${item.message}\n`);
  if (item.report && "graphs" in item.report) {
    process.stdout.write(JSON.stringify(item.report.graphs) + "\n");
  }
}

async function execute(root: string, { checks, skipReasons }: RunPlan, text: boolean, limits: Timeouts): Promise<number> {
  const results: Result[] = [];
  if (text) for (const line of skipLines({ skipped: Object.keys(skipReasons), skipReasons })) console.log(line);
  let temp: ReturnType<typeof temporaryDirectory> | undefined;
  let reportPath: string | undefined;
  try {
    for (const check of checks) {
      let batch: Result[];
      try {
        if (check[0] === "contracts") {
          if (!text) {
            temp = temporaryDirectory();
            reportPath = join(temp.path, "contracts.json");
          }
          batch = [await contracts.check(root, check[1], text, limits, reportPath)];
        } else {
          batch = await runIsolated(root, check, limits[check[0]]);
        }
      } catch (error) {
        batch = [failure(check[0], error)];
      }
      for (const result of batch) {
        results.push(result);
        if (text) print(result);
      }
    }
    const ok = results.length > 0 && results.every(item => item.ok);
    if (!text) await writeResults(ok, results, reportPath, process.stdout, skipReasons);
    return results.some(item => item.inputError) ? 2 : ok ? 0 : 1;
  } finally {
    temp?.close();
  }
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  try {
    const comparison = comparisonCommand(argv);
    if (comparison) {
      await printComparison(comparison);
      return 0;
    }
    const args = parse(argv);
    if (args.help || args.list || args.listSkips) {
      console.log(args.help ? help() : args.listSkips ? listSkips(args.format) : list(args.format));
      return 0;
    }
    if (args.listStages || args.vocabulary) return await contracts.listStages(args.format, args.vocabulary);
    if (!args.root || !statSync(args.root, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error("Укажите существующий каталог проекта через --root");
    }
    const root = targetPath(process.cwd(), args.root);
    const config: Config = args.suite === undefined ? {} : await load(targetPath(root, args.suite), args.timeouts.schema);
    const run = plan(args, root, config);
    return execute(root, run, args.format === "text", { ...config.timeouts, ...args.timeouts });
  } catch (error) {
    const json = formatOf(argv) === "json" && !(error instanceof CliSyntaxError);
    if (error instanceof TimedOut) {
      if (json) await writeResults(false, [error.result()]);
      else print(error.result());
      return 1;
    }
    const message = error instanceof Error ? error.message : String(error);
    if (json) console.log(JSON.stringify({ ok: false, error: message }));
    else console.error(`Ошибка параметров — ${message}`);
    return 2;
  }
}
