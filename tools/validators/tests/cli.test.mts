/** Общий CLI на временных копиях нейтрального проекта. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Result } from "../spec_validation/cli.mjs";
import { temporaryDirectory } from "../spec_validation/process.mjs";
import { PROJECT } from "../spec_validation/runtime.mjs";

const suite = ["--suite", "suite.json", "--check", "typespec"];

function cli(root: string, status: number, ...args: string[]) {
  const cmd = [join(PROJECT, "validate.mjs"), "--root", basename(root), "--format", "json", ...args];
  const result = spawnSync(process.execPath, cmd, { cwd: dirname(root), encoding: "utf8", timeout: 90_000 });
  assert.equal(result.status, status, result.stdout + result.stderr);
  const output: { ok: boolean; error?: string; results?: Result[] } = JSON.parse(result.stdout);
  assert.equal(output.ok, status === 0);
  return output;
}

function checks(root: string, status = 0, ...args: string[]): Record<string, Result> {
  const { results } = cli(root, status, ...args);
  assert.ok(results?.length);
  return Object.fromEntries(results.map(item => [item.id, item]));
}

function error(root: string, ...args: string[]): string {
  const result = cli(root, 2, ...args);
  assert.ok(result.error);
  return result.error;
}

function inventory(root: string) {
  cpSync(join(PROJECT, "examples", "inventory"), root, { recursive: true });
}

function project(t: TestContext, demo = true): string {
  const temp = temporaryDirectory();
  t.after(temp.close);
  const root = join(temp.path, "тест проекта");
  mkdirSync(root);
  if (demo) inventory(root);
  return root;
}

function change(root: string, name: string, before: string, after: string) {
  const path = join(root, name), source = readFileSync(path, "utf8");
  assert.ok(source.includes(before), `${name} — ожидалась строка ${before}`);
  writeFileSync(path, source.replaceAll(before, () => after));
}

function snapshot(root: string) {
  return new Map(readdirSync(root, { recursive: true, withFileTypes: true }).map(entry => {
    const path = join(entry.parentPath, entry.name);
    return [path, entry.isFile() ? readFileSync(path) : null];
  }));
}

test("два проекта с разными именами и структурой, без записи в исходники", t => {
  const root = project(t);
  for (const version of [1, 2]) {
    if (version === 2) {
      for (const name of ["src/types.tsp", "catalog.tsp", "patterns.json", "orders.json", "suite.json"]) {
        change(root, name, "Shop", "Library");
      }
      renameSync(join(root, "catalog.tsp"), join(root, "library.tsp"));
      change(root, "suite.json", "catalog.tsp", "library.tsp");
      renameSync(join(root, "src"), join(root, "contracts"));
      change(root, "library.tsp", "./src/", "./contracts/");
      change(root, "suite.json", "src", "contracts");
    }
    writeFileSync(join(root, "notes.md"), "### Произвольный заголовок\n[нет файла](unknown)");
    const before = snapshot(root);
    const result = checks(root, 0, ...suite);
    assert.deepEqual(Object.keys(result), ["typespec", "models", "patterns", "examples/orders.json"]);
    assert.match(result["examples/orders.json"].message, /проверок 12/);
    assert.deepEqual(snapshot(root), before);
  }
});

test("после успешной компиляции модели, шаблоны и примеры сообщают независимые ошибки", t => {
  const root = project(t);
  change(root, "catalog.tsp", '"Shop.SoldOut"', '"Shop.WrongCode"');
  change(root, "src/types.tsp", "@maxValue(99)", "@maxValue(100)");
  change(root, "src/types.tsp", "^P..$", "^[PQ]..$");
  assert.equal(checks(root, 0, "--check", "typespec", "--entry", "catalog.tsp").typespec.ok, true);
  const result = checks(root, 1, ...suite);
  assert.equal(result.typespec.ok, true);
  for (const [id, message] of [["models", "Shop.SoldOut"], ["patterns", "Q01"], ["examples/orders.json", "unassignable"]]) {
    assert.equal(result[id].ok, false);
    assert.ok(result[id].message.includes(message));
  }
});

test("посторонняя ошибка не заменяет ожидаемый отказ", t => {
  const root = project(t);
  change(root, "orders.json", '"missing-property"', '"unassignable"');
  const message = checks(root, 1, ...suite)["examples/orders.json"].message;
  assert.match(message, /missing-property/);
  assert.match(message, /unassignable/);
});

test("дополнительный отказ на другой строке учитывается отдельно", t => {
  const root = project(t);
  change(root, "orders.json", '["1", "99"]', '["-2", "99"]');
  assert.match(checks(root, 1, ...suite)["examples/orders.json"].message, /unassignable/);
});

test("типизированный литерал наследует шаблон скаляра", t => {
  const root = project(t);
  change(root, "catalog.tsp", "namespace Shop;", 'namespace Shop;\nconst bad: ProductId = "Pxx";');
  const result = checks(root, 1, ...suite);
  assert.equal(result.typespec.ok, true);
  assert.match(result.patterns.message, /Shop\.ProductId/);
});

test("запрещённый транзитивный импорт и неподключённый файл", t => {
  const root = project(t);
  writeFileSync(join(root, "extra.tsp"), "namespace Extra;\nmodel Unused {}\n");
  writeFileSync(join(root, "orphan.tsp"), "namespace Another;\nmodel Unused {}\n");
  change(root, "src/types.tsp", "namespace Shop;", 'import "../extra.tsp";\nnamespace Shop;');
  const message = checks(root, 1, ...suite).typespec.message;
  assert.match(message, /недопустимый импорт extra\.tsp/);
  assert.match(message, /Не подключены — orphan\.tsp/);
});

test("правило должно выбрать хотя бы одну модель", t => {
  const root = project(t);
  change(root, "suite.json", "Shop.*", "Unknown.*");
  assert.match(checks(root, 1, ...suite).models.message, /models\[0\]/);
});

test("отклонение неоднозначной подстановки", t => {
  const root = project(t);
  change(root, "orders.json", '"replace": ", quantity: 2"', '"replace": " "');
  assert.match(checks(root, 1, ...suite)["examples/orders.json"].message, /accept\[0\]/);
});

test("опечатка в примерах, пустой список и повтор ключей отклоняются при загрузке", t => {
  const root = project(t);
  change(root, "orders.json", '"accept"', '"acept"');
  assert.match(error(root, ...suite), /orders\.json/);
  writeFileSync(join(root, "orders.json"), '{"cases":[]}');
  assert.match(error(root, ...suite), /cases/);
  writeFileSync(join(root, "suite.json"), '{"version":1,"version":1,"links":true}');
  assert.match(error(root, ...suite), /Повтор ключа JSON — version/);
});

test("пустой каталог не даёт ложного успеха", t => {
  const root = project(t, false);
  assert.match(error(root), /Не найдены/);
  for (const name of ["typespec", "structurizr", "links"]) {
    assert.equal(checks(root, 1, "--check", name)[name].ok, false);
  }
});

test("автоматический выбор нестандартной точки входа и диагностика компилятора", t => {
  const root = project(t, false);
  writeFileSync(join(root, "service.tsp"), "model Widget { value: UndefinedScalar; }");
  assert.match(checks(root, 1).typespec.message, /UndefinedScalar/);
});

test("один внешний набор проверяет два разных проекта", t => {
  const root = project(t, false);
  const folder = dirname(root), config = join(folder, "expectations.json");
  writeFileSync(config, JSON.stringify({ version: 1, typespec: { examples: ["limit.json"] } }));
  writeFileSync(join(folder, "limit.json"), JSON.stringify({
    cases: [{ type: "Amount", accept: ["0", "10"], reject: { unassignable: ["-1", "11"] } }],
  }));
  writeFileSync(join(root, "main.tsp"), "@minValue(0)\n@maxValue(10)\nscalar Amount extends integer;");
  checks(root, 0, "--suite", config);
  const other = join(folder, "other");
  mkdirSync(other);
  writeFileSync(join(other, "service.tsp"), "@maxValue(10)\nscalar Amount extends uint8;\nmodel Batch { size: Amount; }");
  checks(other, 0, "--suite", config);
  change(other, "service.tsp", "@maxValue(10)", "@maxValue(11)");
  const failure = checks(other, 1, "--suite", config)["examples/limit.json"];
  assert.match(failure.message, /cases\[0\]\.reject\.unassignable\[1\]/);
});

test("полнота покрытия шаблонов и проверка литералов полей", t => {
  const root = project(t);
  change(root, "src/types.tsp", "namespace Shop;", 'namespace Shop;\n@pattern("x") scalar Extra extends string;');
  assert.match(checks(root, 1, ...suite).patterns.message, /Shop\.Extra/);
  inventory(root);
  change(root, "patterns.json", '"minLength": 3,', '"minLength": 3, "field": "sku",');
  change(root, "catalog.tsp", "namespace Shop;", 'namespace Shop;\nconst item = #{sku: "xyz"};');
  const result = checks(root, 1, ...suite);
  assert.equal(result.typespec.ok, true);
  assert.match(result.patterns.message, /Shop\.ProductId/);
});

test("набор ограничивает выбор проверок и расположение связанных файлов", t => {
  const root = project(t);
  assert.match(error(root, "--suite", "suite.json", "--check", "links"), /links/);
  change(root, "suite.json", '"orders.json"', '"../outside.json"');
  assert.match(error(root, ...suite), /пределами/);
});

test("неверная подстановка типа выявляется после успешной компиляции", t => {
  const root = project(t);
  change(root, "suite.json", "Result<{type}>", "Result<string>");
  const result = checks(root, 1, ...suite);
  assert.equal(result.typespec.ok, true);
  assert.match(result.models.message, /invalid-argument/);
});
