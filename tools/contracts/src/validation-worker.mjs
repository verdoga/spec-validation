import { once } from "node:events";
import { parentPort, workerData } from "node:worker_threads";
import { InputError, runValidation } from "./index.mjs";
import { renderReport } from "./cli-report.mjs";
import { reportTypes } from "./report-transfer.mjs";

const {options, format, sequence} = workerData;
function phase(name, failed = false) {
  const at = performance.now();
  const id = Atomics.add(sequence, 0, 1) + 1;
  parentPort.postMessage({type:"phase", phase:name, at, id, failed});
}

async function request(type) {
  const response = once(parentPort, "message");
  parentPort.postMessage({type});
  const [value] = await response;
  return value;
}

let report, failure;
try {
  report = await runValidation(options, {phase, beforeCommit:() => request("cacheCommit"),
    requestTemporary:() => request("cacheTemporary")});
} catch (error) {
  failure = error;
}
const ready = once(parentPort, "message");
phase(undefined, !!failure);
await ready;
if (failure) {
  parentPort.postMessage({type:"failure", input:failure instanceof InputError, message:failure.message});
} else {
  // CLI передаёт даже большой отчёт потоком с обратным давлением. Только
  // вызывающей JS-программе нужен сам объект результата.
  if (format) {
    await renderReport(report, format);
    // console.log и console.error в Worker пишут асинхронно. Не завершаем
    // поток, пока родитель не принял и последние строки текстового отчёта.
    if (format === "text") {
      await Promise.all([process.stdout, process.stderr].map(stream =>
        new Promise((resolve, reject) => stream.write("", e => e ? reject(e) : resolve()))));
    }
    report = {ok:report.ok, rendered:true};
  }
  parentPort.postMessage({type:"result", report, types:format ? undefined : reportTypes(report)});
}
