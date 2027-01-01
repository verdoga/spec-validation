import type { ValidationReport } from '../src/index.mjs';
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, openSync } from "node:fs";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { setEnvironmentData } from "node:worker_threads";
import { InputError, runValidation, ValidationInterrupted } from "@spec-validation/contracts";
import { isNumeric } from "../src/exact.mjs";
import { parseTimeouts, phaseLimits, timeoutPhases } from "../src/timeouts.mjs";

const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
const example = (name: string) => fileURLToPath(new URL("../examples/" + name, import.meta.url));
const approval = example("approval");

function command(root: string, args: string[], status: number, env: NodeJS.ProcessEnv = {}) {
  const result = spawnSync(process.execPath, [cli, "--root", root, ...args],
    {encoding:"utf8", timeout:20000, env:{...process.env, ...env}});
  assert.equal(result.status, status, String(result.error ?? result.stderr) + result.stdout.slice(0, 500));
  return result;
}

async function project(t: TestContext, source: string, js?: string) {
  const root = await mkdtemp(join(tmpdir(), "contracts-timeout-"));
  t.after(() => rm(root, {recursive:true, force:true}));
  await writeFile(join(root, "main.tsp"), source);
  if (js) await writeFile(join(root, "delay.js"), js);
  return root;
}

function timeout(report: ValidationReport, stage: string, phase: string) {
  assert.equal(report.stage, stage);
  assert.equal(report.strong, stage === "strong");
  assert.equal(report.ok, false);
  assert.equal(report.diagnostics.length, 1);
  const [{message, ...diagnostic}] = report.diagnostics;
  assert.deepEqual(diagnostic, {severity:"error", code:"TIMEOUT", stage, phase, timeoutSeconds:1});
  assert.ok(message.includes(phase) && message.includes("1 с"), message);
  assert.equal(report.coverage.status, "not-evaluated");
  const omission = report.summary?.omissions?.find(item => item.reason === "timeout");
  assert.equal(omission?.phase, phase);
  assert.equal(omission?.timeoutSeconds, 1);
  assert.deepEqual(omission?.diagnosticIndices, [0]);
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

test("лимит экспорта зависит только от выбранных графов и общего таймера", async () => {
  const timeouts = {structural:30, data:2, behavior:1};
  const all = ["structural", "data", "behavior"];
  for (const [stage, requireFormalization, expected, seconds] of [
    ["compile", false, ["structural"], 30],
    ["compile", true, all, 1],
    ["structural", false, ["structural"], 30],
    ["structural", true, ["structural"], 30],
    ["data", true, ["data"], 2],
    ["behavior", true, ["behavior"], 1],
    ["graphs", false, all, 1],
  ] as const) {
    const options = {stage, requireFormalization, graphs:stage === "compile"};
    const result = await runValidation({root:example("counters"), ...options});
    assert.equal(result.ok, true, stage);
    assert.deepEqual(Object.keys(result.graphs ?? {}), expected, stage);
    assert.deepEqual({...phaseLimits({...options, timeouts})}, {graphs:seconds}, stage);
  }
  const compile = {stage:"compile", graphs:true};
  assert.deepEqual({...phaseLimits({...compile, timeouts:{...timeouts, graphs:15}})}, {graphs:15});
  assert.deepEqual({...phaseLimits({...compile, timeouts:{...timeouts, graphs:0}})}, {graphs:30});
  assert.equal(phaseLimits({...compile, timeouts:{...timeouts, structural:0}}), undefined);
  assert.deepEqual({...phaseLimits({...compile, requireFormalization:true,
    timeouts:{...timeouts, behavior:0}})}, {graphs:2});
});

test("таймеры не меняют strong, графы, потоковый JSON и отметки фаз для общего CLI", async () => {
  const args = ["--format=json", "--strong", "--graphs", "--skip=require-formalization"];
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
    const opts = {root, stage:"all", graphs:true};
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

test("прерывается синхронная компиляция, общий CLI получает и сводку, и целый JSON", async t => {
  const root = await project(t, source, busy);
  timeout(await runValidation({root, timeouts:{compile:1}}), "strong", "compile");
  const soft = await runValidation({root, skip:["strong"], timeouts:{compile:1}});
  timeout(soft, "all", "compile");
  assert.deepEqual(soft.skipped, ["strong"]);
  const proc = command(root, ["--format=json", "--timeout=compile=1"], 1,
    {SPEC_VALIDATION_BRIDGE:'{"format":"json"}', SPEC_VALIDATION_PHASE_PROGRESS:"1"});
  const lines = proc.stdout.trim().split("\n").map(line => JSON.parse(line));
  assert.equal(lines.length, 2);
  timeout(lines[0].summary, "strong", "compile");
  timeout(lines[1], "strong", "compile");
  assert.match(proc.stderr, /^SPEC_VALIDATION_PHASE=compile$/m);
  assert.deepEqual(lines[0].summary.progress, {phase:"compile"});
  assert.deepEqual(lines[1].progress, {phase:"compile"});
});

test("тайм-аут check возвращает операцию и число законченных операций", async t => {
  const graphology = fileURLToPath(import.meta.resolve("graphology"));
  const root = await project(t, 'import "./delay.js";\nop first(n: int32): void;\nop second(n: int32): void;', `
    const {MultiDirectedGraph} = require(${JSON.stringify(graphology)});
    const original = MultiDirectedGraph.prototype.mergeDirectedEdgeWithKey;
    MultiDirectedGraph.prototype.mergeDirectedEdgeWithKey = function (key, from, to, attrs) {
      if (attrs?.kind === "input" && to === "first") {
        for (const start = performance.now(); performance.now() - start < 320;) {}
      }
      if (attrs?.kind === "input" && to === "second") { ${busy} }
      return original.call(this, key, from, to, attrs);
    };
  `);
  const report = await runValidation({root, stage:"check", timeouts:{check:1}});
  timeout(report, "check", "check");
  assert.equal(report.progress?.operation, "second");
  assert.equal(report.progress.completed, 1);
  assert.equal(report.progress.total, 2);
  assert.equal(report.summary?.verification.checks.check.reason, "timeout");
});

test("обрыв потока check сохраняет отметку в исключении API и в JSON CLI", async t => {
  const graphology = fileURLToPath(import.meta.resolve("graphology"));
  const root = await project(t, source.replace("ping()", "ping(n: int32)"), `
    const {MultiDirectedGraph} = require(${JSON.stringify(graphology)});
    const original = MultiDirectedGraph.prototype.mergeDirectedEdgeWithKey;
    MultiDirectedGraph.prototype.mergeDirectedEdgeWithKey = function (key, from, to, attrs) {
      if (attrs?.kind === "input" && to === "ping") process.exit(7);
      return original.call(this, key, from, to, attrs);
    };
  `);
  await assert.rejects(runValidation({root, stage:"check", timeouts:{check:10}}), error =>
    error instanceof ValidationInterrupted && error.progress.phase === "check" && error.progress.operation === "ping");
  const proc = command(root, ["--stage=check", "--format=json", "--timeout=check=10"], 1);
  const report = JSON.parse(proc.stdout);
  assert.equal(report.diagnostics[0].code, "FAILURE");
  assert.equal(report.progress.phase, "check");
  assert.equal(report.progress.operation, "ping");
  assert.match(report.error, /без отчёта.*7/);
});

test("границы и поиск публикуют выполненную работу, не меняя успешный отчёт", async () => {
  const options = {root:example("counters"), stage:"all"} as const;
  const snapshots: import("../src/index.mjs").ValidationProgress[] = [];
  const report = await runValidation(options, {progress: snapshot => snapshots.push(snapshot)});
  assert.equal(report.ok, true);
  assert.equal(report.progress, undefined);
  assert.ok(snapshots.some(row => row.phase === "boundaries" && row.operation && row.path?.startsWith("arg.") && row.total));
  const conditions = snapshots.find(row => row.phase === "exploration" && row.group === "проверка условий для поиска");
  assert.ok(conditions?.rule);
  assert.match(conditions.rule, /^Meter\.Phase@protocol:/);
  assert.equal(conditions.operation, undefined);
  assert.ok(snapshots.some(row => row.phase === "exploration" && row.operation && row.limit && row.completed === 0));
  assert.ok(snapshots.some(row => row.phase === "exploration" && row.unit === "проб" && row.completed > 0 && row.total === undefined));
  assert.deepEqual(report, await runValidation(options));
});

test("недоступный stderr не прерывает проверку с отметками прогресса", {skip:!existsSync("/dev/full")}, () => {
  const fd = openSync("/dev/full", "w");
  try {
    const result = spawnSync(process.execPath, [cli, "--root", approval, "--stage=check", "--format=json"], {
      encoding:"utf8", timeout:20000, stdio:["ignore", "pipe", fd],
      env:{...process.env, SPEC_VALIDATION_CHECKPOINTS:"1", SPEC_VALIDATION_PHASE_PROGRESS:"0"},
    });
    assert.equal(result.status, 0, String(result.error ?? result.stdout));
    assert.equal(JSON.parse(result.stdout).ok, true);
  } finally { closeSync(fd); }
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
  assert.match(proc.stdout, /compile — not-evaluated, report-unavailable/);
  assert.match(proc.stdout, /\(timeout, фаза graphs, 1 с\) — graphs/);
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
