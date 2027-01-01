import { closeSync } from "node:fs";
import { startWorker } from "./start-worker.mjs";
import { analysisSettings, cacheOptions, copyValidationOptions, InputError, type ValidationOptions } from "./pipeline-options.mjs";
import { createTemporary, discardTemporary, type TemporaryFile } from "./prepared-cache.mjs";
import { graphPlan, timeoutAliases, timeoutPhaseNames } from "./stages.mjs";
import { restoreTypes } from "./report-transfer.mjs";
import { restoreBoundaryRecords } from "./boundary-records.mjs";
import { skipNames, validationMode } from "./skip-plan.mjs";
import { recordSkips, type RenderedReport, type ReportFormat, type ValidationReport } from "./validation-report.mjs";
import { summarizeValidation } from "./validation-summary.mjs";
import { selectedSections } from "./validation-omissions.mjs";
import { designFields } from "./quality.mjs";
import type { ParentMessage, WorkerMessage, WorkerRequest } from "./worker-protocol.mjs";

type Limits = Record<string, number>;
type Progress = (phase: string) => void;
interface Deadline {
  phase: string;
  expires: number;
}

// setTimeout в Node принимает задержку не более 2^31 - 1 миллисекунд.
const maxSeconds = 2147483;
const aliases: Record<string, readonly string[]> = timeoutAliases;
const names = new Set<string>(timeoutPhaseNames);
export { timeoutPhases } from "./stages.mjs";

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

function timeoutReport(options: ValidationOptions, phase: string, timeoutSeconds: number,
    completedPhases: ReadonlySet<string>, {focus, limits}: ReturnType<typeof analysisSettings>): ValidationReport {
  const {stage, skip, requireFormalization} = validationMode(options);
  const message = "Этап " + stage + ", фаза " + phase + " — превышено время проверки (" + timeoutSeconds + " с)";
  const selected = selectedSections(stage, requireFormalization);
  const completed = new Set<string>();
  for (const key of completedPhases) {
    completed.add(key);
    for (const section of aliases[key] ?? []) completed.add(section);
    if (key === "cache" && options.prepared) {
      completed.add("compile");
      if (!focus && phase !== "check") completed.add("check");
    }
  }
  const skipped = (key: string, scenario = false) => ({status:"not-evaluated", reason:!selected.has(key) ? "stage"
    : scenario && options.specOnly ? "spec-only" : completed.has(key) ? "report-unavailable" : "timeout"} as const);
  const report: ValidationReport = {
    ok:false, stage, strong:stage === "strong",
    diagnostics:[{severity:"error", code:"TIMEOUT", stage, phase, timeoutSeconds, message}],
    metrics:{}, entries:[], features:[], scenarios:[],
    coverage:skipped("coverage", true), sensitivity:skipped("sensitivity", true), mutations:skipped("mutations", true),
    ...(focus && {requestedFocus:focus}), ...(limits && {limits}),
  };
  for (const key of designFields) if (selected.has(key)) report[key] = skipped(key, key === "minimize");
  if (selected.has("priorities")) report.priorities = skipped("priorities");
  recordSkips(report, skip);
  report.summary = summarizeValidation(report, {blocker:"timeout", completed, requireFormalization, specOnly:options.specOnly});
  return report;
}

const asError = (error: unknown) => error instanceof Error ? error : new Error(String(error));

/** Один поток на весь запуск. Графы и промежуточные данные остаются в нём. */
export function runTimed(options: ValidationOptions, limits?: Limits, format?: undefined,
  progress?: Progress): Promise<ValidationReport>;
export function runTimed(options: ValidationOptions, limits: Limits | undefined, format: ReportFormat,
  progress?: Progress): Promise<ValidationReport | RenderedReport>;
export function runTimed(input: ValidationOptions, limits: Limits = {}, format?: ReportFormat,
  progress?: Progress): Promise<ValidationReport | RenderedReport> {
  const options = copyValidationOptions(input);
  const cache = cacheOptions(options);
  const settings = analysisSettings(options);
  const {prepare} = cache;
  const sequence = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const workerOptions: ValidationOptions = {...options, ...cache, limits:settings.limits, timeouts:undefined};
  const workerData: WorkerRequest = {options:workerOptions, format, sequence};
  const worker = startWorker(new URL("./validation-worker.mjs", import.meta.url), workerData);
  const reply = (message: ParentMessage) => worker.postMessage(message);
  return new Promise((resolve, reject) => {
    const remaining = new Map<string, number>();
    const completed = new Set<string>();
    let previous: string | undefined;
    let active: Deadline | undefined, timer: NodeJS.Timeout | undefined;
    let result: ValidationReport | RenderedReport | undefined, failure: Error | undefined;
    let temporary: TemporaryFile | undefined, writing = false;
    function fail(error: unknown) {
      failure ??= asError(error);
      void worker.terminate();
    }
    function expire(phase: string) {
      result = timeoutReport(workerOptions, phase, limits[phase], completed, settings);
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
        if (previous && !message.failed) completed.add(previous);
        previous = phase;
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
          if (message.types) {
            restoreTypes(message.types);
            const { boundaries } = message.report;
            if (message.boundaryArchives && boundaries && "points" in boundaries) {
              restoreBoundaryRecords(boundaries, message.boundaryArchives);
            }
          }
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
