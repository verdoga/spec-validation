import { once } from "node:events";
import { parentPort, workerData } from "node:worker_threads";
import { InputError, runValidation } from "./index.mjs";
import { renderReport } from "./cli-report.mjs";
import { reportTypes } from "./report-transfer.mjs";
import type { ValidationReport } from "./validation-report.mjs";
import type { ParentMessage, WorkerMessage, WorkerRequest } from "./worker-protocol.mjs";

if (!parentPort) throw new Error("Для проверки нужен родительский поток");
const port = parentPort;
const {options, format, sequence}: WorkerRequest = workerData;
const send = (message: WorkerMessage) => port.postMessage(message);

function phase(name?: string, failed = false): WorkerMessage {
  const at = performance.now();
  const id = Atomics.add(sequence, 0, 1) + 1;
  return {type:"phase", phase:name, at, id, failed};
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
    return await runValidation(options, {
      phase: name => send(phase(name)),
      async beforeCommit() {
        if (await request({type:"cacheCommit"}) !== "commit") throw new Error("Нет разрешения на изменение кеша");
      },
      async requestTemporary() {
        const file = await request({type:"cacheTemporary"});
        if (typeof file === "string") throw new Error("Не получен временный файл кеша");
        return file;
      },
    });
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

const report = await validate();
if (await request(phase(undefined, report instanceof Error)) !== "ready") {
  throw new Error("Нет разрешения на выдачу отчёта");
}
if (report instanceof Error) {
  send({type:"failure", input:report instanceof InputError, message:report.message});
} else if (format) {
  // CLI передаёт даже большой отчёт потоком с обратным давлением. Только
  // вызывающей JS-программе нужен сам объект результата.
  await renderReport(report, format);
  // console.log и console.error в Worker пишут асинхронно. Не завершаем
  // поток, пока родитель не принял и последние строки текстового отчёта.
  if (format === "text") {
    await Promise.all([process.stdout, process.stderr].map(stream =>
      new Promise<void>((resolve, reject) => stream.write("", e => e ? reject(e) : resolve()))));
  }
  send({type:"result", report:{ok:report.ok, rendered:true}});
} else {
  send({type:"result", report, types:reportTypes(report)});
}
