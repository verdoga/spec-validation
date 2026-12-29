import { parentPort, workerData } from "node:worker_threads";
import { compileInWorker, type CompileOptions } from "./compiler.mjs";
import { reportTypes } from "./report-transfer.mjs";
import { flushWorkerOutput } from "./start-worker.mjs";

if (!parentPort) throw new Error("Для компиляции нужен родительский поток");
const options: CompileOptions = workerData;
const ir = await compileInWorker(options);
const model = {...ir, structural:ir.structural.export()};
const inputs = options.prepare ? (await import("./prepared-cache.mjs")).importsOf(ir) : undefined;
const result = {model, types:reportTypes(model), inputs};
export type Compilation = typeof result;
await flushWorkerOutput();
parentPort.postMessage(result);
