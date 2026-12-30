import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { MultiDirectedGraph } from "graphology";
import { defaultLimits, InputError, runValidation, type ValidationOptions } from "@spec-validation/contracts";

const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
const example = fileURLToPath(new URL("../examples/dispatch", import.meta.url));
const declarations = `import "@spec-validation/contracts";
  using Spec;
  @requires(#{and: #[true, true, true]}) op inspect():void;\n`;
const rejected = "@requires(false) op reject():void;\n";

async function project(t: TestContext, spec: string) {
  const root = await mkdtemp(join(tmpdir(), "contracts-focus-"));
  t.after(() => rm(root, {recursive:true, force:true}));
  await writeFile(join(root, "main.tsp"), spec);
  return root;
}

function command(root: string, status: number, ...args: string[]) {
  const result = spawnSync(process.execPath, [cli, "--root", root, "--format=json", ...args],
    {encoding:"utf8", timeout:30000});
  assert.equal(result.status, status, String(result.error ?? result.stderr) + result.stdout.slice(0, 500));
  return JSON.parse(result.stdout);
}

test("выбор операции проверяет её правила и не подменяет полный прогон", async t => {
  const root = await project(t, declarations + rejected);
  const full = await runValidation({root, stage:"check"});
  assert.equal(full.ok, false);
  assert.equal(full.metrics.operations, 2);
  assert.ok(full.diagnostics.some(d => d.code === "condition.contradiction"));

  const opts = {root, operation:"inspect"};
  const focused = await runValidation(opts);
  assert.equal(focused.stage, "check");
  assert.equal(focused.ok, true);
  assert.deepEqual(focused.diagnostics, []);
  assert.deepEqual(focused.metrics, {});
  assert.equal(focused.focus?.partial, true);
  assert.equal(focused.focus?.scope.operation, "inspect");
  assert.equal(focused.focus?.selectedRules.length, 1);
  assert.deepEqual(focused.limits, defaultLimits);
  assert.ok(focused.usage?.["condition-nodes"].total);
  const rule = focused.focus!.selectedRules[0];
  assert.equal((await runValidation({root, rule})).focus?.scope.rule, rule);
  await assert.rejects(runValidation({root, operation:"reject", rule}), InputError);
  assert.deepEqual(await runValidation({...opts, timeouts:{check:30}}), focused);
});

test("CLI ограничивает выбор операцией, состоянием и исходом и учитывает целые лимиты", async () => {
  const opts = {root:example, operation:"Parcel.prepare", state:"Parcel.Phase.Queued", outcome:"Parcel.Label",
    limits:{"condition-depth":65, "outcome-work":60000}};
  const report = command(example, 0, "--operation", opts.operation, "--state", opts.state, "--outcome", opts.outcome,
    "--limit=condition-depth=65", "--limit=outcome-work=60000", "--timeout=check=30");
  const direct = await runValidation(opts);
  assert.deepEqual(report, JSON.parse(JSON.stringify(direct)));
  assert.equal(report.focus.scope.kind, "outcome");
  assert.equal(report.focus.scope.outcome, opts.outcome);
  assert.deepEqual(report.limits, {...defaultLimits, ...opts.limits});
  for (const args of [["--operation=prepare", "--operation=send"], ["--state=Parcel.Phase.Queued"],
    ["--operation=Parcel.prepare", "--graphs"], ["--stage=all", "--rule=missing"],
    ["--limit=condition-nodes=1", "--limit=condition-nodes=2"], ["--limit=condition-depth=1.5"],
    ["--limit=unknown=3"], ["--limit=condition-depth=1\n"], ["--stage=compile", "--limit=outcome-work=2"]]) {
    assert.equal(command(example, 2, ...args).diagnostics[0].code, "INPUT");
  }
});

test("CLI принимает отрицательные числовые исходы через пробел и знак равенства", async t => {
  const root = await project(t, `import "@spec-validation/contracts";
    using Spec;
    namespace Sensor;
    @protocol(Phase.Start, string, {terminal:[Phase.Done]})
    enum Phase { Start, Done }
    @transition(Phase.Start, Phase.Done, -1)
    @transition(Phase.Start, Phase.Done, 0)
    op inspect(): -1 | 0;
    @transition(Phase.Start, Phase.Done, -0.5)
    @transition(Phase.Start, Phase.Done, 0)
    op calibrate(): -0.5 | 0;
  `);
  for (const [operation, outcome] of [["Sensor.inspect", "-1"], ["Sensor.calibrate", "-0.5"]]) {
    const scope = ["--operation", operation, "--state", "Sensor.Phase.Start"];
    const separate = command(root, 0, ...scope, "--outcome", outcome);
    assert.deepEqual(separate, command(root, 0, ...scope, "--outcome=" + outcome));
    assert.equal(separate.focus.scope.outcome, outcome);
  }
  const scope = ["--operation", "Sensor.inspect", "--state", "Sensor.Phase.Start"];
  const repeated = command(root, 2, ...scope, "--outcome", "-1", "--outcome=-1");
  assert.match(repeated.diagnostics[0].message, /--outcome только один раз/);
  assert.equal(command(root, 2, ...scope, "--outcome", "--graphs").diagnostics[0].code, "INPUT");
});

test("настройки валидируются до клонирования для рабочего потока", async () => {
  const property = (object: object, name: string, value: unknown) =>
    Object.defineProperty(object, name, {value});
  const hiddenLimit = property({}, "unknown", 1);
  const accessor = {get "condition-nodes"() { return assert.fail("Вызван геттер лимита"); }};
  const options = [{limits:hiddenLimit}, {limits:accessor},
    {limits:Object.create({"condition-nodes":1})}, {limits:{[Symbol()]:1}},
    {limits:{"condition-depth":defaultLimits["condition-depth"] - 1}}, {operation:42},
    {operation:"Parcel.prepare", requireFormalization:true}, {operation:"Parcel.prepare", strong:true}];
  for (const timeouts of [undefined, {input:30}]) {
    for (const opts of options) await assert.rejects(runValidation({root:example, ...opts, timeouts} as ValidationOptions), InputError);
    const hiddenFocus = property({root:example, stage:"all", timeouts}, "operation", "Parcel.prepare");
    await assert.rejects(runValidation(hiddenFocus), InputError);
  }
  const timed = property({root:example, timeouts:{check:30}}, "operation", "Parcel.prepare");
  assert.equal((await runValidation(timed)).focus?.scope.operation, "Parcel.prepare");
});

test("рабочий поток учитывает неперечислимый выбор кеша и точек входа", async t => {
  const root = await project(t, "op other():void;"), file = join(root, "model.cache");
  const marker = join(root, "imports");
  await writeFile(join(root, "inspect.tsp"), 'import "./track.js"; op inspect():void;');
  await writeFile(join(root, "track.js"), `require("node:fs").appendFileSync(${JSON.stringify(marker)}, "x");`);
  const entries = ["inspect.tsp"];
  assert.equal((await runValidation({root, entries, prepare:file})).cache?.status, "created");
  const original = await readFile(file);

  const options = Object.defineProperties({operation:"inspect", timeouts:{check:30}}, {
    root:{value:root}, entries:{value:entries}, prepared:{value:file},
  });
  const phases: string[] = [];
  const report = await runValidation(options, {phase:name => phases.push(name)});
  assert.deepEqual(report.cache, {status:"reused", file});
  assert.deepEqual(report.entries, entries);
  assert.deepEqual(phases, ["input", "cache", "check", "quality"]);
  assert.equal(await readFile(marker, "utf8"), "x");

  for (const [name, value] of [["prepared", file], ["entries", entries]] as const) {
    const conflicting = Object.defineProperty({root, clearCache:file, timeouts:{cache:30}}, name, {value});
    await assert.rejects(runValidation(conflicting), InputError);
    assert.deepEqual(await readFile(file), original);
  }
});

test("изменение лимитов или цели повторяет check без компиляции и записи кеша", async t => {
  const root = await project(t, declarations), file = join(root, "model.cache");
  const limits = {"condition-nodes":4096};
  const initial = await runValidation({root, prepare:file, limits});
  assert.equal(initial.cache?.status, "created");
  const original = await readFile(file);
  const phases: string[] = [], hooks = {phase: (name: string) => phases.push(name)};
  const reuse = await runValidation({root, stage:"check", prepared:file, limits}, hooks);
  assert.equal(reuse.cache?.status, "reused");
  assert.deepEqual(reuse.usage, initial.usage);
  assert.deepEqual(phases, ["input", "cache", "quality"]);

  const restoreNode = t.mock.method(MultiDirectedGraph.prototype, "addNode");
  const changed = {root, stage:"check", limits:{"condition-nodes":2}};
  phases.length = 0;
  const {cache, ...report} = await runValidation({...changed, prepared:file}, hooks);
  assert.deepEqual(cache, {status:"reused", file});
  assert.deepEqual(phases, ["input", "cache", "check"]);
  assert.ok(restoreNode.mock.callCount());
  assert.deepEqual(report, await runValidation(changed));
  assert.ok(report.diagnostics.some(d => d.conditionLimit?.kind === "nodes" && d.conditionLimit.threshold === 2));
  assert.ok(report.usage?.["condition-nodes"].hits);

  phases.length = 0;
  restoreNode.mock.resetCalls();
  const {cache: reused, ...focus} = await runValidation({root, operation:"inspect", prepared:file, limits}, hooks);
  assert.deepEqual(reused, cache);
  assert.deepEqual(phases, ["input", "cache", "check", "quality"]);
  assert.equal(restoreNode.mock.callCount(), 0);
  assert.deepEqual(focus, await runValidation({root, operation:"inspect", limits}));
  assert.deepEqual(await readFile(file), original);
});

test("compile создаёт кеш модели с нарушением check и последующие запуски исходники не исполняют", async t => {
  const root = await project(t, 'import "./track.js";' + declarations + rejected), file = join(root, "model.cache");
  const marker = join(root, "imports");
  await writeFile(join(root, "track.js"), `require("node:fs").appendFileSync(${JSON.stringify(marker)}, "x");`);
  const compiled = command(root, 0, "--prepare", file, "--stage=compile", "--graphs");
  assert.deepEqual(compiled.cache, {status:"created", file});
  assert.deepEqual(Object.keys(compiled.graphs), ["structural"]);
  assert.equal(compiled.usage, undefined);
  const phases: string[] = [], hooks = {phase: (name: string) => phases.push(name)};
  const full = await runValidation({root, stage:"check", prepared:file}, hooks);
  assert.equal(full.ok, false);
  assert.ok(full.diagnostics.some(d => d.code === "condition.contradiction"));
  assert.deepEqual(phases, ["input", "cache", "check"]);

  const focus = command(root, 0, "--prepared", file, "--operation=inspect", "--timeout=check=30");
  assert.equal(focus.focus.scope.operation, "inspect");
  assert.deepEqual(focus.cache, {status:"reused", file});
  assert.equal(await readFile(marker, "utf8"), "x");
});

test("прерванный запуск возвращает запрошенную операцию и лимиты без метрик", async t => {
  const root = await project(t, 'import "./delay.js"; op inspect():void;');
  await writeFile(join(root, "delay.js"),
    "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000);");
  const report = await runValidation({root, operation:"inspect", limits:{"outcome-work":60000}, timeouts:{compile:1}});
  assert.equal(report.ok, false);
  assert.equal(report.stage, "check");
  assert.equal(report.diagnostics[0].code, "TIMEOUT");
  assert.equal(report.diagnostics[0].phase, "compile");
  assert.deepEqual(report.requestedFocus, {operation:"inspect"});
  assert.deepEqual(report.limits, {...defaultLimits, "outcome-work":60000});
  assert.deepEqual(report.metrics, {});
  assert.equal(report.focus, undefined);
  assert.equal(report.usage, undefined);
});
