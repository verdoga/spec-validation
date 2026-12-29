import { Worker } from "node:worker_threads";

// Вывод кода проекта отделён от канала отчёта на всё время жизни потока.
// Не меняем console и process.stdout приложения, вызвавшего API.
export function startWorker(script: URL, workerData: unknown) {
  const worker = new Worker(script, {
    workerData, stdout:true,
    // При вызове API из node --input-type=module --eval этот флаг неприменим к файлу.
    execArgv: process.execArgv.some(arg => /^--input-type(=|$)/.test(arg)) ? [] : undefined,
  });
  worker.stdout.pipe(process.stderr, {end:false});
  return worker;
}

// После итогового сообщения родитель сразу вызывает terminate(). Вывод
// worker асинхронный, поэтому ждём приёма всех уже записанных строк.
export async function flushWorkerOutput() {
  await Promise.all([process.stdout, process.stderr].map(stream =>
    new Promise<void>((resolve, reject) => stream.write("", error => error ? reject(error) : resolve()))));
}
