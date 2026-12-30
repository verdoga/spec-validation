import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { runNode, TimedOut } from "../spec_validation/process.mjs";
import { load } from "../spec_validation/suite.mjs";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "spec-suite-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "набор с пробелами");
  mkdirSync(dir);
  const path = join(dir, "suite.json");
  const write = (data: object) => writeFileSync(path, JSON.stringify({ version: 1, ...data }));
  return { root, dir, path, write };
}

const success = { code: 0, stdout: "", stderr: "" };

test("Ajv проверяет набор и все связанные файлы, имена и отрицательные примеры сохраняются", async t => {
  const { path, dir, write } = fixture(t);
  const examples = ["a.json", "b.json"];
  const patterns = { scalars: { Key: { accept: ["{}[]\":", "проверка"], reject: ["\ud800", "\udfff"] } } };
  const data = { cases: [{ type: "Key", accept: ['"abc"'] }] };
  write({ typespec: { entries: ["main.tsp"], examples, patterns: "строки.json" } });
  writeFileSync(join(dir, "строки.json"), JSON.stringify(patterns));
  for (const name of examples) writeFileSync(join(dir, name), JSON.stringify(data));
  const before = readFileSync(path);
  assert.deepEqual(await load(path), {
    version: 1, typespec: { entries: ["main.tsp"], patterns, examples: examples.map(name => ({ name, data })) },
  });
  assert.deepEqual(readFileSync(path), before);
  writeFileSync(join(dir, "a.json"), '{"cases":[]}');
  writeFileSync(join(dir, "b.json"), '{"unexpected":1}');
  await assert.rejects(load(path), /a\.json[\s\S]*cases[\s\S]*b\.json/);
  writeFileSync(join(dir, "b.json"), '{"cases":[],"cases":[]}');
  await assert.rejects(load(path), /b\.json — Повтор ключа JSON — cases/);
});

test("Некорректная схема останавливает чтение до разрешения связанных путей", async t => {
  const { path, write } = fixture(t);
  write({ typespec: { examples: ["absent.json"], typo: true } });
  await assert.rejects(load(path), /suite\.json[\s\S]*additional properties/);
  write({ timeouts: { schema: 0 } });
  await assert.rejects(load(path), /required/);
  write({ typespec: { dependencies: [{ entry: "a", allow: [] }, { entry: "a", allow: ["b"] }], patterns: "absent" } });
  await assert.rejects(load(path), /Повтор точки входа в dependencies/);
  write({ contracts: { stage: "compile", features: ["*.feature"] } });
  await assert.rejects(load(path), /suite\.json[\s\S]*contracts/);
});

test("Набор принимает частичные вычислительные лимиты и отклоняет селекторы", async t => {
  const { path, write } = fixture(t);
  const limits = { "condition-nodes": 16384, "condition-depth": 1, "outcome-work": 1000000 };
  write({ contracts: { stage: "check", limits } });
  assert.deepEqual((await load(path)).contracts?.limits, limits);
  for (const invalid of [null, [], {}, { typo: 10 }, { "condition-nodes": 0 }, { "condition-depth": 129 },
    { "outcome-work": 2.5 }, { "condition-work": "9" }]) {
    write({ contracts: { limits: invalid } });
    await assert.rejects(load(path), /suite\.json[\s\S]*limits/);
  }
  write({ contracts: { stage: "gherkin", limits } });
  await assert.rejects(load(path), /suite\.json[\s\S]*contracts\/limits/);
  for (const name of ["operation", "state", "outcome", "rule", "focus"]) {
    write({ contracts: { [name]: "Service.send" } });
    await assert.rejects(load(path), /suite\.json[\s\S]*additional properties/);
  }
  writeFileSync(path, '{"version":1,"contracts":{"limits":{"condition-work":8,"condition-work":9}}}');
  await assert.rejects(load(path), /Повтор ключа JSON — condition-work/);
});

test("Compile и structural в наборе принимают лимиты при обязательной формализации", async t => {
  const { path, write } = fixture(t);
  const limits = { "condition-work": 1 };
  for (const stage of ["compile", "structural"]) {
    for (const requireFormalization of [undefined, false]) {
      write({ contracts: { stage, requireFormalization, limits } });
      await assert.rejects(load(path), /suite\.json[\s\S]*contracts\/limits/);
    }
    write({ contracts: { stage, requireFormalization: true, limits } });
    assert.deepEqual((await load(path)).contracts?.limits, limits);
  }
});

test("Запрещены выход за каталог набора и внешние символические ссылки", async t => {
  const { path, dir, root, write } = fixture(t);
  const outside = join(root, "outside.json");
  writeFileSync(outside, '{"cases":[]}');
  write({ typespec: { patterns: "../outside.json" } });
  await assert.rejects(load(path), /за пределами проекта/);
  if (process.platform !== "win32") {
    symlinkSync(outside, join(dir, "external.json"));
    write({ typespec: { examples: ["external.json"] } });
    await assert.rejects(load(path), /за пределами проекта/);
  }
  write({ typespec: { examples: ["missing.json"] } });
  await assert.rejects(load(path), /Файл не найден.*missing\.json/);
});

test("Повторы ключей, глубина, кодировка и синтаксис проверяются до запуска Ajv", async t => {
  const { path } = fixture(t);
  const unexpected: typeof runNode = async () => assert.fail("Вызван Ajv");
  for (const [text, key] of [
    ['{"version":1, "\\u0076ersion":1,"links":true}', "version"],
    ['{"version":1,"typespec":{"models":[{"select":{"name":"a","name":"b"}}]}}', "name"],
    ['{"version":1,"links":true,"timeouts":{"schema":1,"schema":2}}', "schema"],
    ['{"__proto__":1, "__proto__":2}', "__proto__"],
  ]) {
    writeFileSync(path, text);
    await assert.rejects(load(path, 0, unexpected), new RegExp("Повтор ключа JSON — " + key));
  }
  writeFileSync(path, "[".repeat(5000) + "0" + "]".repeat(5000));
  await assert.rejects(load(path, 0, unexpected), /слишком глубокая вложенность JSON/);
  for (const text of ['{"version":1,}', '\ufeff{"version":1}', Buffer.from([0xff, 0xfe])]) {
    writeFileSync(path, text);
    await assert.rejects(load(path, 0, unexpected), /suite\.json — /);
  }
});

test("Переопределение CLI не скрывает ошибку timeouts даже у целочисленных значений с точкой", async t => {
  const { path } = fixture(t);
  const unexpected: typeof runNode = async () => assert.fail("Вызван Ajv");
  for (const value of ["null", "[]", "{}", "3", '{"typo":0}', '{"schema":true}', '{"check":1.0}',
    '{"links":1e0}', '{"schema":0.0}', '{"schema":1.5}', '{"schema":-1}', '{"contracts":"60"}', '{"schema":2147484}']) {
    writeFileSync(path, `{"version":1,"links":true,"timeouts":${value}}`);
    await assert.rejects(load(path, 0, unexpected), /suite\.json — timeouts/);
  }
  writeFileSync(path, '{"version":1,"contracts":{"thresholds":{"operations":1.0}},"timeouts":{"schema":0}}');
  assert.equal((await load(path)).contracts?.thresholds?.operations, 1);
});

test("Два запуска Ajv получают независимые лимиты, явный ноль отключает каждый", async t => {
  const { path, dir, write } = fixture(t);
  writeFileSync(join(dir, "data.json"), '{"cases":[{"type":"Flag","accept":["true"]}]}');
  const cases: [number | undefined, number | undefined, number[]][] = [
    [undefined, undefined, [15, 30]], [20, undefined, [20, 20]], [0, undefined, [0, 0]],
    [0, 10, [10, 10]], [10, 0, [0, 0]],
  ];
  for (const [schema, override, expected] of cases) {
    const timeouts = schema === undefined ? undefined : { schema };
    write({ typespec: { examples: ["data.json"] }, timeouts });
    const seen: (number | undefined)[] = [];
    await load(path, override, async (args, options) => {
      assert.match(args[0], /schema\.mjs$/);
      assert.equal(options.phase, "schema");
      assert.ok(options.input?.includes(seen.length ? '"kind":"examples"' : '"kind":"suite"'));
      seen.push(options.timeout);
      return success;
    });
    assert.deepEqual(seen, expected);
  }
  let calls = 0;
  await assert.rejects(load(path, 5, async () => {
    if (calls++) throw new TimedOut("schema", 5);
    return success;
  }), (error: unknown) => error instanceof TimedOut && error.seconds === 5 && error.phase === "schema");
  assert.equal(calls, 2);
  await assert.rejects(load(path, undefined, async () => ({ ...success, code: 7 })), /Node.js завершился с кодом 7/);
});
