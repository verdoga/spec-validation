/** Внешний проект без node_modules и совместимость набора версии 1. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { FocusReport } from "@spec-validation/contracts/src/analysis-focus.mjs";
import { defaultLimits, type ComputeLimits } from "@spec-validation/contracts/src/compute-limits.mjs";
import type { ValidationReport } from "@spec-validation/contracts/src/validation-report.mjs";
import { temporaryDirectory } from "../spec_validation/process.mjs";
import { PROJECT } from "../spec_validation/runtime.mjs";

const suite = ["--suite", "suite.json"];
interface Percent { percent: number | null }
interface Report extends Pick<ValidationReport, "feasibility" | "changes" | "priorities" | "partialAnalysis"> {
  stage: string;
  focus?: FocusReport;
  limits?: ComputeLimits;
  error?: string;
  overrides?: string[];
  sensitivity: Percent & { status: string };
  coverage: { flows: Percent; operations: Percent; reason: string };
  diagnostics: { code: string; operation?: string; source?: unknown; conditionLimit?: { threshold: number } }[];
  mutations: Percent & { budget: number; detected: number; total: number; results: { kind: string }[] };
  boundaries: Percent & { total: number; reason?: string };
  features: string[];
  minimize: { verified: boolean };
  impact: { total: number; results: { indirect: string[] }[] };
  reachability: { attempts: number };
  formalization: { operations: Percent; required: boolean };
}
interface Item { id: string; message: string; report?: Report; inputError?: boolean }

test("общий CLI сравнивает обёртку и отчёт контрактов без проекта", t => {
  const temp = temporaryDirectory();
  t.after(temp.close);
  const off = {status:"not-evaluated"};
  const report = {ok:false, strong:false, stage:"check", entries:[], features:[], metrics:{}, scenarios:[],
    diagnostics:[{severity:"error", code:"MISSING_SPEC", message:"Нет точек входа .tsp"}],
    coverage:off, mutations:off, sensitivity:off, comparisonIndex:{version:1, rules:[], targets:[]}};
  writeFileSync(join(temp.path, "before.json"), JSON.stringify({ok:false, results:[{id:"contracts", ok:false, report}]}));
  writeFileSync(join(temp.path, "after.json"), JSON.stringify(report));
  const run = (...args: string[]) => spawnSync(process.execPath, [join(PROJECT, "validate.mjs"), ...args],
    {cwd:temp.path, encoding:"utf8", timeout:10_000});
  const result = run("--compare", "before.json", "after.json", "--format=json");
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.deepEqual(JSON.parse(result.stdout).ambiguous, [
    {before:0, reason:"identity-unavailable"}, {after:0, reason:"identity-unavailable"},
  ]);
  const text = run("--compare", "before.json", "after.json");
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /не удалось сопоставить сообщение \(2\)/);
  assert.match(run("--help").stdout, /--compare BEFORE AFTER/);
  for (const extra of ["--suite=absent.json", "--check=links", "--list", "--root=."]) {
    const invalid = run("--compare", "before.json", "after.json", extra);
    assert.equal(invalid.status, 2, extra);
    assert.match(invalid.stderr, /--compare/);
  }
  const invalid = run("--compare", "after.json", "missing.json", "--format", "json");
  assert.equal(invalid.status, 2);
  assert.match(JSON.parse(invalid.stdout).error, /Новый отчёт/);
});

function project(t: TestContext, example = "dispatch"): string {
  const temp = temporaryDirectory();
  t.after(temp.close);
  const root = join(temp.path, "чужие спецификации");
  cpSync(join(PROJECT, "..", "contracts", "examples", example), root, { recursive: true });
  return root;
}

function snapshot(root: string) {
  return new Map(readdirSync(root, { recursive: true, withFileTypes: true }).map(entry => {
    const path = join(entry.parentPath, entry.name);
    return [path, entry.isFile() ? readFileSync(path) : null];
  }));
}

function writeSuite(root: string, contracts: object) {
  writeFileSync(join(root, "suite.json"), JSON.stringify({ version: 1, contracts }));
}

function cli(root: string, status: number, ...args: string[]) {
  const cmd = [join(PROJECT, "validate.mjs"), "--root", root, "--format", "json", ...args];
  const proc = spawnSync(process.execPath, cmd, { cwd: root, encoding: "utf8", timeout: 90_000, maxBuffer: Infinity });
  assert.equal(proc.status, status, proc.stdout + proc.stderr);
  const data: { ok: boolean; results?: Item[]; error?: string } = JSON.parse(proc.stdout);
  assert.equal(data.ok, status === 0);
  return data;
}

function results(root: string, status: number, ...args: string[]) {
  const data = cli(root, status, ...args);
  assert.ok(data.results?.length);
  return data.results;
}

function contract(items: Item[]) {
  const result = items.find(item => item.id === "contracts");
  assert.ok(result?.report);
  return { report: result.report, message: result.message };
}

function invalid(root: string, section: object): string {
  writeSuite(root, section);
  const data = cli(root, 2, ...suite);
  assert.ok(data.error);
  assert.match(data.error, /suite\.json/);
  return data.error;
}

test("проверки TypeSpec и контрактов используют один проект без записи в него", t => {
  const root = project(t), before = snapshot(root);
  const both = results(root, 0, ...suite);
  assert.deepEqual(both.map(item => item.id), ["typespec", "contracts"]);
  assert.equal(contract(both).report.sensitivity.percent, 100);
  const one = results(root, 0, "--check", "contracts", "--entry", "main.tsp", "--skip", "strong");
  assert.deepEqual(one.map(item => item.id), ["contracts"]);
  assert.equal(contract(one).report.coverage.flows.percent, 100);
  assert.deepEqual(snapshot(root), before);
});

test("общий CLI показывает путь блокировки только для выбранного feature", t => {
  const temp = temporaryDirectory();
  t.after(temp.close);
  writeFileSync(join(temp.path, "main.tsp"), `import "@spec-validation/contracts";
using Spec;
enum Site { start }
@requires(#{path:"arg.missing"}) op start(): void;
@call(Site.start, start) op collect(): void;
`);
  const feature = (name: string) => `Feature: Collection
  Scenario: ${name}
    When I call collect() as result
    Then result is void
`;
  writeFileSync(join(temp.path, "selected.feature"), feature("Collect"));
  writeFileSync(join(temp.path, "ignored.feature"), feature("Ignore"));
  const args = ["--check", "contracts", "--stage", "scenarios", "--feature", "selected.feature"];
  const {report} = contract(results(temp.path, 1, ...args));
  const [path] = report.partialAnalysis!.blockedScenarioPaths!;
  assert.equal(report.partialAnalysis!.blockedScenarioPaths!.length, 1);
  assert.equal(path.kind, "dependency");
  assert.equal(path.name, "Collect");
  assert.equal(path.distance, 3);
  assert.equal(path.edges[1].kind, "call");
  assert.equal(path.edges[1].site, "Site.start");
  assert.equal(report.diagnostics[path.diagnostic.index].code, "condition.path");
  assert.deepEqual(report.partialAnalysis?.scenarioReplays?.map(row => [row.name, row.status, row.diagnostics[0].code]),
    [["Collect", "invalid", "CALL_COUNT"]]);
  assert.ok(!report.diagnostics.some(diagnostic => diagnostic.code === "CALL_COUNT"));
  const text = spawnSync(process.execPath, [join(PROJECT, "validate.mjs"), "--root", temp.path, ...args],
    {cwd:temp.path, encoding:"utf8", timeout:30_000});
  assert.equal(text.status, 1, text.stderr);
  assert.match(text.stderr, /Collect \(selected\.feature:3:\d+\).*collect as result.*Site\.start.*condition\.path/);
  assert.match(text.stderr, /Collect \(selected\.feature:2:\d+\).*нарушение.*CALL_COUNT/);
  assert.doesNotMatch(text.stdout + text.stderr, /ignored\.feature|Ignore/);
});

test("новые этапы доступны в наборе, каталоге и в полном запуске с независимыми пропусками", t => {
  const root = project(t, "approval");
  const stages = ["feasibility", "changes", "priorities"] as const;
  for (const stage of stages) {
    const timeouts = { [stage]: 30 };
    const contracts = { stage, ...(stage === "priorities" && { specOnly: true }) };
    writeFileSync(join(root, "suite.json"), JSON.stringify({ version: 1, contracts, timeouts }));
    const fromSuite = contract(results(root, 0, ...suite)).report;
    assert.equal(fromSuite.stage, stage);
    assert.ok(fromSuite[stage]);
    assert.deepEqual(fromSuite.features, []);
    for (const other of stages) if (other !== stage) assert.equal(fromSuite[other], undefined);
    const args = stage === "priorities" ? ["--spec-only"] : [];
    const direct = contract(results(root, 0, "--stage", stage, "--timeout", `${stage}=30`, ...args)).report;
    assert.deepEqual(direct[stage], fromSuite[stage]);
  }
  const list = spawnSync(process.execPath, [join(PROJECT, "validate.mjs"), "--list-stages", "--format", "json"],
    { encoding: "utf8", timeout: 30_000 });
  assert.equal(list.status, 0, list.stderr);
  const catalog: { id: string; features: string }[] = JSON.parse(list.stdout);
  assert.deepEqual(catalog.filter(row => stages.some(stage => stage === row.id)).map(row => row.features),
    ["none", "none", "optional"]);
  for (const stage of ["feasibility", "changes"]) {
    assert.match(invalid(root, { stage, features: ["approval.feature"] }), /features|contracts/);
  }
  const full = contract(results(root, 0, "--stage", "strong", "--skip", "require-formalization",
    ...stages.flatMap(stage => ["--skip", stage]))).report;
  for (const stage of stages) assert.deepEqual(full[stage], { status: "not-evaluated", reason: "skip:"+stage });
});

test("общий CLI передаёт операцию, состояние, исход и точный идентификатор правила", t => {
  const root = project(t);
  const scope = { operation: "Parcel.prepare", state: "Parcel.Phase.Queued", outcome: "Parcel.Label" };
  const selection = Object.entries(scope).map(([name, value]) => `--${name}=${value}`);
  const items = results(root, 0, ...suite, ...selection);
  assert.deepEqual(items.map(item => item.id), ["contracts"]);
  const { report } = contract(items);
  assert.equal(report.stage, "check");
  assert.equal(report.focus?.partial, true);
  assert.deepEqual(report.focus?.scope, { kind: "outcome", ...scope, protocol: "Parcel.Phase" });
  const rule = report.focus?.selectedRules[0];
  assert.ok(rule);
  const selected = contract(results(root, 0, ...suite, "--rule", rule, "--operation", scope.operation)).report;
  assert.equal(selected.focus?.scope.kind, "rule");
  assert.deepEqual(selected.focus?.selectedRules, [rule]);
  for (const [args, explanation] of [
    [["--state", scope.state], /--operation/],
    [["--operation", scope.operation, "--outcome", scope.outcome], /--state/],
    [["--operation=Parcel.send", "--rule", rule], /не относится к операции/],
  ] as const) {
    const invalid = cli(root, 2, ...suite, ...args);
    assert.match(invalid.error ?? invalid.results?.[0].report?.error ?? "", explanation);
  }
});

test("вычислительные лимиты набора объединяются по ключам, strong запрещает снижение", t => {
  const root = project(t, "approval");
  const limits = { "condition-nodes": 1, "outcome-work": 60000 };
  writeSuite(root, { stage: "check", limits });
  const limited = contract(results(root, 1, ...suite)).report;
  assert.equal(limited.diagnostics.find(issue => issue.code === "condition.limit")?.conditionLimit?.threshold, 1);
  const raised = ["--limit", "condition-nodes=4096"];
  const expected = { ...defaultLimits, ...limits, "condition-nodes": 4096 };
  const recovered = contract(results(root, 0, ...suite, ...raised)).report;
  assert.deepEqual(recovered.limits, expected);
  assert.deepEqual(recovered.overrides, ["limits.condition-nodes"]);
  const [strengthened] = results(root, 2, ...suite, "--strong");
  assert.equal(strengthened.inputError, true);
  assert.match(strengthened.report?.error ?? strengthened.message, /strong.*лимиты вычислений/);
  writeSuite(root, { stage: "strong", requireFormalization: false, limits });
  const [rejected] = results(root, 2, ...suite);
  assert.equal(rejected.inputError, true);
  assert.match(rejected.report?.error ?? rejected.message, /strong.*лимиты вычислений/);
  const strong = contract(results(root, 0, ...suite, ...raised)).report;
  assert.equal(strong.stage, "strong");
  assert.deepEqual(strong.limits, expected);
});

test("смена этапа снимает унаследованный лимит без логической проверки", t => {
  const root = project(t, "approval");
  const limits = { "condition-nodes": 1 };
  writeSuite(root, { stage: "check", limits });
  for (const stage of ["compile", "structural", "gherkin"]) {
    const args = [...suite, "--stage", stage];
    const report = contract(results(root, 0, ...args)).report;
    assert.equal(report.stage, stage);
    assert.equal(report.limits, undefined);
    assert.deepEqual(report.overrides, ["stage", "limits.condition-nodes"]);
    const [explicit] = results(root, 2, ...args, "--limit=condition-nodes=1");
    assert.equal(explicit.inputError, true);
    assert.match(explicit.report?.error ?? explicit.message, /--limit.*логической проверкой/);
    if (stage === "gherkin") continue;
    const checked = contract(results(root, 1, ...args, "--require-formalization")).report;
    assert.equal(checked.stage, stage);
    assert.equal(checked.limits?.["condition-nodes"], 1);
    assert.equal(checked.diagnostics.find(issue => issue.code === "condition.limit")?.conditionLimit?.threshold, 1);
  }
});

test("виртуальная точка входа разрешает импорт библиотеки контрактов", t => {
  const root = project(t);
  cpSync(join(PROJECT, "examples", "inventory"), root, { recursive: true });
  const path = join(root, "catalog.tsp"), file = join(root, "suite.json");
  writeFileSync(path, 'import "@spec-validation/contracts";\n' + readFileSync(path, "utf8"));
  const data: { typespec: { entries: string[] } } = JSON.parse(readFileSync(file, "utf8"));
  data.typespec.entries.push("main.tsp");
  writeFileSync(file, JSON.stringify(data));
  const before = snapshot(root);
  const checks = results(root, 0, ...suite, "--check", "typespec");
  assert.deepEqual(checks.map(item => item.id), ["typespec", "models", "patterns", "examples/orders.json"]);
  assert.deepEqual(snapshot(root), before);
});

test("некорректные пороги, этапы и пути отделяются от недостигнутого порога", t => {
  const root = project(t);
  for (const config of [
    { thresholds: { unknown: 10 } }, { thresholds: { sensitivity: 110 } },
    { stage: "compile", features: ["*.feature"] }, { unrecognized: true },
  ]) invalid(root, config);
  writeSuite(root, { stage: "coverage", features: ["dispatch.feature"], thresholds: { sensitivity: 100 } });
  const { report } = contract(results(root, 1, ...suite));
  assert.equal(report.diagnostics.at(-1)?.code, "SENSITIVITY_LOW");
  assert.equal(report.sensitivity.status, "partial");
  writeSuite(root, { stage: "graphs", entries: ["../outside.tsp"] });
  assert.equal(results(root, 2, ...suite)[0].inputError, true);
});

test("выбор мутаций, совмещение порогов и нулевой бюджет", t => {
  const root = project(t);
  const config = { stage: "mutations", mutationBudget: 10, mutationKinds: ["transitionTarget"],
    thresholds: { mutations: 100, sensitivity: 100 } };
  writeSuite(root, config);
  const before = snapshot(root);
  const first = contract(results(root, 0, ...suite));
  assert.deepEqual(snapshot(root), before);
  assert.match(first.message, /transitionTarget/);
  const score = first.report.mutations;
  assert.deepEqual([score.budget, score.detected, score.total], [10, 3, 3]);
  assert.deepEqual(new Set(score.results.map(item => item.kind)), new Set(["transitionTarget"]));
  writeSuite(root, { ...config, features: ["dispatch.feature"] });
  const partial = contract(results(root, 1, ...suite));
  assert.deepEqual(partial.report.diagnostics.map(item => item.code), ["SENSITIVITY_LOW", "MUTATIONS_LOW"]);
  assert.match(partial.message, /untested transitionTarget/);
  writeSuite(root, { ...config, mutationBudget: 0, thresholds: { mutations: 0 } });
  const empty = contract(results(root, 1, ...suite)).report;
  assert.equal(empty.diagnostics.at(-1)?.code, "MUTATIONS_MISSING");
  assert.equal(empty.mutations.percent, null);
  assert.equal(empty.sensitivity.percent, 100);
});

test("схема отклоняет неверные настройки мутаций", t => {
  const root = project(t);
  const cases: [object, string][] = [
    [{ mutationKinds: [] }, "mutationKinds"],
    [{ mutationKinds: ["removeCall", "removeCall"] }, "mutationKinds"],
    [{ mutationKinds: ["changeCounter"] }, "mutationKinds"],
    [{ mutationBudget: -1 }, "mutationBudget"], [{ mutationBudget: 1.5 }, "mutationBudget"],
    [{ stage: "gherkin", mutationBudget: 1 }, "contracts"],
    [{ stage: "graphs", mutationKinds: ["reverseOrder"] }, "contracts"],
    [{ thresholds: { mutations: 101 } }, "thresholds"],
  ];
  for (const [section, key] of cases) assert.ok(invalid(root, section).includes(key), key);
});

test("strong включает весь набор и раскрывает переопределённые параметры", t => {
  const root = project(t, "approval");
  const normal = contract(results(root, 0, ...suite, "--skip", "require-formalization")).report;
  assert.equal(normal.stage, "strong");
  assert.equal(normal.boundaries.percent, 100);
  assert.equal(normal.minimize.verified, true);
  assert.equal(normal.mutations.detected, 12);
  writeFileSync(join(root, "suite.json"), JSON.stringify({
    version: 1, typespec: { entries: ["main.tsp"] },
    contracts: { stage: "coverage", thresholds: { branches: 1 }, mutationBudget: 0 },
  }));
  const before = snapshot(root);
  const all = results(root, 0, "--strong", ...suite, "--skip", "require-formalization");
  assert.deepEqual(all.map(item => item.id), ["typespec", "contracts"]);
  const { overrides, ...strict } = contract(all).report;
  assert.deepEqual(new Set(overrides), new Set(["thresholds.branches", "mutationBudget", "stage"]));
  assert.deepEqual(strict, normal);
  assert.deepEqual(snapshot(root), before);
});

test("параметры анализа влияния и достижимости и их совместимость с этапами", t => {
  const root = project(t);
  writeSuite(root, { stage: "impact", targets: ["Parcel.Label.id"] });
  const { impact } = contract(results(root, 0, ...suite)).report;
  assert.equal(impact.total, 1);
  assert.deepEqual(impact.results[0].indirect, ["Parcel.dispatch"]);
  writeSuite(root, { stage: "reachability", depth: 1, explorationBudget: 0, specOnly: true });
  const { coverage, reachability } = contract(results(root, 0, ...suite)).report;
  assert.equal(coverage.reason, "spec-only");
  assert.equal(reachability.attempts, 0);
  for (const section of [
    { stage: "check", targets: ["Parcel.Label"] }, { stage: "impact", depth: 1 },
    { stage: "minimize", specOnly: true }, { stage: "strong", mutationBudget: 2 },
    { strong: true, thresholds: { states: 10 } }, { stage: "strong", strong: false },
    { stage: "termination", features: ["*.feature"] },
  ]) invalid(root, section);
});

test("формализация в наборе и отдельно, с источником ошибки и явным исключением", t => {
  const root = project(t), path = join(root, "main.tsp");
  const source = 'import "@spec-validation/contracts"; using Spec; namespace Wire;\n';
  writeFileSync(path, source + "op feed():void;");
  writeSuite(root, { stage: "formalization" });
  const { formalization } = contract(results(root, 0, ...suite)).report;
  assert.equal(formalization.operations.percent, 0);
  assert.equal(formalization.required, false);
  writeSuite(root, { requireFormalization: true, specOnly: true });
  const before = snapshot(root);
  const failure = contract(results(root, 1, ...suite));
  assert.match(failure.message, /Формализация, операции/);
  const error = failure.report.diagnostics[0];
  assert.deepEqual([error.code, error.operation], ["formalization.missing", "Wire.feed"]);
  assert.deepEqual(error.source, { file: "main.tsp", line: 2, column: 1 });
  assert.deepEqual(snapshot(root), before);
  writeFileSync(path, source + '@formalizationException("Внешний источник") op feed():void;');
  const exception = contract(results(root, 0, "--require-formalization", "--spec-only"));
  assert.match(exception.message, /Исключение Wire\.feed — Внешний источник/);
  assert.equal(exception.report.formalization.operations.percent, null);
  assert.equal(exception.report.coverage.reason, "spec-only");
});

test("формализация вместе со strong и несовместимые параметры", t => {
  const root = project(t);
  for (const section of [
    { requireFormalization: 1 }, { stage: "gherkin", requireFormalization: true },
    { stage: "formalization", features: ["*.feature"] },
  ]) invalid(root, section);
  assert.match(cli(root, 2, "--spec-only", "--strong").error ?? "", /strong/);
  const approval = project(t, "approval");
  const { report } = contract(results(approval, 1, "--strong", "--require-formalization"));
  assert.equal(report.formalization.operations.percent, 40);
  assert.equal(report.coverage.operations.percent, 100);
  assert.ok(report.diagnostics.length);
  assert.ok(report.diagnostics.every(item => item.code === "formalization.missing"));
});

test("без исполнения сценариев снимаются пороги набора, построение границ сохраняется", t => {
  const root = project(t, "approval");
  writeSuite(root, {
    stage: "all", features: ["approval.feature"], mutationKinds: ["replaceSource"], mutationBudget: 10,
    thresholds: { operations: 100, mutations: 100, sensitivity: 100, boundaries: 100 },
  });
  const overrides = ["mutationKinds", "mutationBudget", "thresholds.operations", "thresholds.mutations",
    "thresholds.sensitivity", "thresholds.boundaries"];
  for (const flag of ["--spec-only", "--skip=gherkin", "--skip=scenarios"]) {
    const { report } = contract(results(root, 0, ...suite, flag));
    const parse = flag === "--skip=scenarios";
    assert.deepEqual(report.features, parse ? ["approval.feature"] : []);
    assert.deepEqual(report.overrides, parse ? overrides : ["features", ...overrides]);
    assert.deepEqual(report.diagnostics, []);
    assert.equal(report.boundaries.total, 3);
    assert.equal(report.boundaries.percent, null);
    assert.equal(report.boundaries.reason, "no-scenarios");
  }
  const covered = contract(results(root, 0, ...suite, "--skip=coverage")).report;
  assert.deepEqual(covered.overrides, ["thresholds.operations"]);
  assert.equal(covered.boundaries.percent, 100);
  const explicit = contract(results(root, 1, ...suite, "--spec-only", "--threshold=operations=100",
    "--threshold=boundaries=100")).report;
  assert.deepEqual(explicit.diagnostics.map(d => d.code), ["COVERAGE_MISSING", "BOUNDARIES_MISSING"]);
});
