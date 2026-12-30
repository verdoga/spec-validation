import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { MultiDirectedGraph } from "graphology";
import { analysisStages, InputError, runValidation } from "@spec-validation/contracts";

const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
const approval = fileURLToPath(new URL("../examples/approval", import.meta.url));

async function folder(t: TestContext, spec?: string) {
  const dir = await mkdtemp(join(tmpdir(), "contracts-cache-"));
  t.after(() => rm(dir, {recursive:true, force:true}));
  if (spec) await writeFile(join(dir, "main.tsp"), spec);
  return dir;
}

function command(cwd: string, status: number, args: string[], env: NodeJS.ProcessEnv = {}) {
  const proc = spawnSync(process.execPath, [cli, ...args],
    {cwd, encoding:"utf8", env:{...process.env, ...env}, timeout:30000});
  assert.equal(proc.status, status, String(proc.error ?? proc.stderr) + proc.stdout.slice(0, 500));
  return proc;
}

test("этапы на подготовленной модели дают те же отчёты, что и отдельные запуски", async t => {
  const root = approval, file = join(await folder(t), "model.cache");
  const phases = [];
  const {cache, ...initial} = await runValidation({root, prepare:file}, {phase:key => phases.push(key)});
  assert.deepEqual(cache, {status:"created", file});
  assert.deepEqual(initial, await runValidation({root, stage:"check"}));
  assert.deepEqual(phases, ["input", "cache", "compile", "check", "quality", "cache"]);
  for (const {id:stage, typespec} of analysisStages) for (const graphs of [false, true]) {
    phases.length = 0;
    const opts = {root, stage, graphs};
    const {cache, ...report} = await runValidation({...opts, prepared:file}, {phase:key => phases.push(key)});
    assert.deepEqual(cache, typespec ? {status:"reused", file} : undefined, stage);
    assert.equal(phases.includes("cache"), typespec, stage);
    assert.ok(!phases.includes("compile") && !phases.includes("check"), stage);
    assert.deepEqual(report, await runValidation(opts), stage);
  }
});

test("сохранённые данные не требуют повторного анализа правил и вычисления метрик", async t => {
  const root = approval, file = join(await folder(t), "model.cache");
  const source = await runValidation({root, prepare:file, graphs:true});
  const unexpected = () => assert.fail("Повторная сборка или обход графа");
  t.mock.method(MultiDirectedGraph.prototype, "mergeDirectedEdgeWithKey", unexpected);
  t.mock.method(MultiDirectedGraph.prototype, "forEachNeighbor", unexpected);
  const add = t.mock.method(MultiDirectedGraph.prototype, "addNode");
  for (const stage of ["compile", "check", "structural", "data", "behavior", "graphs"]) {
    add.mock.resetCalls();
    const report = await runValidation({root, stage, prepared:file});
    assert.equal(report.ok, true);
    assert.deepEqual(report.metrics.structural, source.metrics.structural);
    let nodes = 0;
    for (const [name, graph] of Object.entries(report.graphs ?? {})) {
      assert.deepEqual(graph, source.graphs[name]);
      nodes += graph.nodes.length;
    }
    assert.equal(add.mock.callCount(), nodes, stage);
  }
});

test("формализация использует исходные позиции свойств даже при экспорте отдельного графа", async t => {
  const root = await folder(t, "model Row {\n  value: int32;\n}\nop ping(row:Row):void;");
  const file = join(root, "model.cache");
  await runValidation({root, prepare:file});
  for (const stage of ["compile", "check", "structural", "data", "behavior", "complexity", "strong"]) {
    const opts = {root, stage, requireFormalization:true};
    const {cache, ...report} = await runValidation({...opts, prepared:file});
    assert.equal(cache.status, "reused");
    assert.equal(report.formalization.properties.missing[0].source.line, 2);
    assert.deepEqual(report, await runValidation(opts), stage);
  }
});

test("повторные проверки берут актуальные сценарии, фильтры и пороги", async t => {
  const root = await folder(t, "op ping():void;"), file = join(root, "model.cache");
  const scenario = "Feature: Ping\n Scenario: Success\n  When I call ping() as x\n  Then x is void\n";
  await writeFile(join(root, "ping.feature"), scenario);
  const created = await runValidation({root, prepare:file, stage:"check"});
  assert.deepEqual(created.features, []);
  const opts = {root, stage:"coverage", prepared:file, graphs:true, thresholds:{operations:100}};
  const before = await runValidation(opts);
  assert.ok(before.ok, JSON.stringify(before.diagnostics));
  assert.equal(before.coverage.operations.covered, 1);
  await writeFile(join(root, "ping.feature"), scenario.replace("void", "int32"));
  await writeFile(join(root, "new.feature"), scenario.replace("Success", "New"));
  const changed = await runValidation(opts);
  assert.equal(changed.ok, false);
  assert.ok(changed.diagnostics.some(d => d.code === "INVALID_OUTCOME"));
  assert.deepEqual(changed.features, ["new.feature", "ping.feature"]);
  const filtered = await runValidation({...opts, features:["new.feature"]});
  assert.equal(filtered.ok, true);
  assert.deepEqual(filtered.features, ["new.feature"]);
  const only = await runValidation({root, prepared:file, specOnly:true});
  assert.equal(only.gherkin.reason, "spec-only");
  assert.equal(only.ok, true);
});

test("сохранённые предупреждения блокируют strong, ограничения strong сохраняются", async t => {
  const root = await folder(t, `import "@spec-validation/contracts"; using Spec;
    @protocol(Phase.Start, string, {terminal:[Phase.End]}) enum Phase { Start, End }`);
  const file = join(root, "model.cache");
  const base = await runValidation({root, prepare:file});
  assert.ok(base.ok && base.diagnostics.some(d => d.code === "protocol.unreachable"));
  const {cache, ...strict} = await runValidation({root, prepared:file, strong:true});
  assert.equal(cache.status, "reused");
  assert.equal(strict.ok, false);
  assert.ok(strict.diagnostics.some(d => d.code === "STRONG_WARNING"));
  assert.deepEqual(strict, await runValidation({root, strong:true}));
  await assert.rejects(runValidation({root, prepared:file, strong:true, mutationBudget:1}), InputError);
});

test("ошибки компиляции, правил и обязательной формализации не оставляют кеш", async t => {
  const root = await folder(t), file = join(root, "bad.cache");
  for (const [text, code] of [["op ping():Missing;", "invalid-ref"],
    ['import "@spec-validation/contracts"; using Spec; @requires(false) op ping():void;', "condition.contradiction"],
    ["op ping():void;", "formalization.missing"]]) {
    await writeFile(join(root, "main.tsp"), text);
    const report = await runValidation({root, prepare:file, requireFormalization:code === "formalization.missing"});
    assert.equal(report.ok, false);
    assert.ok(report.diagnostics.some(d => d.code === code), JSON.stringify(report.diagnostics));
    assert.equal(report.cache, undefined);
    assert.deepEqual(await readdir(root), ["main.tsp"]);
  }
});

test("в одном процессе подготовка заново загружает изменённый JS-модуль без таймера", async t => {
  const root = await folder(t, 'import "./hook.mjs"; op ping():void;');
  const file = join(root, "model.cache"), hook = join(root, "hook.mjs");
  await writeFile(hook, "export const $decorators = {};");
  assert.equal((await runValidation({root, stage:"check"})).ok, true);
  await writeFile(hook, 'throw new Error("Broken second version");');
  const report = await runValidation({root, prepare:file});
  assert.equal(report.ok, false);
  assert.ok(report.diagnostics.some(d => d.code === "js-error" && d.message.includes("Broken second version")));
  assert.equal(report.cache, undefined);
  await assert.rejects(readFile(file), {code:"ENOENT"});
  await writeFile(hook, "export const $decorators = {};");
  const restored = await runValidation({root, prepare:file, timeouts:{compile:0}});
  assert.equal(restored.ok, true);
  assert.equal(restored.cache.status, "created");
});

test("режимы кеша взаимоисключающие, очистка не принимает параметры анализа", async t => {
  const root = await folder(t, "op ping():void;"), file = join(root, "model.cache");
  for (const options of [{prepare:file, prepared:file}, {prepare:file, clearCache:file},
    {prepared:file, clearCache:file}, {prepare:file, stage:"all"}, {prepare:file, strong:true},
    {prepare:file, stage:"strong"}, {prepare:file, features:["x.feature"]}, {clearCache:file, stage:"check"},
    {clearCache:file, strong:true}, {clearCache:file, entries:["main.tsp"]}, {clearCache:file, graphs:true},
    {prepare:""}, {prepared:null}, {clearCache:false}, {prepare:"x\0y"}, {prepared:["x"]}]) {
    await assert.rejects(runValidation({root, ...options}), InputError, JSON.stringify(options));
  }
  for (const args of [["--prepare", file], ["--root=.", "--prepare", file, "--strong"],
    ["--root=.", "--prepare=a", "--prepare=b"], ["--root=.", "--clear-cache=a", "--clear-cache=b"],
    ["--root=.", "--prepare=a", "--prepared=b"], ["--root=.", "--clear-cache=a", "--stage=all"]]) {
    const proc = command(root, 2, ["--format=json", ...args]);
    assert.equal(JSON.parse(proc.stdout).diagnostics[0].code, "INPUT");
  }
  assert.deepEqual(await readdir(root), ["main.tsp"]);
});

test("CLI не заменяет strong повторным --stage и не выбирает один из двух корней для кеша", async t => {
  const root = await folder(t, "op ping():void;");
  for (const [name, args] of [
    ["stage", ["--stage=strong", "--stage", "compile"]],
    ["root", ["--root", root, "--prepare=model.cache"]],
  ]) {
    const proc = command(root, 2, ["--root=.", "--format=json", ...args]);
    const {diagnostics:[error]} = JSON.parse(proc.stdout);
    assert.equal(error.code, "INPUT");
    assert.match(error.message, new RegExp("--" + name + " только один раз"));
  }
  const proc = command(root, 0, ["--root=.", "--prepare=model.cache"], {SPEC_VALIDATION_PHASE_PROGRESS:"1"});
  const lines = proc.stdout.split("\n");
  assert.deepEqual(lines.slice(0, 2), ["OK check", "Заключение о рисках"]);
  const limits = lines.findIndex(line => line.startsWith("  Пределы анализа — "));
  const cache = lines.indexOf(`Кеш (created) — ${join(root, "model.cache")}`);
  assert.ok(limits > 1 && cache > limits, proc.stdout);
  assert.deepEqual(proc.stderr.trim().split("\n"), ["input", "cache", "compile", "check", "quality", "cache", "report"]
    .map(name => "SPEC_VALIDATION_PHASE=" + name));
});

test("Оба CLI получают путь и состояние кеша, повторный запуск не выполняет JS-импорт", async t => {
  const cwd = await folder(t), root = await folder(t, 'import "./guard.js"; op ping():void;');
  const file = join(cwd, "model.cache"), marker = join(cwd, "imports");
  await writeFile(join(root, "other.tsp"), "op other():void;");
  await writeFile(join(root, "guard.js"), `require('node:fs').appendFileSync(${JSON.stringify(marker)}, "x");`);
  const base = ["--root", root, "--entry=main.tsp", "--format=json", "--timeout=cache=30"];
  const env = {SPEC_VALIDATION_PHASE_PROGRESS:"1", SPEC_VALIDATION_BRIDGE:'{"format":"json"}'};
  const create = command(cwd, 0, [...base, "--prepare=model.cache"], env);
  const parse = (proc: ReturnType<typeof command>) => proc.stdout.trim().split("\n").map(line => JSON.parse(line));
  const [{summary}, report] = parse(create);
  assert.deepEqual(summary.cache, {status:"created", file});
  assert.deepEqual(report.cache, summary.cache);
  assert.equal(summary.stage, "check");
  assert.match(create.stderr, /^SPEC_VALIDATION_PHASE=compile$/m);
  const reuse = command(cwd, 0, [...base, "--prepared=model.cache", "--strong", "--skip=require-formalization", "--timeout=compile=1"], env);
  const [brief, all] = parse(reuse);
  assert.deepEqual(brief.summary.cache, {status:"reused", file});
  assert.deepEqual(all.cache, brief.summary.cache);
  assert.equal(all.strong, true);
  assert.match(reuse.stderr, /^SPEC_VALIDATION_PHASE=cache$/m);
  assert.doesNotMatch(reuse.stderr, /^SPEC_VALIDATION_PHASE=(compile|check)$/m);
  assert.equal(await readFile(marker, "utf8"), "x");
  const mismatch = command(cwd, 2, ["--root", root, "--prepared=model.cache", "--entry=other.tsp", "--format=json"]);
  assert.equal(JSON.parse(mismatch.stdout).diagnostics[0].code, "INPUT");
  const clear = command(cwd, 0, ["--root", root, "--clear-cache=model.cache", "--timeout=cache=30"]);
  assert.equal(clear.stdout, "OK clear-cache\nКеш (cleared) — " + file + "\n");
  await assert.rejects(readFile(file), {code:"ENOENT"});
});

test("таймаут до и после запроса временного файла не оставляет следов", async t => {
  const root = await folder(t, 'import "./delay.js"; op ping():void;');
  for (const before of [true, false]) {
    await writeFile(join(root, "delay.js"), `
      const {parentPort} = require("node:worker_threads");
      const send = parentPort.postMessage.bind(parentPort);
      parentPort.postMessage = message => {
        if (!${before}) send(message);
        if (message.type === "cacheTemporary") Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000);
        if (${before}) send(message);
      };`);
    const report = await runValidation({root, prepare:join(root, "model.cache"), timeouts:{cache:1}});
    assert.equal(report.ok, false);
    assert.equal(report.stage, "check");
    assert.equal(report.diagnostics[0].code, "TIMEOUT");
    assert.equal(report.diagnostics[0].phase, "cache");
    assert.deepEqual((await readdir(root)).sort(), ["delay.js", "main.tsp"]);
  }
});

test("после таймаута родитель не удаляет подменённый временный файл", async t => {
  const root = await folder(t, 'import "./delay.js"; op ping():void;');
  await writeFile(join(root, "delay.js"), `
    const {parentPort} = require("node:worker_threads");
    const {unlinkSync, writeFileSync} = require("node:fs");
    parentPort.on("message", item => {
      if (!Number.isInteger(item?.fd)) return;
      unlinkSync(item.file);
      writeFileSync(item.file, "сохранить", {flag:"wx"});
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000);
    });`);
  const report = await runValidation({root, prepare:join(root, "model.cache"), timeouts:{cache:1}});
  assert.equal(report.ok, false);
  assert.equal(report.stage, "check");
  assert.equal(report.diagnostics[0].code, "TIMEOUT");
  assert.equal(report.diagnostics[0].phase, "cache");
  const left = (await readdir(root)).filter(name => name.endsWith(".tmp"));
  assert.equal(left.length, 1);
  assert.equal(await readFile(join(root, left[0]), "utf8"), "сохранить");
  await assert.rejects(readFile(join(root, "model.cache")), {code:"ENOENT"});
});
