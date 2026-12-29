import { closeSync } from "node:fs";
import { resolve as absolute } from "node:path";
import { Worker } from "node:worker_threads";
import { defaultStage, InputError } from "./pipeline-options.mjs";
import { createTemporary, discardTemporary } from "./prepared-cache.mjs";
import { graphStages } from "./stages.mjs";
import { restoreTypes } from "./report-transfer.mjs";

// setTimeout в Node принимает задержку не более 2^31 - 1 миллисекунд.
const maxSeconds = 2147483;
const aliases = {
  graphs: graphStages,
  scenarios: ["gherkin", "coverage"],
  exploration: ["reachability", "counterexamples"],
};
export const timeoutPhases = ["input", "cache", "compile", "check", "graphs", "formalization",
  "scenarios", "sensitivity", "mutations", "boundaries", "termination", "exploration",
  "impact", "complexity", "minimize", "quality"];
const names = new Set([...timeoutPhases, ...Object.values(aliases).flat()]);

export function parseTimeouts(values) {
  if (!values) return;
  const timeouts = Object.create(null);
  for (const value of values) {
    const pair = /^([a-z]+)=([0-9]+)$/.exec(value);
    if (!pair || Object.hasOwn(timeouts, pair[1])) {
      throw new InputError("Неверный или повторный параметр --timeout " + value);
    }
    timeouts[pair[1]] = Number(pair[2]);
  }
  return timeouts;
}

export function phaseLimits({timeouts, stage}) {
  if (timeouts === undefined) return;
  if (!timeouts || typeof timeouts !== "object" || Array.isArray(timeouts) ||
      ![null, Object.prototype].includes(Object.getPrototypeOf(timeouts)) || !Object.keys(timeouts).length) {
    throw new InputError("Параметр timeouts должен быть непустым объектом");
  }
  const limits = Object.create(null);
  for (const [name, seconds] of Object.entries(timeouts)) {
    if (!names.has(name)) throw new InputError("Неизвестная фаза --timeout " + name);
    if (!Number.isInteger(seconds) || seconds < 0 || seconds > maxSeconds) {
      throw new InputError("Для --timeout " + name + " задайте целое число секунд от 0 до " + maxSeconds);
    }
    if (seconds) limits[name] = seconds;
  }
  for (const [phase, group] of Object.entries(aliases)) {
    // Общая работа имеет один срок. Не учитываем отключённые лимиты
    // и проекции, которые не строятся в данном режиме.
    const single = phase === "scenarios" ? stage === "gherkin" : group.includes(stage);
    for (const key of group) {
      if (single && key !== stage) continue;
      if (limits[key]) limits[phase] = Math.min(limits[phase] ?? Infinity, limits[key]);
    }
    for (const key of group) delete limits[key];
  }
  if (Object.keys(limits).length) return limits;
}

function timeoutReport(options, phase, timeoutSeconds) {
  const strong = options.strong || options.stage === "strong";
  const stage = strong ? "strong" : options.stage ?? defaultStage(options);
  const message = "Этап " + stage + ", фаза " + phase + " — превышено время проверки (" + timeoutSeconds + " с)";
  const skipped = {status:"not-evaluated", reason:"timeout"};
  return {
    ok:false, stage, strong,
    diagnostics:[{severity:"error", code:"TIMEOUT", stage, phase, timeoutSeconds, message}],
    metrics:{}, entries:[], features:[], scenarios:[],
    coverage:skipped, sensitivity:skipped, mutations:skipped,
  };
}

/** Один поток на весь запуск. Графы и промежуточные данные остаются в нём. */
export function runTimed(options, limits = {}, format, progress) {
  const prepare = typeof options.prepare === "string" && options.prepare.trim()
    ? absolute(options.prepare) : options.prepare;
  const sequence = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const worker = new Worker(new URL("./validation-worker.mjs", import.meta.url), {
    workerData:{options:{...options, prepare, timeouts:undefined}, format, sequence},
    // При вызове API из node --input-type=module --eval этот флаг неприменим к файлу.
    execArgv: process.execArgv.some(arg => /^--input-type(=|$)/.test(arg)) ? [] : undefined,
  });
  return new Promise((resolve, reject) => {
    const remaining = new Map();
    let active, deadline, timer, result, failure, temporary, writing = false;
    function expire() {
      result = timeoutReport(options, active, limits[active]);
      worker.terminate();
    }
    function watch(id) {
      // Успешно законченная фаза может уже стоять в очереди сообщений,
      // пока главный поток занят. Её длительность проверим по меткам worker.
      if (Atomics.load(sequence, 0) !== id) return;
      const delay = deadline - performance.now();
      if (delay <= 0) expire();
      else timer = setTimeout(watch, Math.ceil(delay), id);
    }
    function receive(message) {
      if (result || failure) return;
      if (message.type === "cacheTemporary" && prepare && !temporary) {
        // В одном процессе дескриптор доступен обоим потокам. Если рабочий
        // поток остановится даже до ответа, имя и inode уже у родителя.
        temporary = createTemporary(prepare);
        worker.postMessage(temporary);
      } else if (message.type === "cacheCommit") {
        // Родитель мог ещё обрабатывать просроченную компиляцию. Проверяем
        // сроки до необратимого link/unlink, после решения таймер отключён.
        if (active && performance.now() >= deadline) return expire();
        clearTimeout(timer);
        active = undefined;
        worker.postMessage("commit");
      } else if (message.type === "phase") {
        clearTimeout(timer);
        const {phase, at, id} = message;
        if (active) {
          if (at >= deadline) return expire();
          // Проверка исходников и запись кеша расходуют один общий лимит.
          remaining.set(active, deadline - at);
        }
        if (!message.failed && (phase || format)) progress?.(phase ?? "report");
        active = limits[phase] ? phase : undefined;
        if (active) {
          deadline = at + (remaining.get(active) ?? limits[active] * 1000);
          watch(id);
        }
        if (!phase) {
          // Разрешаем запись только после проверки последнего срока.
          writing = format === "json" && !message.failed;
          worker.postMessage("ready");
        }
      } else if (message.type === "failure" || message.type === "result") {
        if (message.type === "failure") {
          failure = message.input ? new InputError(message.message) : new Error(message.message);
        } else {
          if (message.types) restoreTypes(message.types);
          result = message.report;
        }
        worker.terminate();
      }
    }
    worker.on("message", message => {
      try { receive(message); }
      catch (error) {
        failure = error;
        worker.terminate();
      }
    });
    worker.on("error", error => { failure ??= error; });
    worker.on("exit", async code => {
      clearTimeout(timer);
      // terminate() прерывает и finally внутри потока. После остановки
      // удаляем только удостоверенный временный файл незавершённой записи.
      if (temporary) {
        try {
          if (!result?.ok) await discardTemporary(temporary, prepare);
        } catch (error) { failure ??= error; }
        finally { closeSync(temporary.fd); }
      }
      if (result) return resolve(result);
      const error = failure ?? new Error("Поток проверки завершился без отчёта, код " + code);
      if (writing) error.writing = true;
      reject(error);
    });
  });
}
