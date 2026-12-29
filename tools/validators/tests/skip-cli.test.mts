import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { temporaryDirectory } from "../spec_validation/process.mjs";
import { PROJECT, TOOLKIT } from "../spec_validation/runtime.mjs";

const cli = join(PROJECT, "validate.mjs");
const contracts = join(TOOLKIT, "tools/contracts/src/cli.mjs");
const approval = join(PROJECT, "../contracts/examples/approval");

interface Skips {
  skipped?: string[];
  skipReasons?: Record<string, string>;
}
interface Report extends Skips {
  stage: string;
  strong: boolean;
  entries: string[];
  cache?: { status: string };
  formalization?: { required: boolean };
  diagnostics: { code: string }[];
  mutations?: { status: string; reason?: string };
  minimize?: { status: string; reason?: string };
  features?: string[];
}
interface Output extends Skips {
  ok: boolean;
  error?: string;
  results: { id: string; ok: boolean; message: string; report?: Report }[];
}

function directory(t: TestContext): string {
  const temp = temporaryDirectory();
  t.after(temp.close);
  return temp.path;
}

function run(program: string, status: number, ...args: string[]): string {
  const result = spawnSync(process.execPath, [program, ...args], { encoding: "utf8", timeout: 90_000, maxBuffer: Infinity });
  assert.equal(result.status, status, args.join(" ") + "\n" + (result.stderr + result.stdout).slice(0, 1500));
  return result.stdout;
}

function check(root: string, status: number, ...args: string[]): Output {
  const result: Output = JSON.parse(run(cli, status, "--root", root, "--format=json", ...args));
  assert.equal(result.ok, status === 0);
  return result;
}

test("Справочники CLI совпадают для анализа контрактов", () => {
  const args = ["--list-skips", "--format=json"];
  const outer: { id: string }[] = JSON.parse(run(cli, 0, ...args));
  const inner: { id: string }[] = JSON.parse(run(contracts, 0, ...args));
  assert.deepEqual(outer.slice(0, 4).map(row => row.id), ["typespec", "contracts", "structurizr", "links"]);
  assert.deepEqual(outer.slice(4), inner);
  assert.ok(run(cli, 0, "--list-skips").endsWith(run(contracts, 0, "--list-skips")));
});

test("Без флагов выполняются TypeSpec и полный strong с требованием формализации", () => {
  const result = check(approval, 1);
  assert.deepEqual(result.results.map(row => [row.id, row.ok]), [["typespec", true], ["contracts", false]]);
  const report = result.results[1].report;
  assert.ok(report);
  assert.equal(report.stage, "strong");
  assert.equal(report.formalization?.required, true);
  assert.ok(report.diagnostics.some(error => error.code === "formalization.missing"));
  assert.deepEqual(report, JSON.parse(run(contracts, 1, "--root", approval, "--format=json")));
});

test("Скрытая операция в **/main.tsp блокирует strong с набором, --entry и кешем", t => {
  const root = directory(t), cache = join(directory(t), "model.cache");
  mkdirSync(join(root, ".private"));
  writeFileSync(join(root, "main.tsp"), "model Ok { x: string; }");
  writeFileSync(join(root, ".private/main.tsp"), "op naked(): void;");
  const entries = [".private/main.tsp", "main.tsp"];
  const pattern = "**/main.tsp", suite = "--suite=suite.json", entry = "--entry=" + pattern;
  writeFileSync(join(root, "suite.json"), JSON.stringify({
    version: 1, typespec: { entries: [pattern], allSources: true },
  }));
  const prepared = check(root, 0, suite, "--prepare", cache).results[0].report;
  assert.equal(prepared?.cache?.status, "created");
  assert.deepEqual(prepared.entries, entries);
  for (const args of [[suite], [entry], [suite, "--skip=typespec"], [suite, "--check=contracts"],
                      [suite, "--stage=strong"], [entry, "--prepared", cache]]) {
    const results = check(root, 1, ...args).results;
    if (args.length === 1) {
      assert.equal(results[0].id, "typespec");
      assert.equal(results[0].ok, true);
      assert.match(results[0].message, /точек входа 2, исходников 2/);
    } else assert.equal(results.length, 1);
    const report = results.at(-1)?.report;
    assert.deepEqual(report?.entries, entries);
    assert.ok(report.diagnostics.some(item => item.code === "formalization.missing"));
    if (args.includes("--prepared")) assert.equal(report.cache?.status, "reused");
  }
  assert.deepEqual(check(root, 0, "--entry=main.tsp").results[1].report?.entries, ["main.tsp"]);
});

test("Файл .tsp, скрытое имя и буквальный путь со скобками доступны обеим проверкам", t => {
  const root = directory(t);
  writeFileSync(join(root, ".tsp"), "model Base {}");
  assert.deepEqual(check(root, 0).results[1].report?.entries, [".tsp"]);
  mkdirSync(join(root, ".hidden"));
  writeFileSync(join(root, ".hidden/.api.tsp"), "model Secret {}");
  writeFileSync(join(root, "api [v1].tsp"), "model First {}");
  const results = check(root, 0, "--entry=.tsp", "--entry=**/?api.tsp", "--entry=api [v1].tsp").results;
  assert.match(results[0].message, /точек входа 3, исходников 3/);
  assert.deepEqual(results[1].report?.entries, [".hidden/.api.tsp", ".tsp", "api [v1].tsp"]);
});

test("Явные маски contracts и Gherkin сохраняют альтернативы Node", () => {
  const report = check(approval, 0, "--stage=all", "--entry={main,extra}.tsp",
    "--feature=@(approval|extra).feature").results[0].report;
  assert.deepEqual(report?.entries, ["main.tsp"]);
  assert.deepEqual(report.features, ["approval.feature"]);
});

test("Контрактные пропуски применяются внутри анализа, оба CLI возвращают одинаковый отчёт", () => {
  const args = ["--skip", "require-formalization", "--skip=mutations"];
  const output = check(approval, 0, "--skip=typespec", ...args);
  assert.deepEqual(output.skipped, ["typespec"]);
  assert.equal(output.skipReasons?.typespec, "skip:typespec");
  assert.deepEqual(output.results.map(row => row.id), ["contracts"]);
  const report = output.results[0].report;
  assert.ok(report);
  assert.equal(report.stage, "strong");
  assert.equal(report.formalization?.required, false);
  assert.equal(report.mutations?.status, "not-evaluated");
  assert.equal(report.minimize?.reason, "skip:mutations");
  assert.deepEqual(report.skipped, ["require-formalization", "mutations", "minimize"]);
  assert.equal(report.skipReasons?.minimize, "skip:mutations");
  assert.deepEqual(report, JSON.parse(run(contracts, 0, "--root", approval, "--format=json", ...args)));
  const text = run(cli, 0, "--root", approval, "--skip=typespec", ...args);
  assert.match(text, /Пропущено — typespec/);
  assert.match(text, /Пропущено — mutations.*skip:mutations/);
  const invalid = check(approval, 2, "--stage=all", "--skip=mutations", "--mutation-budget=0");
  assert.match(invalid.results[0].message, /--mutation-budget.*--skip mutations/);
});

test("Явный отказ от strong и этап all возвращают обычный режим, строгий набор допускает исключения", t => {
  const root = directory(t);
  cpSync(approval, root, { recursive: true });
  for (const args of [["--check=contracts", "--skip=strong"], ["--stage=all"]]) {
    const report = check(root, 0, ...args).results[0].report;
    assert.equal(report?.stage, "all");
    assert.equal(report.formalization?.required, false);
  }
  writeFileSync(join(root, "suite.json"), JSON.stringify({
    version: 1, contracts: { strong: true, requireFormalization: false },
  }));
  const inherited = check(root, 0, "--suite=suite.json").results[0].report;
  assert.equal(inherited?.stage, "strong");
  assert.equal(inherited.formalization?.required, false);
  assert.deepEqual(inherited.skipped, ["require-formalization"]);
  writeFileSync(join(root, "approval.feature"), "Эта строка не является сценарием");
  const skipped = check(root, 0, "--suite=suite.json", "--skip=gherkin").results[0].report;
  assert.deepEqual(skipped?.features, []);
  assert.equal(skipped?.skipReasons?.coverage, "skip:gherkin");
});

test("Без .tsp сценарии проверяются отдельно, ссылки остаются при отключении Gherkin", t => {
  const root = directory(t);
  cpSync(join(approval, "approval.feature"), join(root, "workflow.feature"));
  const first = check(root, 0);
  assert.deepEqual(first.results.map(item => item.id), ["contracts"]);
  assert.equal(first.results[0].report?.stage, "gherkin");
  assert.match(check(root, 2, "--skip=gherkin").error ?? "", /не осталось проверок/);
  writeFileSync(join(root, "index.md"), "[здесь](index.md)");
  const result = check(root, 0, "--skip=gherkin");
  assert.deepEqual(result.results.map(row => row.id), ["links"]);
  assert.equal(result.skipReasons?.contracts, "skip:gherkin");
  for (const args of [[], ["--skip=gherkin"], ["--require-formalization"]]) {
    const { results } = check(root, 1, "--strong", ...args);
    assert.deepEqual(results.map(row => [row.id, row.ok]), [["contracts", false], ["links", true]]);
    const strict = results[0].report;
    assert.ok(strict);
    assert.equal(strict.stage, "strong");
    assert.equal(strict.strong, true);
    assert.deepEqual(strict.diagnostics.map(d => d.code), ["MISSING_SPEC"]);
    assert.deepEqual(strict, check(root, 1, "--stage=strong", ...args).results[0].report);
  }
  for (const flag of ["--check=links", "--skip=contracts"]) {
    assert.deepEqual(check(root, 0, "--strong", flag).results.map(item => item.id), ["links"]);
  }
});

test("Отключённые проверки не запускаются, пустой план не даёт успеха", t => {
  const root = directory(t);
  writeFileSync(join(root, "index.md"), "# Пример\n[здесь](#пример)");
  assert.deepEqual(check(root, 0).results.map(row => row.id), ["links"]);
  writeFileSync(join(root, "bad.tsp"), "model Broken { value: BadType; }");
  writeFileSync(join(root, "bad.dsl"), "не рабочая модель");
  const skip = ["--skip=contracts", "--skip=typespec", "--skip=structurizr"];
  const result = check(root, 0, ...skip);
  assert.deepEqual(result.results.map(row => row.id), ["links"]);
  assert.deepEqual(result.skipped, ["contracts", "typespec", "structurizr"]);
  assert.match(check(root, 2, ...skip, "--skip=links").error ?? "", /не осталось проверок/);
  writeFileSync(join(root, "suite.json"), '{"version":1,"links":true}');
  assert.deepEqual(check(root, 0, "--suite=suite.json").results.map(row => row.id), ["links"]);
});
