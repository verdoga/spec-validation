import { closeSync } from "node:fs";
import { resolve as absolute } from "node:path";
import { startWorker } from "./start-worker.mjs";
import { fullStages, InputError, type ValidationOptions } from "./pipeline-options.mjs";
import { createTemporary, discardTemporary, type TemporaryFile } from "./prepared-cache.mjs";
import { graphPlan, graphStages, traceAnalysisStages } from "./stages.mjs";
import { restoreTypes } from "./report-transfer.mjs";
import { skipNames, validationMode } from "./skip-plan.mjs";
import { recordSkips, type RenderedReport, type ReportFormat, type ValidationReport } from "./validation-report.mjs";
import type { ParentMessage, WorkerMessage, WorkerRequest } from "./worker-protocol.mjs";

type Limits = Record<string, number>;
type Progress = (phase: string) => void;
interface Deadline {
  phase: string;
  expires: number;
}

// setTimeout в Node принимает задержку не более 2^31 - 1 миллисекунд.
const maxSeconds = 2147483;
const aliases: Record<string, readonly string[]> = {
  graphs: graphStages,
  scenarios: ["gherkin", "coverage"],
  exploration: ["reachability", "counterexamples"],
};
export const timeoutPhases = ["input", "cache", "compile", "check", "graphs", "formalization",
  "scenarios", "sensitivity", "mutations", ...traceAnalysisStages, "boundaries", "termination", "exploration",
  "impact", "complexity", "minimize", "quality"];
const names = new Set([...timeoutPhases, ...Object.values(aliases).flat()]);

export function parseTimeouts(values?: readonly string[]): Limits | undefined {
  if (!values) return;
  const timeouts: Limits = Object.create(null);
  for (const value of values) {
    const pair = /^([a-z]+)=([0-9]+)$/.exec(value);
    if (!pair || Object.hasOwn(timeouts, pair[1])) {
      throw new InputError("Неверный или повторный параметр --timeout " + value);
    }
    timeouts[pair[1]] = Number(pair[2]);
  }
  return timeouts;
}

export function phaseLimits(options: ValidationOptions): Limits | undefined {
  const {timeouts} = options;
  if (timeouts === undefined) return;
  if (!timeouts || typeof timeouts !== "object" || Array.isArray(timeouts) ||
      ![null, Object.prototype].includes(Object.getPrototypeOf(timeouts)) || !Object.keys(timeouts).length) {
    throw new InputError("Параметр timeouts должен быть непустым объектом");
  }
  const limits: Limits = Object.create(null);
  for (const [name, seconds] of Object.entries(timeouts)) {
    if (!names.has(name)) throw new InputError("Неизвестная фаза --timeout " + name);
    if (!Number.isInteger(seconds) || seconds < 0 || seconds > maxSeconds) {
      throw new InputError("Для --timeout " + name + " задайте целое число секунд от 0 до " + maxSeconds);
    }
    if (seconds) limits[name] = seconds;
  }
  const {stage, requireFormalization, skip:plan} = validationMode(options);
  for (const key of skipNames) if (plan[key]) delete limits[key];
  if (plan.reachability && plan.counterexamples) delete limits.exploration;
  for (const [phase, group] of Object.entries(aliases)) {
    // При одном лишь разборе Gherkin фаза scenarios вообще не запускается.
    if (phase === "scenarios" && plan.scenarios) continue;
    // Общая работа имеет один срок. Не учитываем отключённые лимиты
    // и проекции, которые не строятся в данном режиме.
    const selected = phase === "graphs" ? graphPlan(stage, requireFormalization).projection : stage;
    const single = phase === "scenarios" ? selected === "gherkin" : selected !== undefined && group.includes(selected);
    for (const key of group) {
      if (single && key !== selected) continue;
      if (limits[key]) limits[phase] = Math.min(limits[phase] ?? Infinity, limits[key]);
    }
    for (const key of group) delete limits[key];
  }
  if (Object.keys(limits).length) return limits;
}

function timeoutReport(options: ValidationOptions, phase: string, timeoutSeconds: number): ValidationReport {
  const {stage, skip} = validationMode(options);
  const message = "Этап " + stage + ", фаза " + phase + " — превышено время проверки (" + timeoutSeconds + " с)";
  const skipped = {status:"not-evaluated", reason:"timeout"} as const;
  const report: ValidationReport = {
    ok:false, stage, strong:stage === "strong",
    diagnostics:[{severity:"error", code:"TIMEOUT", stage, phase, timeoutSeconds, message}],
    metrics:{}, entries:[], features:[], scenarios:[],
    coverage:skipped, sensitivity:skipped, mutations:skipped,
  };
  for (const key of traceAnalysisStages) {
    if (stage === key || fullStages.some(name => stage === name)) report[key] = skipped;
  }
  recordSkips(report, skip);
  return report;
}

const asError = (error: unknown) => error instanceof Error ? error : new Error(String(error));

/** Один поток на весь запуск. Графы и промежуточные данные остаются в нём. */
export function runTimed(options: ValidationOptions, limits?: Limits, format?: undefined,
  progress?: Progress): Promise<ValidationReport>;
export function runTimed(options: ValidationOptions, limits: Limits | undefined, format: ReportFormat,
  progress?: Progress): Promise<ValidationReport | RenderedReport>;
export function runTimed(options: ValidationOptions, limits: Limits = {}, format?: ReportFormat,
  progress?: Progress): Promise<ValidationReport | RenderedReport> {
  const prepare = typeof options.prepare === "string" && options.prepare.trim()
    ? absolute(options.prepare) : options.prepare;
  const sequence = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const workerData: WorkerRequest = {options:{...options, prepare, timeouts:undefined}, format, sequence};
  const worker = startWorker(new URL("./validation-worker.mjs", import.meta.url), workerData);
  const reply = (message: ParentMessage) => worker.postMessage(message);
  return new Promise((resolve, reject) => {
    const remaining = new Map<string, number>();
    let active: Deadline | undefined, timer: NodeJS.Timeout | undefined;
    let result: ValidationReport | RenderedReport | undefined, failure: Error | undefined;
    let temporary: TemporaryFile | undefined, writing = false;
    function fail(error: unknown) {
      failure ??= asError(error);
      void worker.terminate();
    }
    function expire(phase: string) {
      result = timeoutReport(options, phase, limits[phase]);
      void worker.terminate();
    }
    function watch(id: number) {
      // Успешно законченная фаза может уже стоять в очереди сообщений,
      // пока главный поток занят. Её длительность проверим по меткам worker.
      if (!active || result || failure || Atomics.load(sequence, 0) !== id) return;
      const delay = active.expires - performance.now();
      if (delay <= 0) expire(active.phase);
      else timer = setTimeout(watch, Math.ceil(delay), id);
    }
    function receive(message: WorkerMessage) {
      if (result || failure) return;
      if (message.type === "cacheTemporary" && prepare && !temporary) {
        // В одном процессе дескриптор доступен обоим потокам. Если рабочий
        // поток остановится даже до ответа, имя и inode уже у родителя.
        temporary = createTemporary(prepare);
        reply(temporary);
      } else if (message.type === "cacheCommit") {
        // Родитель мог ещё обрабатывать просроченную компиляцию. Проверяем
        // сроки до необратимого link/unlink, после решения таймер отключён.
        if (active && performance.now() >= active.expires) return expire(active.phase);
        clearTimeout(timer);
        active = undefined;
        reply("commit");
      } else if (message.type === "phase") {
        clearTimeout(timer);
        const {phase, at, id} = message;
        if (active) {
          if (at >= active.expires) return expire(active.phase);
          // Проверка исходников и запись кеша расходуют один общий лимит.
          remaining.set(active.phase, active.expires - at);
        }
        if (!message.failed && (phase || format)) progress?.(phase ?? "report");
        active = phase && limits[phase]
          ? {phase, expires:at + (remaining.get(phase) ?? limits[phase] * 1000)}
          : undefined;
        if (active) watch(id);
        if (!phase) {
          // Разрешаем запись только после проверки последнего срока.
          writing = format === "json" && !message.failed;
          reply("ready");
        }
      } else if (message.type === "output" && format) {
        process.stdout.write(message.chunk, error => {
          if (error) return fail(error);
          reply("written");
        });
      } else if (message.type === "failure" || message.type === "result") {
        if (message.type === "failure") {
          failure = message.input ? new InputError(message.message) : new Error(message.message);
        } else {
          if (message.types) restoreTypes(message.types);
          result = message.report;
        }
        void worker.terminate();
      }
    }
    if (format) process.stdout.on("error", fail);
    worker.on("message", (message: WorkerMessage) => {
      try { receive(message); }
      catch (error) { fail(error); }
    });
    worker.on("error", error => { failure ??= asError(error); });
    worker.on("exit", async code => {
      if (format) process.stdout.off("error", fail);
      clearTimeout(timer);
      // terminate() прерывает и finally внутри потока. После остановки
      // удаляем только удостоверенный временный файл незавершённой записи.
      if (temporary) {
        try {
          try { if (!result?.ok) await discardTemporary(temporary, prepare); }
          finally { closeSync(temporary.fd); }
        } catch (error) { failure ??= asError(error); }
      }
      if (result) return resolve(result);
      const error = failure ?? new Error("Поток проверки завершился без отчёта, код " + code);
      if (writing) Object.assign(error, {writing:true});
      reject(error);
    });
  });
}
