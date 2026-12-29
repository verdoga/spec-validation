import assert from "node:assert/strict";
import { cpSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { test, type TestContext } from "node:test";
import { compiler } from "../spec_validation/checks/compiler-location.mjs";
import { check } from "../spec_validation/checks/typespec.mjs";
import { temporaryDirectory, TimedOut } from "../spec_validation/process.mjs";
import { PROJECT } from "../spec_validation/runtime.mjs";
import { load } from "../spec_validation/suite.mjs";
import type { ScalarRule } from "../spec_validation/typespec-options.mjs";

function directory(t: TestContext) {
  const temp = temporaryDirectory();
  t.after(temp.close);
  return temp.path;
}

test("TSP_BIN поддерживает путь к компилятору и поиск в PATH, неверный путь не заменяется умолчанием", async t => {
  const root = directory(t);
  const before = { TSP_BIN: process.env.TSP_BIN, PATH: process.env.PATH };
  t.after(() => {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const bin = realpathSync(compiler());
  writeFileSync(join(root, "main.tsp"), "model Item { value: string; }");
  process.env.TSP_BIN = join(root, "absent");
  await assert.rejects(check(root, {}), /TSP_BIN не найден — .*absent/);
  process.env.TSP_BIN = bin;
  assert.equal(compiler(), bin);
  if (process.platform !== "win32") {
    symlinkSync(bin, join(root, "test-tsp"));
    process.env.PATH = root + delimiter + process.env.PATH;
    process.env.TSP_BIN = "test-tsp";
    assert.equal(compiler(), bin);
  }
  const [item] = await check(root, {});
  assert.ok(item.ok, item.message);
  assert.match(item.message, /TypeSpec 1\.19\.0/);
});

test("Явный лимит охватывает обход до загрузки TypeSpec", async t => {
  const root = directory(t);
  writeFileSync(join(root, "main.tsp"), "");
  let clock = 0;
  t.mock.method(performance, "now", () => (clock += 2000));
  await assert.rejects(check(root, {}, 2), (error: unknown) =>
    error instanceof TimedOut && error.phase === "typespec" && error.seconds === 2);
});

test("Стандартный лимит зависит от входов и примеров, явные лимиты и ноль сохраняются", async t => {
  const root = directory(t);
  cpSync(join(PROJECT, "examples", "inventory"), root, { recursive: true });
  const { typespec } = await load(join(root, "suite.json"));
  assert.ok(typespec);
  const limits: number[] = [];
  const first = await check(root, typespec, undefined, seconds => limits.push(seconds));
  assert.deepEqual(first.map(item => item.id), ["typespec", "models", "patterns", "examples/orders.json"]);
  assert.ok(first.every(item => item.ok), JSON.stringify(first));
  assert.deepEqual(limits, [360]);
  for (const limit of [0, 90]) {
    const [result] = await check(root, {}, limit, seconds => limits.push(seconds));
    assert.ok(result.ok, result.message);
  }
  assert.deepEqual(limits, [360]);
});

test("Повторная проверка не смешивает исходники, диагностику и виртуальные точки входа", async t => {
  const root = directory(t);
  const path = join(root, "main.tsp");
  const options = { models: [{ select: { name: "Box" }, fields: { value: "TypeSpec.string" } }] };
  writeFileSync(path, "model Box { value: MissingType; }");
  const invalid = await check(root, options);
  assert.deepEqual(invalid.map(item => [item.id, item.ok]), [["typespec", false], ["imports", false]]);
  assert.match(invalid[0].message, /MissingType/);
  writeFileSync(path, "model Box { value: int32; }");
  const mismatch = await check(root, options);
  assert.deepEqual(mismatch.map(item => item.ok), [true, false]);
  assert.match(mismatch[1].message, /требуется поле value типа TypeSpec\.string/);
  writeFileSync(path, "model Box { value: string; }");
  const valid = await check(root, options);
  assert.deepEqual(valid.map(item => item.ok), [true, true]);
  assert.deepEqual(readdirSync(root), ["main.tsp"]);
});

test("Превышение времени @pattern или forbid не подтверждает ожидаемый отказ", async t => {
  const root = directory(t);
  async function validate(pattern: string, values: ScalarRule) {
    writeFileSync(join(root, "main.tsp"), `@pattern("${pattern}") scalar Key extends string;`);
    const [compilation, result] = await check(root, { patterns: { scalars: { Key: values } } });
    assert.ok(compilation.ok, compilation.message);
    assert.equal(result.id, "patterns");
    return result;
  }
  const normal = await validate("^.+$", { forbid: ["^admin$"], accept: ["Bob"], reject: [" ADMIN "] });
  assert.ok(normal.ok, normal.message);
  const slow = "^(a+)+$", reject = ["a".repeat(30) + "!"];
  const pattern = await validate(slow, { reject });
  assert.equal(pattern.ok, false);
  assert.match(pattern.message, /превышен лимит проверки @pattern/);
  const forbidden = await validate("^.+$", { forbid: [slow], reject });
  assert.equal(forbidden.ok, false);
  assert.match(forbidden.message, /превышен лимит проверки forbid\[0\]/);
});

test("Непарные суррогаты передаются из JSON в отрицательные примеры без потерь", async t => {
  const root = directory(t);
  writeFileSync(join(root, "main.tsp"), '@pattern("^[A-Z]+$") scalar Key extends string;');
  writeFileSync(join(root, "suite.json"), '{"version":1,"typespec":{"patterns":"patterns.json"}}');
  const patterns = { scalars: { Key: { accept: ["A"], reject: ["\ud800", "\udfff"] } } };
  writeFileSync(join(root, "patterns.json"), JSON.stringify(patterns));
  const { typespec } = await load(join(root, "suite.json"));
  assert.ok(typespec);
  const [compilation, result] = await check(root, typespec);
  assert.ok(compilation.ok, compilation.message);
  assert.ok(result.ok, result.message);
  assert.match(result.message, /примеров 3/);
});
