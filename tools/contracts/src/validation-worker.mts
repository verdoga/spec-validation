import { once } from "node:events";
import { Writable } from "node:stream";
import { finished } from "node:stream/promises";
import { parentPort, workerData } from "node:worker_threads";
import { InputError, runValidation } from "./index.mjs";
import { renderReport } from "./cli-report.mjs";
import { reportTypes } from "./report-transfer.mjs";
import { transferBoundaryRecords } from "./boundary-records.mjs";
import { flushWorkerOutput } from "./start-worker.mjs";
import type { ValidationProgress } from "./validation-progress.mjs";
import type { ValidationReport } from "./validation-report.mjs";
import { validationWorker, type ParentMessage, type WorkerMessage, type WorkerRequest } from "./worker-protocol.mjs";

if (!parentPort) throw new Error("Для проверки нужен родительский поток");
const port = parentPort;
const {options, format, sequence}: WorkerRequest = workerData;
const send = (message: WorkerMessage) => port.postMessage(message);
let phaseId = 0;

function phase(name?: string, failed = false): WorkerMessage {
  const at = performance.now();
  phaseId = Atomics.add(sequence, 0, 1) + 1;
  return {type:"phase", phase:name, at, id:phaseId, failed};
}

// Подписываемся до отправки запроса. Одновременно ожидаем только один ответ.
async function request(message: WorkerMessage): Promise<ParentMessage> {
  const response = once(port, "message");
  send(message);
  const [value] = await response;
  return value;
}

async function validate(): Promise<ValidationReport | Error> {
  try {
    const hooks = {
      [validationWorker]: true,
      phase: (name: string) => send(phase(name)),
      progress(snapshot: ValidationProgress) {
        // При занятом родителе очередь содержит до 16 снимков на запуск.
        if (!snapshot.group) return;
        if (Atomics.add(sequence, 1, 1) >= 16) {
          Atomics.sub(sequence, 1, 1);
          return;
        }
        send({type:"progress", id:phaseId, snapshot});
      },
      async beforeCommit() {
        if (await request({type:"cacheCommit"}) !== "commit") throw new Error("Нет разрешения на изменение кеша");
      },
      async requestTemporary() {
        const file = await request({type:"cacheTemporary"});
        if (typeof file === "string") throw new Error("Не получен временный файл кеша");
        return file;
      },
    };
    return await runValidation(options, hooks);
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

const report = await validate();
if (await request(phase(undefined, report instanceof Error)) !== "ready") {
  throw new Error("Нет разрешения на выдачу отчёта");
}
let result: WorkerMessage;
let buffers: ArrayBuffer[] = [];
if (report instanceof Error) {
  result = {type:"failure", input:report instanceof InputError, message:report.message};
} else if (format) {
  // stdout занят кодом проекта. Родитель принимает по одной части отчёта
  // и даёт продолжить только после завершения записи в собственный stdout.
  const output = new Writable({
    write(chunk, encoding, done) {
      request({type:"output", chunk}).then(reply =>
        done(reply === "written" ? undefined : new Error("Нет подтверждения записи отчёта")), done);
    },
  });
  await renderReport(report, format, output);
  if (format === "text") await finished(output.end());
  result = {type:"result", report:{ok:report.ok, rendered:true}};
} else {
  const packed = transferBoundaryRecords(report.boundaries && "points" in report.boundaries ? report.boundaries : undefined);
  const wire = packed ? {...report, boundaries:packed.report} : report;
  if (packed) buffers = packed.buffers;
  result = {type:"result", report:wire, types:reportTypes(wire), boundaryArchives:packed?.archives};
}
await flushWorkerOutput();
port.postMessage(result, buffers);
