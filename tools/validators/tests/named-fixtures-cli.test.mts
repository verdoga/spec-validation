import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Diagnostic } from "@spec-validation/contracts/src/model.mjs";
import { temporaryDirectory } from "../spec_validation/process.mjs";
import { PROJECT } from "../spec_validation/runtime.mjs";

const commands = {
  contracts: join(PROJECT, "..", "contracts", "src", "cli.mjs"),
  validate: join(PROJECT, "validate.mjs"),
};
type Command = keyof typeof commands;

const stage = ["--stage", "scenarios"];
const flags = ["--fixture", "Партия-1=fixtures/batch.json", "--fixture=title=fixtures/label=sample.json"];
const fixtureMap = { "Партия-1": "fixtures/batch.json", title: "fixtures/label=sample.json" };
const step = { file: "batch.feature", line: 3, column: 5 };
const fixture = { name: "Партия-1", file: "fixtures/batch.json" };
const spec = [
  'import "@spec-validation/contracts";',
  "using Spec;",
  '@invariant(#{gt: #[#{path:"self.count"}, 0]})',
  "model Batch { count: int32; }",
  '@requires(#{gt: #[#{path:"arg.count"}, 0]})',
  "op send(count: int32, label: string): void;",
].join("\n");
const feature = [
  "Feature: Dispatch",
  "  Scenario: Send a batch",
  "    Given a Batch from fixture Партия-1 as input",
  "    And a string from fixture title as label",
  "    When I call send(count=$input.count, label=$label) as result",
  "    Then result is void",
].join("\n");

interface Report {
  ok: boolean;
  error?: string;
  diagnostics: Diagnostic[];
  scenarios: { status: string }[];
  cache?: { status: string };
}

function project(t: TestContext) {
  const work = temporaryDirectory();
  t.after(work.close);
  const root = join(work.path, "project files"), external = join(work.path, "validation files");
  mkdirSync(root);
  mkdirSync(external);
  writeFileSync(join(root, "main.tsp"), spec);
  writeFileSync(join(root, "batch.feature"), feature);
  for (const directory of [root, external]) {
    mkdirSync(join(directory, "fixtures"));
    writeFileSync(join(directory, fixtureMap.title), '"label"');
    writeFileSync(join(directory, fixtureMap["Партия-1"]), '{"count":2}');
  }
  const suite = join(external, "suite.json");
  const writeBatch = (contents: string, directory = root) =>
    writeFileSync(join(directory, fixtureMap["Партия-1"]), contents);
  const writeSuite = (fixtures: unknown = fixtureMap, path = suite) =>
    writeFileSync(path, JSON.stringify({ version: 1, contracts: { stage: "scenarios", fixtures } }));

  function run(command: Command, status: number, args: string[], format = "json", bridge?: string) {
    const result = spawnSync(process.execPath, [
      commands[command], "--root", basename(root), "--format", format, ...args,
    ], {
      cwd: work.path, encoding: "utf8", timeout: 60_000,
      env: { ...process.env, SPEC_VALIDATION_BRIDGE: bridge },
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, status, result.stderr + result.stdout.slice(0, 1500));
    return result;
  }
  function report(command: Command, status: number, args: string[], bridge?: string): Report {
    const parsed = JSON.parse(run(command, status, args, "json", bridge).stdout);
    const data = command === "contracts" ? parsed : parsed.results[0].report;
    assert.equal(data.ok, status === 0);
    return data;
  }
  return { root, external, suite, writeBatch, writeSuite, run, report };
}

test("Оба CLI принимают повторяемый --fixture от корня проекта и передают его в рабочий поток", t => {
  const { run, report } = project(t);
  for (const command of ["contracts", "validate"] as const) {
    assert.match(run(command, 0, ["--help"]).stdout, /--fixture NAME=FILE/);
    const result = report(command, 0, [...stage, ...flags, "--timeout", "scenarios=30"]);
    assert.deepEqual(result.diagnostics, []);
    assert.deepEqual(result.scenarios.map(item => item.status), ["passed"]);
  }
});

test("Оба CLI показывают шаг, фикстуру, путь JSON и правило в отчётах и тексте", t => {
  const { run, report, writeBatch } = project(t);
  writeBatch('{"count":0}');
  for (const command of ["contracts", "validate"] as const) {
    const args = [...stage, ...flags];
    const data = report(command, 1, args);
    const diagnostic = data.diagnostics.find(item => item.code === "INVARIANT_FAILED");
    assert.ok(diagnostic);
    assert.deepEqual(diagnostic.source, step);
    assert.deepEqual(diagnostic.fixture, fixture);
    assert.equal(diagnostic.path, "input");
    assert.match(diagnostic.rule!, /^Batch@/);
    const { stderr } = run(command, 1, args, "text");
    assert.match(stderr, /INVARIANT_FAILED batch\.feature:3:5 .*Партия-1.*fixtures\/batch\.json.*input.*Batch@/u);
    if (command === "contracts") {
      const short = report(command, 1, args, '{"format":"text"}');
      assert.deepEqual(short.diagnostics[0].fixture, fixture);
      assert.equal(short.diagnostics[0].path, diagnostic.path);
      assert.equal(short.diagnostics[0].rule, diagnostic.rule);
      assert.equal(short.diagnostics[0].scenario, diagnostic.scenario);
    }
  }
  writeBatch('{"count":2,"count":3}');
  for (const command of ["contracts", "validate"] as const) {
    const data = report(command, 1, [...stage, ...flags]);
    const diagnostic = data.diagnostics.find(item => item.code === "FIXTURE_JSON");
    assert.deepEqual(diagnostic?.source, step);
    assert.deepEqual(diagnostic?.fixture, fixture);
    assert.equal(diagnostic?.path, "$.count");
    const unknown = report(command, 1, [...stage, flags[2]]).diagnostics.find(item => item.code === "UNKNOWN_FIXTURE");
    assert.deepEqual(unknown?.source, step);
    assert.deepEqual(unknown?.fixture, { name: "Партия-1" });
  }
});

test("Оба CLI отклоняют неверный синтаксис, повтор имени и запрещённые пути фикстур", t => {
  const { root, run } = project(t);
  const invalid: [string[], RegExp][] = [
    [["--fixture", "batch.json"], /NAME=FILE/],
    [["--fixture", "constructor=data.json"], /имя --fixture.*constructor/],
    [["--fixture", "a/b=data.json"], /имя --fixture.*a\/b/],
    [[...flags, "--fixture", "Партия-1=other.json"], /Повтор имени --fixture/],
    [["--fixture", "batch=fixtures/../batch.json"], /относительный путь/],
    [["--fixture", "batch=" + join(root, "a.json")], /относительный путь/],
    [["--fixture", "batch=fixtures/batch.txt"], /относительный путь/],
    [["--fixture", "batch=C:\\batch.json"], /относительный путь/],
  ];
  for (const [args, error] of invalid) {
    for (const command of ["contracts", "validate"] as const) {
      const { stdout } = run(command, 2, [...stage, ...args]);
      assert.match(JSON.parse(stdout).error, error);
    }
  }
});

test("Набор отсчитывает фикстуры от своего каталога, проверяет данные и несовместим с --fixture", t => {
  const { root, external, suite, writeBatch, writeSuite, run, report } = project(t);
  const local = join(root, "suite.json");
  writeSuite(fixtureMap, local);
  writeSuite();
  assert.equal(report("validate", 0, ["--suite", basename(local)]).scenarios[0].status, "passed");
  writeBatch("invalid");
  assert.equal(report("validate", 0, ["--suite", suite]).scenarios[0].status, "passed");
  const conflict = run("validate", 2, ["--suite", suite, "--fixture", "different=missing.json"]);
  assert.match(JSON.parse(conflict.stdout).error, /--fixture.*contracts\.fixtures/);

  for (const invalid of [null, [], { batch: 3 }, { "a/b": "data.json" },
    { constructor: "data.json" }, { prototype: "data.json" }, { ["__proto__"]: "data.json" },
    { batch: "../data.json" }, { batch: join(root, "a.json") }, { batch: "C:\\a.json" }]) {
    writeSuite(invalid);
    assert.match(JSON.parse(run("validate", 2, ["--suite", suite]).stdout).error, /suite\.json[\s\S]*fixtures/);
  }
  writeFileSync(suite, '{"version":1,"contracts":{"fixtures":{"batch":"a.json","batch":"b.json"}}}');
  assert.match(JSON.parse(run("validate", 2, ["--suite", suite]).stdout).error, /Повтор ключа JSON — batch/);

  if (process.platform !== "win32") {
    const file = "fixtures/external.json";
    symlinkSync(join(root, fixtureMap["Партия-1"]), join(external, file));
    writeSuite({ ...fixtureMap, "Партия-1": file });
    const diagnostic = report("validate", 1, ["--suite", suite]).diagnostics.find(item => item.code === "FIXTURE_FILE");
    assert.deepEqual(diagnostic?.source, step);
    assert.deepEqual(diagnostic?.fixture, { name: "Партия-1", file });
    assert.match(diagnostic?.message ?? "", /внутри каталога/);
  }
});

test("Оба CLI перечитывают фикстуры при --prepared, в том числе из внешнего набора", t => {
  const { suite, external, writeSuite, writeBatch, report } = project(t);
  const cache = "model.cache";
  writeSuite();
  assert.equal(report("contracts", 0, ["--prepare", cache]).cache?.status, "created");
  for (const [command, input] of [
    ["contracts", [...stage, ...flags]],
    ["validate", ["--suite", suite]],
  ] as const) {
    const args = [...input, "--prepared", cache, "--timeout", "scenarios=30"];
    const directory = command === "validate" ? external : undefined;
    assert.equal(report(command, 0, args).scenarios[0].status, "passed");
    writeBatch('{"count":0}', directory);
    const result = report(command, 1, args);
    assert.equal(result.cache?.status, "reused");
    assert.equal(result.scenarios[0].status, "invalid");
    assert.ok(result.diagnostics.some(item => item.code === "INVARIANT_FAILED"));
  }
});
