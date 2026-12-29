import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { setEnvironmentData } from "node:worker_threads";
import { InputError, runValidation } from "@spec-validation/contracts";
import { isNumeric } from "../src/exact.mjs";
import { parseTimeouts, phaseLimits, timeoutPhases } from "../src/timeouts.mjs";

const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
const example = name => fileURLToPath(new URL("../examples/" + name, import.meta.url));
const approval = example("approval");

function command(root, args, status, env = {}) {
  const result = spawnSync(process.execPath, [cli, "--root", root, ...args],
    {encoding:"utf8", timeout:20000, env:{...process.env, ...env}});
  assert.equal(result.status, status, String(result.error ?? result.stderr) + result.stdout.slice(0, 500));
  return result;
}

async function project(t, source, js) {
  const root = await mkdtemp(join(tmpdir(), "contracts-timeout-"));
  t.after(() => rm(root, {recursive:true, force:true}));
  await writeFile(join(root, "main.tsp"), source);
  if (js) await writeFile(join(root, "delay.js"), js);
  return root;
}

function timeout(report, stage, phase) {
  assert.equal(report.stage, stage);
  assert.equal(report.strong, stage === "strong");
  assert.equal(report.ok, false);
  assert.equal(report.diagnostics.length, 1);
  const [{message, ...diagnostic}] = report.diagnostics;
  assert.deepEqual(diagnostic, {severity:"error", code:"TIMEOUT", stage, phase, timeoutSeconds:1});
  assert.ok(message.includes(phase) && message.includes("1 с"), message);
  assert.equal(report.coverage.status, "not-evaluated");
}

test("секунды, имена, повторы и совместные фазы проверяются до запуска", async () => {
  for (const value of ["", "all=5", "contracts=1", "compile", "compile=", "compile= 1", "compile=-1",
    "compile=0.5", "compile=+1", "compile=1e2", "compile=2147484", "compile=1=2", "constructor=1"]) {
    assert.throws(() => phaseLimits({timeouts:parseTimeouts([value])}), InputError, value);
  }
  for (const timeouts of [{}, null, [], "input=5", {unknown:1}, {compile:true}, {compile:"5"},
    {input:1.5}, {check:Infinity}, {graphs:-1}, {quality:2147484}]) {
    await assert.rejects(runValidation({root:approval, timeouts}), InputError);
  }
  const bad = command(approval, ["--format=json", "--timeout", "compile=0", "--timeout=compile=1"], 2);
  assert.equal(JSON.parse(bad.stdout).diagnostics[0].code, "INPUT");
  assert.equal(phaseLimits({timeouts:{compile:0, graphs:0}}), undefined);
  const timeouts = parseTimeouts(["compile=2147483", "exploration=30", "reachability=10",
    "counterexamples=20", "scenarios=0", "gherkin=5", "coverage=2", "data=6", "structural=4", "graphs=9"]);
  assert.deepEqual({...phaseLimits({timeouts})}, {compile:2147483, exploration:10, scenarios:2, graphs:4});
  assert.equal(phaseLimits({timeouts, stage:"counterexamples"}).exploration, 20);
  assert.equal(phaseLimits({timeouts, stage:"data"}).graphs, 6);
  assert.equal(phaseLimits({timeouts, stage:"behavior"}).graphs, 9);
  assert.equal(phaseLimits({timeouts, stage:"gherkin"}).scenarios, 5);
});

test("таймеры не меняют strong, графы, потоковый JSON и отметки фаз для Python", async () => {
  const args = ["--format=json", "--strong", "--graphs"];
  const env = {SPEC_VALIDATION_PHASE_PROGRESS:"1"};
  const direct = command(approval, args, 0, env);
  const timed = command(approval, [...args, "--timeout", "compile=30", "--timeout=exploration=30"], 0, env);
  assert.ok(timed.stdout.length > 65536);
  assert.equal(timed.stdout, direct.stdout);
  assert.equal(timed.stderr, direct.stderr);
  const phases = timed.stderr.trim().split("\n").map(line => line.replace(/^SPEC_VALIDATION_PHASE=/, ""));
  assert.deepEqual(phases, [...timeoutPhases.filter(phase => !["cache", "graphs"].includes(phase)), "graphs", "report"]);
  const result = JSON.parse(timed.stdout);
  assert.ok(result.mutations.budget > 1000);
  assert.deepEqual(Object.keys(result.graphs), ["structural", "data", "behavior", "scenarios"]);
  await assert.rejects(runValidation({root:approval, strong:true, depth:1, timeouts:{compile:5}}),
    error => error instanceof InputError && error.message.includes("strong"));
});

test("передача отчёта в API сохраняет точные числа, типы данных и графы", async t => {
  const numbers = await project(t, "@minValue(18446744073709551614) scalar Id extends uint64; op ping(n:Id):void;");
  for (const root of [numbers, example("dispatch")]) {
    const opts = {root, graphs:true};
    const result = await runValidation({...opts, timeouts:{compile:30, graphs:30}});
    assert.equal(result.ok, true);
    assert.deepEqual(result, await runValidation(opts));
    if (root === numbers) assert.ok(isNumeric(result.boundaries.points[0].threshold));
  }
  const text = ["--stage", "mutations", "--format=text"];
  const direct = command(approval, text, 0);
  const timed = command(approval, [...text, "--timeout", "mutations=30"], 0);
  assert.equal(timed.stdout, direct.stdout);
  assert.equal(timed.stderr, "");
});

const source = 'import "./delay.js";\nop ping():void;';
// При простом измерении длительности после выполнения код не успеет
// вернуть отчёт до внешнего предела spawnSync.
const busy = "for (const start = performance.now(); performance.now() - start < 30000;) {}";

test("прерывается синхронная компиляция, Python получает и сводку, и целый JSON", async t => {
  const root = await project(t, source, busy);
  const proc = command(root, ["--strong", "--format=json", "--timeout=compile=1"], 1,
    {SPEC_VALIDATION_PYTHON_BRIDGE:'{"format":"json"}', SPEC_VALIDATION_PHASE_PROGRESS:"1"});
  const lines = proc.stdout.trim().split("\n").map(line => JSON.parse(line));
  assert.equal(lines.length, 2);
  timeout(lines[0].summary, "strong", "compile");
  timeout(lines[1], "strong", "compile");
  assert.match(proc.stderr, /^SPEC_VALIDATION_PHASE=compile$/m);
});

test("отдельный экспорт графа прерывается по собственному лимиту и даёт текст ошибки", async t => {
  const graphology = fileURLToPath(import.meta.resolve("graphology"));
  const root = await project(t, source, `
    const {MultiDirectedGraph} = require(${JSON.stringify(graphology)});
    const original = MultiDirectedGraph.prototype.export;
    MultiDirectedGraph.prototype.export = function () { ${busy} return original.call(this); };
  `);
  const proc = command(root, ["--stage=structural", "--format=text", "--timeout=graphs=30",
    "--timeout=structural=1"], 1);
  assert.match(proc.stdout, /^FAIL structural/);
  assert.match(proc.stderr, /error TIMEOUT .*graphs.*1 с/);
  assert.doesNotMatch(proc.stderr, /SPEC_VALIDATION_PHASE/);
});

test("просроченная фаза не засчитывается при задержке обработки сообщений в главном потоке", async t => {
  const root = await project(t, source);
  const signal = new Int32Array(new SharedArrayBuffer(4));
  setEnvironmentData(root, signal);
  t.after(() => setEnvironmentData(root, undefined));
  await writeFile(join(root, "delay.js"), `
    const signal = require("node:worker_threads").getEnvironmentData(${JSON.stringify(root)});
    for (const start = performance.now(); performance.now() - start < 1100;) {}
    Atomics.store(signal, 0, 1);
    Atomics.notify(signal, 0);
  `);
  const pending = runValidation({root, prepare:join(root, "model.cache"), timeouts:{compile:1}});
  // Пока основной поток занят, worker успевает закончить всю компиляцию.
  assert.notEqual(Atomics.wait(signal, 0, 0, 15000), "timed-out");
  Atomics.wait(signal, 0, 1, 200);
  timeout(await pending, "check", "compile");
  assert.deepEqual((await readdir(root)).sort(), ["delay.js", "main.tsp"]);
});
