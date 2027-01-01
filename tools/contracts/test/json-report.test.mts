import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { runValidation } from "../src/index.mjs";
import { writeJsonReport } from "../src/json-report.mjs";
import { isNumeric } from "../src/exact.mjs";

test("JSON передаётся по мере чтения, без потери Unicode и с тем же представлением", async () => {
  let seen = 0;
  const points = Array.from({length:4000}, (_, i) => ({
    id:i, path:"Путь.😀\n\"", source:undefined, get evidence() { seen++; return [null, undefined, i]; },
  }));
  const report = {boundaries:{points}, "тест\t": [true, false, NaN, "\ud800", "😀".repeat(32768)]};
  const chunks = [];
  let first;
  await writeJsonReport(report, new Writable({
    highWaterMark:1,
    write(chunk, encoding, done) {
      first ??= seen;
      chunks.push(chunk);
      setImmediate(done);
    },
  }));
  assert.ok(first > 0 && first < points.length);
  assert.equal(seen, points.length);
  assert.deepEqual(Buffer.concat(chunks), Buffer.from(JSON.stringify(report) + "\n"));
});

test("Сбой записи прерывает выдачу отчёта", async () => {
  const output = new Writable({
    highWaterMark:1,
    write(chunk, encoding, done) { done(new Error("канал закрыт")); },
  });
  await assert.rejects(writeJsonReport({data:Array(70000).fill(1)}, output), /канал закрыт/);
});

test("CLI выводит все точки в JSON, первые 20 пропусков и точный остаток в тексте", async t => {
  const root = await mkdtemp(join(tmpdir(), "spec-report-"));
  t.after(() => rm(root, {recursive:true, force:true}));
  const keys = Array.from({length:50}, (_,i) => "@minLength(1) @maxLength(4) key" + i + ":string;");
  await writeFile(join(root,"main.tsp"), "model Data {" + keys.join("\n") + "}\nop act(data:Data):void;");
  const expected = await runValidation({root, stage:"boundaries"});
  assert.equal(expected.boundaries.points.length, 300);
  assert.equal(expected.boundaries.missing.length, 200);
  const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
  function run(format: "json" | "text") {
    const result = spawnSync(process.execPath, [cli,"--root",root,"--stage","boundaries","--format",format],
      {encoding:"utf8", timeout:30000});
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }
  assert.equal(run("json"), JSON.stringify(expected) + "\n");
  const text = run("text");
  assert.equal(text.match(/Без наблюдения/g)?.length, 20);
  assert.match(text, /Ещё строк 180,/);
});

test("Крупный отчёт одинаков в CLI и API с таймером и без него", async t => {
  const root = await mkdtemp(join(tmpdir(), "spec-large-boundaries-"));
  t.after(() => rm(root, {recursive:true, force:true}));
  const scalar = "@minValue(18446744073709551614) @maxValue(18446744073709551615) scalar Id extends uint64;";
  const models = Array.from({length:11}, (_, i) => {
    const field = i === 10 ? "Id" : "Layer" + (i + 1);
    return `model Layer${i} { left: ${field}; right: ${field}; }`;
  });
  await writeFile(join(root, "main.tsp"), [scalar, ...models, "op check(body: Layer0): void;"].join("\n"));
  const opts = {root, stage:"boundaries"};
  const direct = await runValidation(opts);
  const timed = await runValidation({...opts, timeouts:{boundaries:30}});
  assert.equal(timed.boundaries.points.length, 12288);
  assert.equal(timed.boundaries.missing.length, 8192);
  assert.ok(isNumeric(timed.boundaries.points.at(-1).threshold));
  assert.equal(timed.boundaries.points.at(-1).threshold.n, 18446744073709551615n);
  const serialized = JSON.stringify(direct) + "\n";
  assert.equal(JSON.stringify(timed) + "\n", serialized);
  const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
  const output = spawnSync(process.execPath, [cli, "--root", root, "--stage", "boundaries", "--format", "json",
    "--timeout", "boundaries=30"], {encoding:"utf8", timeout:30000, maxBuffer:16 * 1024 * 1024});
  assert.equal(output.status, 0, String(output.error ?? output.stderr));
  assert.equal(output.stdout, serialized);
});
