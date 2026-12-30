/** Открытый CLI, изолированный проект и кеш вне проекта. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { FocusReport } from "@spec-validation/contracts/src/analysis-focus.mjs";
import { temporaryDirectory } from "../spec_validation/process.mjs";
import { PROJECT } from "../spec_validation/runtime.mjs";

interface Report {
  stage: string;
  strong: boolean;
  entries: string[];
  features: string[];
  overrides: string[];
  focus?: FocusReport;
  error?: string;
  diagnostics: { code: string }[];
  graphs: Record<string, unknown>;
  cache: { status: string; file: string };
  impact: { total: number; results: { chains: { caller: string }[] }[] };
  coverage: { reason: string };
  reachability: { attempts: number };
  mutations: { budget: number; detected: number };
}
interface Item { id: string; ok: boolean; message: string; inputError?: boolean; report?: Report }

const suite = ["--suite", "suite.json"];
const cacheName = "сохранённые графы.cache";
const prepare = ["--prepare", cacheName];
const prepared = ["--prepared", cacheName];
const clear = ["--clear-cache", cacheName];

function project(t: TestContext, example = "approval") {
  const work = temporaryDirectory();
  t.after(work.close);
  const root = join(work.path, "проект"), cache = join(work.path, cacheName);
  cpSync(join(PROJECT, "..", "contracts", "examples", example), root, { recursive: true });

  function run(status: number, args: string[], format = "json", withRoot = true): string {
    const command = [join(PROJECT, "validate.mjs"), "--format", format];
    if (withRoot) command.push("--root", basename(root));
    const proc = spawnSync(process.execPath, [...command, ...args], {
      cwd: work.path, encoding: "utf8", timeout: 60_000, maxBuffer: Infinity,
    });
    assert.equal(proc.status, status, proc.stderr + proc.stdout.slice(0, 1000));
    return format === "text" && status ? proc.stderr : proc.stdout;
  }
  function json(status: number, args: string[], withRoot = true) {
    const data: { ok: boolean; error?: string; results: Item[] } = JSON.parse(run(status, args, "json", withRoot));
    assert.equal(data.ok, status === 0);
    return data;
  }
  function checks(status: number, ...args: string[]) {
    const { results } = json(status, args);
    assert.ok(results?.length);
    return results;
  }
  function report(status: number, ...args: string[]) {
    const results = checks(status, ...args);
    assert.deepEqual(results.map(item => item.id), ["contracts"]);
    assert.ok(results[0].report);
    return results[0].report;
  }
  function error(...args: string[]) {
    const data = json(2, args);
    if (data.error) return data.error;
    const failure = data.results.at(-1);
    assert.ok(failure?.inputError);
    assert.ok(failure.report?.error);
    return failure.report.error;
  }
  const text = (status: number, ...args: string[]) => run(status, args, "text");
  return { root, cache, run, json, checks, report, error, text };
}

test("сообщения JS не мешают общему CLI получить сводку и отчёт о создании кеша", t => {
  const { root, cache, report, text } = project(t);
  writeFileSync(join(root, "main.tsp"), 'import "./hook.mjs"; op ping():void;');
  writeFileSync(join(root, "hook.mjs"), 'console.log("library loaded");');
  const args = ["--check", "contracts", "--stage", "check"];
  assert.deepEqual(report(0, ...args).diagnostics, []);
  assert.deepEqual(report(0, ...args, ...prepare).cache, { status: "created", file: cache });
  assert.doesNotMatch(text(0, ...args, "--timeout", "compile=30"), /library loaded/);
  writeFileSync(join(root, "hook.mjs"), 'console.log("library loaded"); throw new Error("broken hook");');
  const failure = report(1, ...args);
  assert.equal(failure.diagnostics[0].code, "js-error");
});

test("маски точек входа без явного этапа, включая смешанный запуск", t => {
  const { report, error, checks } = project(t);
  const strict = report(0, "--check", "contracts", "--strong", "--skip", "require-formalization", "--entry", "main.*");
  assert.equal(strict.stage, "strong");
  assert.deepEqual(strict.entries, ["main.tsp"]);
  const normal = report(0, "--check", "contracts", "--skip", "strong", "--entry", "mai*");
  assert.deepEqual(normal.entries, strict.entries);
  assert.match(error("--stage", "strong", "--entry", "absent.*"), /по маске/);
  assert.match(error("--check", "typespec", "--check", "contracts", "--entry", "main.*"), /расширение/);
  const mixed = checks(1, "--check", "contracts", "--check", "structurizr", "--skip", "require-formalization",
    "--entry", "main.tsp", "--entry", "missing.dsl");
  assert.deepEqual(mixed.map(item => [item.id, item.ok]), [["contracts", true], ["structurizr", false]]);
  assert.match(mixed[1].message, /\.dsl/);
});

test("отсутствующая точка входа даёт ошибку проверки TypeSpec и ошибку параметров контрактов", t => {
  const { checks } = project(t);
  const [typespec] = checks(1, "--entry=missing.tsp", "--check=typespec");
  assert.equal(typespec.id, "typespec");
  assert.equal(typespec.ok, false);
  assert.equal(typespec.inputError, undefined);
  assert.match(typespec.message, /missing\.tsp/);
  const [contracts] = checks(2, "--entry=missing.tsp", "--check=contracts");
  assert.equal(contracts.inputError, true);
  assert.equal(contracts.report?.diagnostics[0].code, "INPUT");
  assert.match(contracts.message, /missing\.tsp/);
});

test("текст impact показывает операции и цепочки без дополнительных строк в JSON", t => {
  const { root, text, report } = project(t, "dispatch");
  const args = ["--stage", "impact", "--target", "Parcel.Label.id"];
  const target = "Parcel.Label.id → Parcel.prepare, Parcel.send, Parcel.dispatch";
  const chain = "Parcel.dispatch — Parcel.prepare::result:Parcel.Label → Parcel.send::parameters.label (2 наблюдений)";
  const output = text(0, ...args);
  assert.ok(output.includes(target));
  assert.ok(output.includes(chain));
  const { impact } = report(0, ...args);
  assert.ok(!("lines" in impact));
  assert.equal(impact.results[0].chains[0].caller, "Parcel.dispatch");
  const partial = text(1, ...args, "--target", "Missing.field");
  assert.match(partial, /impact\.unknown/);
  assert.ok(partial.includes(target));
  writeFileSync(join(root, "main.tsp"), "op invalid():Missing;");
  const blocked = text(1, ...args);
  assert.match(blocked, /invalid-ref/);
  assert.ok(!blocked.includes(target));
});

test("все перечисленные этапы используют одну подготовленную модель", t => {
  const { cache, run, report, checks } = project(t);
  const stages: { id: string; typespec: boolean; features: string }[] = JSON.parse(run(0, ["--list-stages"], "json", false));
  assert.equal(stages.length, 28);
  const analyses = {
    dataflow: "optional", resources: "optional", system: "optional", completeness: "optional",
    feasibility: "none", changes: "none", priorities: "optional",
  };
  for (const [name, features] of Object.entries(analyses)) {
    assert.equal(stages.find(row => row.id === name)?.features, features, name);
  }
  const steps: object[] = JSON.parse(run(0, ["--vocabulary"], "json", false));
  assert.ok(steps.length && "ru" in steps[0] && "en" in steps[0]);
  const created = report(0, "--stage", "check", ...prepare, "--entry", "main.*", "--graphs");
  assert.deepEqual(created.cache, { status: "created", file: cache });
  const before = readFileSync(cache);
  for (const { id, typespec } of stages) {
    const result = report(0, ...prepared, "--stage", id, ...(id === "strong" ? ["--skip=require-formalization"] : []));
    assert.equal(result.stage, id);
    if (Object.hasOwn(analyses, id)) assert.ok(Object.hasOwn(result, id), id);
    if (typespec) assert.deepEqual(result.cache, { status: "reused", file: cache }, id);
    else assert.ok(!("cache" in result), id);
    if (["structural", "data", "behavior"].includes(id)) {
      assert.deepEqual(result.graphs, { [id]: created.graphs[id] });
    }
  }
  const strict = report(1, ...prepared);
  assert.equal(strict.stage, "strong");
  assert.ok(strict.diagnostics.some(error => error.code === "formalization.missing"));
  assert.equal(report(0, ...prepared, "--skip=strong").stage, "all");
  assert.deepEqual(readFileSync(cache), before);
  const cleared = checks(0, ...clear, "--timeout", "cache=30");
  assert.equal(cleared.length, 1);
  assert.deepEqual(cleared[0].report?.cache, { status: "cleared", file: cache });
  assert.doesNotMatch(cleared[0].message, /Покрытие/);
  assert.equal(existsSync(cache), false);
});

test("текст раскрывает этап и статус кеша, устаревший файл отклоняется", t => {
  const { root, cache, text, error } = project(t);
  const created = text(0, ...prepare, ...suite);
  assert.match(created, /Этап check/);
  assert.match(created, /настройки набора — strong/);
  assert.ok(created.includes("Кеш (created) — " + cache));
  const reused = text(0, ...prepared, "--stage", "data");
  assert.ok(reused.includes("Кеш (reused) — " + cache));
  assert.deepEqual(Object.keys(JSON.parse(reused.trimEnd().split("\n").at(-1)!)), ["data"]);
  appendFileSync(join(root, "main.tsp"), "\n");
  assert.match(error(...prepared, "--stage", "check"), /устарел/);
  const cleared = text(0, ...clear);
  assert.ok(cleared.includes("Кеш (cleared) — " + cache));
  assert.doesNotMatch(cleared, /Покрытие/);
  assert.equal(existsSync(cache), false);
});

test("анализ данных, ресурсов, журнала и полноты доступен через набор, кеш, таймеры и отключения", t => {
  const { root, report, error, text } = project(t);
  const path = join(root, "suite.json");
  const timeouts = { dataflow: 30, resources: 30, system: 30, completeness: 30 };
  const stages = Object.keys(timeouts);
  report(0, ...prepare);
  for (const stage of stages) {
    writeFileSync(path, JSON.stringify({ version: 1, contracts: { stage, specOnly: true }, timeouts }));
    const result = report(0, ...suite, ...prepared);
    assert.equal(result.stage, stage);
    assert.equal(result.cache.status, "reused");
    assert.deepEqual(result.features, []);
    assert.equal(result.coverage.reason, "spec-only");
    for (const name of stages) assert.equal(Object.hasOwn(result, name), name === stage);
    const output = text(0, ...suite, ...prepared, "--feature=approval.feature", "--timeout=" + stage + "=45");
    assert.match(output, new RegExp(stage + " — (evaluated|not-evaluated)"));
    assert.match(output, /Изменены настройки набора — specOnly/);
    if (stage === "completeness") {
      assert.match(output, /completeness — evaluated, structural=.*data=.*transfers=.*behavior=/);
      assert.match(output, /behavior operations main\.tsp:\d+:\d+ Approval\.requested/);
    }
  }
  const omitted = text(0, ...prepared, "--stage=all", ...stages.map(name => "--skip=" + name));
  for (const stage of stages) assert.ok(omitted.includes("Пропущено — " + stage + " (not-evaluated, skip:" + stage + ")"));
  writeFileSync(path, JSON.stringify({ version: 1, contracts: { stage: "dataflow", thresholds: { flows: 90 } } }));
  assert.match(error(...suite), /suite\.json/);
});

test("наследование точек входа для отдельного этапа и полного strong", t => {
  const { root, report, checks, error } = project(t);
  renameSync(join(root, "main.tsp"), join(root, "service.tsp"));
  writeFileSync(join(root, "main.tsp"), "op invalid():Missing;");
  writeFileSync(join(root, "doc.md"), "# API");
  const config = { version: 1, typespec: { entries: ["serv*.tsp"] }, links: true, timeouts: { cache: 30 } };
  const path = join(root, "suite.json");
  writeFileSync(path, JSON.stringify(config));
  assert.deepEqual(report(0, ...suite, ...prepare).entries, ["service.tsp"]);
  const args = [...suite, ...prepared];
  assert.equal(report(0, ...args, "--stage", "strong", "--skip=require-formalization").strong, true);
  assert.equal(report(0, ...args, "--skip=require-formalization").cache.status, "reused");
  const all = checks(0, ...args, "--strong", "--skip=require-formalization", "--check", "typespec",
    "--check", "links", "--check", "contracts");
  assert.deepEqual(all.map(item => item.id), ["typespec", "links", "contracts"]);
  assert.equal(all.at(-1)?.report?.cache.status, "reused");
  writeFileSync(path, JSON.stringify({ ...config, contracts: {} }));
  assert.deepEqual(report(0, ...args, "--stage", "check").entries, ["service.tsp"]);
  writeFileSync(path, JSON.stringify({ ...config, contracts: { entries: ["main.tsp"] } }));
  assert.match(error(...args, "--stage", "check"), /точки входа/);
  assert.deepEqual(report(0, ...args, "--stage", "check", "--entry", "serv*").entries, ["service.tsp"]);
});

test("compile сохраняет модель до проверки правил, фокус повторно использует точки входа набора", t => {
  const { root, cache, error, report } = project(t);
  renameSync(join(root, "main.tsp"), join(root, "service.tsp"));
  writeFileSync(join(root, "main.tsp"), "op unrelated():Missing;");
  writeFileSync(join(root, "suite.json"), JSON.stringify({
    version: 1, typespec: { entries: ["serv*.tsp"] }, links: true,
    contracts: {
      stage: "strong", strong: true, requireFormalization: true, graphs: true,
      limits: { "condition-nodes": 1 },
    },
  }));
  const compiling = [...suite, "--stage", "compile", ...prepare];
  assert.match(error(...compiling, "--limit=condition-nodes=4096"), /лимит|--limit/i);
  assert.match(error(...compiling, "--require-formalization"), /--require-formalization/);
  assert.equal(existsSync(cache), false);
  const compiled = report(0, ...compiling);
  assert.equal(compiled.stage, "compile");
  assert.deepEqual(compiled.entries, ["service.tsp"]);
  assert.deepEqual(compiled.diagnostics, []);
  assert.deepEqual(compiled.cache, { status: "created", file: cache });
  assert.deepEqual(compiled.overrides, ["stage", "strong", "requireFormalization", "graphs", "limits.condition-nodes"]);
  const before = readFileSync(cache);
  const focused = report(0, ...suite, ...prepared, "--operation", "Approval.approve", "--limit=condition-nodes=4096");
  assert.equal(focused.stage, "check");
  assert.equal(focused.focus?.scope.operation, "Approval.approve");
  assert.deepEqual(focused.entries, compiled.entries);
  assert.deepEqual(focused.cache, { status: "reused", file: cache });
  const full = report(1, ...suite, ...prepared, "--stage", "check");
  assert.ok(full.diagnostics.some(issue => issue.code === "condition.limit"));
  assert.equal(full.focus, undefined);
  assert.deepEqual(readFileSync(cache), before);
});

test("этап отбрасывает только унаследованные несовместимые настройки", t => {
  const { root, report } = project(t, "dispatch");
  const path = join(root, "suite.json");
  const data: { contracts: object } = JSON.parse(readFileSync(path, "utf8"));
  Object.assign(data.contracts, {
    features: ["missing.feature"], depth: 3, targets: ["other"], explorationBudget: 1,
    thresholds: { branches: 100, boundaries: 100, sensitivity: 100 }, mutationKinds: ["removeCall"], mutationBudget: 0,
  });
  writeFileSync(path, JSON.stringify(data));
  const snapshot = readFileSync(path);
  const created = report(0, ...suite, ...prepare);
  assert.deepEqual(created.features, []);
  assert.ok(created.overrides.includes("thresholds.branches"));
  const args = [...suite, ...prepared];
  const gherkin = report(0, ...args, "--stage", "gherkin", "--feature", "dispatch.feature");
  assert.deepEqual(gherkin.entries, []);
  assert.deepEqual(gherkin.features, ["dispatch.feature"]);
  const impact = report(0, ...args, "--stage", "impact", "--spec-only", "--target", "Parcel.Label.id");
  assert.equal(impact.impact.total, 1);
  assert.equal(impact.coverage.reason, "spec-only");
  const paths = report(0, ...args, "--stage", "reachability", "--spec-only", "--depth", "1", "--exploration-budget", "0");
  assert.equal(paths.reachability.attempts, 0);
  const sensitivity = report(1, ...args, "--stage", "sensitivity", "--feature", "dispatch.feature");
  assert.equal(sensitivity.diagnostics.at(-1)?.code, "SENSITIVITY_LOW");
  const scores = report(0, ...args, "--stage", "mutations", "--feature", "dispatch.feature",
    "--feature", "rejection.feature", "--mutation-kind", "transitionTarget",
    "--mutation-budget", "10", "--threshold", "sensitivity=0", "--threshold", "mutations=100");
  assert.equal(scores.mutations.budget, 10);
  assert.equal(scores.mutations.detected, 3);
  assert.ok(scores.overrides.includes("thresholds.boundaries"));
  assert.ok(scores.overrides.includes("thresholds.sensitivity"));
  assert.ok(!scores.overrides.includes("thresholds.branches"));
  assert.deepEqual(readFileSync(path), snapshot);
});

test("конфликтующие параметры не создают и не удаляют кеш", t => {
  const { root, cache, error, report, json } = project(t);
  assert.match(json(2, prepare, false).error ?? "", /--root/);
  const conflicts: [string[], string][] = [
    [["--stage", "missing"], "Неизвестный этап"],
    [["--stage", "check", "--stage", "all"], "--stage"],
    [["--stage", "all", "--check", "links"], "--check"],
    [["--stage", "impact", "--entry", "model.dsl"], ".dsl"],
    [["--stage", "check", "--strong"], "--strong"],
    [["--stage", "gherkin", "--entry", "main.tsp"], "точки входа"],
    [["--stage", "check", "--threshold", "operations=100"], "Пороги"],
    [["--threshold", "branches=0", "--threshold", "branches=30"], "повторный"],
    [["--stage", "impact", "--depth", "1"], "depth"],
    [["--strong", ...suite, "--feature", "approval.feature"], "--feature"],
    [["--strong", ...suite, "--entry", "main.tsp"], "--entry"],
    [["--strong", "--stage", "all"], "--strong"],
    [[...prepare, "--strong"], "--prepare"],
    [[...prepare, "--skip", "strong"], "--prepare"],
    [[...prepare, "--stage", "all"], "--prepare"],
    [[...prepare, ...prepared], "--prepare"],
    [[...prepare, ...prepare], "--prepare"],
    [[...prepare, "--feature", "*.feature"], "сценарии"],
    [[...prepare, "--spec-only"], "specOnly"],
  ];
  for (const [args, message] of conflicts) {
    assert.ok(error(...args).includes(message), args.join(" "));
    assert.equal(existsSync(cache), false);
  }
  report(0, ...prepare);
  const before = readFileSync(cache);
  for (const extra of [["--stage", "check"], suite, ["--check", "contracts"], ["--strong"], ["--graphs"],
    ["--entry", "main.tsp"], ["--vocabulary"], ["--skip=strong"], clear]) {
    assert.match(error(...clear, ...extra), /--clear-cache/);
  }
  writeFileSync(join(root, "suite.json"), JSON.stringify({ version: 1, contracts: { clearCache: cacheName } }));
  assert.match(error(...suite, "--stage", "check"), /suite\.json/);
  assert.deepEqual(readFileSync(cache), before);
});
