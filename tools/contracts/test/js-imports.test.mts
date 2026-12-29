import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { MultiDirectedGraph } from "graphology";
import { compileSpec, InputError, runValidation } from "@spec-validation/contracts";

async function project(t: TestContext, source: string) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "contracts-js-")));
  t.after(() => rm(root, {recursive:true, force:true}));
  await writeFile(join(root, "main.tsp"), source);
  return root;
}

for (const [type, name, valid] of [
  ["module", "hook.mjs", "export const $decorators = {};"],
  ["commonjs", "hook.js", "module.exports = {};"],
]) {
  test("Повторные вызовы API читают текущий модуль " + type + " и замечают исправление ошибки", async t => {
    const root = await project(t, `import "./${name}";
      import "@spec-validation/contracts";
      using Spec;
      @requires(#{gt: #[#{path:"arg.n"}, 0]}) op ping(n:int32):void;`);
    await writeFile(join(root, "package.json"), JSON.stringify({type}));
    const options = {root, entries:["main.tsp"], stage:"check", graphs:true} as const;
    for (const source of [valid, 'throw new Error("broken hook");', valid]) {
      await writeFile(join(root, name), source);
      const ir = await compileSpec(options);
      const report = await runValidation({...options, timeouts:source === valid ? undefined : {compile:0}});
      assert.equal(report.ok, source === valid, JSON.stringify(report.diagnostics));
      assert.deepEqual(report.diagnostics, ir.diagnostics);
      assert.ok(ir.structural instanceof MultiDirectedGraph);
      if (source === valid) {
        assert.deepEqual(ir.diagnostics, []);
        assert.deepEqual(ir.rules[0].args, [{gt:[{path:"arg.n"}, 0]}]);
        assert.ok(ir.structural.hasDirectedEdge("ping", "ping::parameters.n"));
        assert.deepEqual(ir.structural.export(), report.graphs?.structural);
      } else {
        assert.equal(ir.structural.order, 0);
        assert.equal(ir.diagnostics[0].code, "js-error");
        assert.deepEqual(ir.diagnostics[0].source, {file:"main.tsp", line:1, column:1});
        assert.match(ir.diagnostics[0].message, /broken hook/);
      }
    }
  });
}

test("API запускает один поток для внешнего JS и освобождает каналы вывода", async t => {
  const simple = 'import "@spec-validation/contracts"; op ping():void;';
  const root = await project(t, simple);
  const options = {root, entries:["main.tsp"], stage:"check"} as const;
  let count = 0;
  const started = () => { count++; };
  process.on("worker", started);
  t.after(() => { process.off("worker", started); });
  const listeners = () => [process.stdout, process.stderr].map(stream =>
    ["error", "drain", "close", "finish"].map(event => stream.listenerCount(event)));
  const initial = listeners(), stdout = process.stdout.write, log = console.log;
  await compileSpec(options);
  assert.equal((await runValidation(options)).ok, true);
  assert.equal(count, 0);
  await writeFile(join(root, "main.tsp"), 'import "./hook.mjs"; ' + simple);
  await writeFile(join(root, "hook.mjs"), "export const $decorators = {};");
  const custom = await runValidation(options, {async requestTemporary() {
    throw new Error("Временный файл без подготовки не нужен");
  }});
  assert.equal(custom.ok, true);
  assert.equal(count, 1);
  for (const extra of [{}, {timeouts:{compile:0}}, {timeouts:{compile:30}}, {prepare:join(root, "model.cache")}]) {
    const expected = count + 1;
    const report = await runValidation({...options, ...extra}, {phase() {
      assert.equal(process.stdout.write, stdout);
      assert.equal(console.log, log);
    }});
    assert.equal(report.ok, true);
    assert.equal(count, expected);
    assert.deepEqual(listeners(), initial);
  }
});

test("Кеш учитывает ближайший package.json модуля .js и отсутствие более близкого файла", async t => {
  const root = await project(t, 'import "./hook.js"; op ping():void;');
  const scope = join(root, "lib", "scope"), folder = join(scope, "nested");
  await mkdir(folder, {recursive:true});
  const hook = join(folder, "hook.js");
  await writeFile(hook, "module.exports = {};");
  await symlink(hook, join(root, "hook.js"));
  const parent = join(scope, "package.json"), child = join(folder, "package.json");
  const common = '{"type":"commonjs"}', esm = '{"type":"module"}';
  await writeFile(parent, common);
  const prepared = join(root, "model.cache");
  const reuse = () => runValidation({root, prepared, stage:"check"});
  assert.equal((await runValidation({root, prepare:prepared})).cache?.status, "created");
  // Манифест выше найденной границы пакета не меняет режим этого модуля.
  await writeFile(join(root, "lib", "package.json"), esm);
  assert.equal((await reuse()).cache?.status, "reused");
  for (const change of [() => writeFile(parent, esm), () => unlink(parent), () => writeFile(child, esm)]) {
    await change();
    await assert.rejects(reuse(), error => error instanceof InputError && /устарел/.test(error.message));
    await writeFile(parent, common);
  }
  const fresh = await runValidation({root, stage:"check"});
  assert.equal(fresh.ok, false);
  assert.equal(fresh.diagnostics[0].code, "js-error");
  await unlink(child);
  assert.equal((await reuse()).cache?.status, "reused");
});

test("Сообщения JS не попадают в поток отчёта CLI, в том числе с таймером и при подготовке", async t => {
  const fields = Array.from({length:500}, (_, i) => "поле" + i + ":string;").join("");
  const root = await project(t, 'import "./hook.mjs"; model Data {' + fields + '} op ping():Data;');
  const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
  const hook = join(root, "hook.mjs");
  const log = 'console.log("hook message"); process.stdout.write("x".repeat(262144)); process.stdout.write("raw output\\n");';
  await writeFile(hook, log);
  function run(status: number, ...args: string[]) {
    const proc = spawnSync(process.execPath, [cli, "--root", root, "--stage=check", ...args],
      {encoding:"utf8", timeout:30000, maxBuffer:4 * 1024 * 1024});
    assert.equal(proc.status, status, proc.stderr + proc.stdout.slice(0, 200));
    assert.ok(proc.stderr.includes("hook message\n" + "x".repeat(262144) + "raw output\n"),
      args.join(" ") + " — получено байт в stderr: " + Buffer.byteLength(proc.stderr));
    assert.doesNotMatch(proc.stdout, /hook message|raw output/);
    return proc.stdout;
  }
  for (const args of [[], ["--timeout=compile=30"], ["--prepare", join(root, "model.cache")]]) {
    const output = run(0, "--format=json", "--graphs", ...args);
    assert.ok(output.length > 65536);
    const report = JSON.parse(output);
    assert.equal(report.ok, true);
    if (args.includes("--prepare")) assert.equal(report.cache.status, "created");
  }
  assert.match(run(0, "--format=text", "--timeout=compile=30"), /^OK check/);
  await writeFile(hook, log + 'throw new Error("broken hook");');
  const failure = JSON.parse(run(1, "--format=json", "--timeout=compile=30"));
  assert.equal(failure.diagnostics[0].code, "js-error");
  assert.match(failure.diagnostics[0].message, /broken hook/);
});
