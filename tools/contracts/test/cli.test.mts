import { test, type TestContext } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtemp, open, readdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { MultiDirectedGraph } from "graphology";
import { assessMutations, compareReports, compileSpec, mutationKinds, runValidation, InputError, vocabulary } from "@spec-validation/contracts";

const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
const example = fileURLToPath(new URL("../examples/dispatch/", import.meta.url));

test("CLI сравнивает сохранённые отчёты без компиляции и проверяет входные файлы", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "contracts-saved-"));
  t.after(() => rm(cwd, {recursive:true, force:true}));
  const entry = join(cwd, "main.tsp");
  await writeFile(entry, `import "@spec-validation/contracts";
    const Formula = #{eq: #[#{add: #[1, 2, 3]}, 3]};
    @Spec.ensures(Formula) op decode(): void;`);
  const report = await runValidation({root:cwd, stage:"check"});
  assert.equal(report.ok, false);
  assert.ok(report.diagnostics.some(item => item.code === "condition.arity"));
  await rm(entry);
  const json = JSON.stringify(report);
  await writeFile(join(cwd, "старый отчёт.json"), json);
  await writeFile(join(cwd, "новый отчёт.json"), json);
  const paths = ["старый отчёт.json", "новый отчёт.json"];
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], {cwd, encoding:"utf8", timeout:10_000});
  const result = run("--format=json", "--compare", ...paths);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.deepEqual(JSON.parse(result.stdout), compareReports(report, report));
  assert.match(run("--compare", ...paths).stdout, /Сохранено сообщений/);
  assert.match(run("--help").stdout, /--compare BEFORE AFTER/);
  for (const extra of ["--help", "--vocabulary", "--graphs", "--stage=check", "--root=."]) {
    const invalid = run("--compare", ...paths, extra);
    assert.equal(invalid.status, 2, extra);
    assert.match(invalid.stderr, /--compare/);
  }
  await writeFile(join(cwd, "broken.json"), "{");
  const large = await open(join(cwd, "too-large.json"), "w");
  try { await large.truncate(4 * 1024 * 1024 * 1024 + 1); }
  finally { await large.close(); }
  for (const [path, reason] of [["missing.json", /Новый отчёт/], ["broken.json", /JSON/], [".", /обычный файл/],
    ["too-large.json", /4 ГиБ/], ...(process.platform === "win32" ? [] : [["/dev/null", /обычный файл/]])] as [string, RegExp][]) {
    const invalid = run("--compare", paths[0], path, "--format", "json");
    assert.equal(invalid.status, 2, invalid.stderr + invalid.stdout);
    assert.match(JSON.parse(invalid.stdout).error, reason);
  }
});

test("автономный словарь шагов совпадает с публичным API", () => {
  const run = (format: "text" | "json") => spawnSync(process.execPath, [cli, "--vocabulary", "--format", format],
    {encoding:"utf8", timeout: 30000});
  const json = run("json"), text = run("text");
  assert.equal(json.status, 0);
  assert.equal(text.status, 0);
  assert.deepEqual(JSON.parse(json.stdout), vocabulary);
  for (const item of vocabulary) {
    for (const field of ["en","ru","relation"]) assert.ok(text.stdout.includes(item[field]));
  }
});
const spec = `import "@spec-validation/contracts";
using Spec;
namespace Shop;
@protocol(State.Free, string, {terminal:[State.Sold]})
enum State { Free, Sold }
@transition(State.Free, State.Sold, void)
op buy(): void;
`;

function command(root: string, expected: number, ...args: string[]) {
  const proc = spawnSync(process.execPath, [cli, "--root", root, "--format", "json", ...args],
    {encoding:"utf8", timeout: 30000});
  assert.equal(proc.status, expected, proc.stderr + proc.stdout);
  const report = JSON.parse(proc.stdout);
  assert.equal(report.ok, expected === 0);
  return report;
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "магазин тест-"));
  t.after(() => rm(root, {recursive:true,force:true}));
  await writeFile(join(root,"main.tsp"), spec);
  return root;
}

test("CLI разделяет ошибки разных путей, определений и специализаций", async t => {
  const root = await fixture(t);
  await writeFile(join(root, "main.tsp"), `import "@spec-validation/contracts"; using Spec; namespace Pages;
@invariant(#{and: #[#{exists: #{path:"self.unset"}}, #{exists: #{path:"self.other"}}]})
@invariant(#{absent: #{path:"self.unset"}})
model Page<T> { value:T; }
alias Text = Page<string>;
alias Flag = Page<boolean>;`);
  const {diagnostics, conditionGroups} = command(root, 1, "--stage", "check");
  assert.deepEqual(diagnostics.map(d => d.code), Array(6).fill("condition.path"));
  assert.equal(new Set(diagnostics.map(d => d.rule)).size, 4);
  assert.deepEqual(new Set(diagnostics.map(d => d.owner)), new Set(["Pages.Page<string>", "Pages.Page<boolean>"]));
  assert.deepEqual(conditionGroups, diagnostics.map(({ conditionOrigin }, index) => ({
    definition: conditionOrigin.definition, diagnosticIndices: [index],
  })));
  const api = await runValidation({ root, stage: "check" });
  assert.deepEqual(api.conditionGroups, conditionGroups);
  assert.deepEqual(api.diagnostics, diagnostics);
  const proc = spawnSync(process.execPath, [cli, "--root", root, "--stage", "check", "--format", "text"],
    {encoding:"utf8", timeout:30000});
  assert.equal(proc.status, 1);
  const lines = proc.stderr.trim().split("\n");
  assert.equal(lines.length, 12);
  for (const [index, {conditionOrigin: {definition, use, expressionPath}, conditionPath, owner}] of diagnostics.entries()) {
    assert.equal(lines[index * 2], `error condition.path main.tsp:${definition.line}:${definition.column} Неизвестный путь ${conditionPath.path}`);
    assert.equal(lines[index * 2 + 1], `  Применение main.tsp:${use.line}:${use.column} (${expressionPath}) — ${owner}`);
  }
});

test("Node API и CLI без Gherkin, порог нельзя зачесть автоматически", async t => {
  const root = await fixture(t);
  const ir = await compileSpec({root, entries:["main.tsp"]});
  assert.equal(ir.operations[0].id, "Shop.buy");
  const check = await runValidation({root, stage: "check"});
  assert.equal(check.ok, true);
  assert.equal(check.metrics.protocols["Shop.State"].nodes, 2);
  assert.equal(check.coverage.status, "not-evaluated");
  const all = command(root, 0);
  assert.equal(all.coverage.status, "not-evaluated");
  assert.equal(all.sensitivity.status, "not-evaluated");
  assert.equal(all.mutations.status, "not-evaluated");
  const noScore = await runValidation({root, stage:"all", thresholds:{mutations:0}});
  assert.equal(noScore.ok, false);
  assert.equal(noScore.diagnostics.at(-1).code, "MUTATIONS_MISSING");
  const bad = command(root, 1, "--stage", "all", "--threshold", "operations=10");
  assert.equal(bad.diagnostics.at(-1).code, "COVERAGE_MISSING");
  assert.deepEqual(await readdir(root), ["main.tsp"]);
});

test("JSON графов импортируется обратно в Graphology", () => {
  const report = command(example, 0, "--stage", "graphs");
  assert.deepEqual(Object.keys(report.graphs), ["structural","data","behavior"]);
  for (const [name, graph] of Object.entries(report.graphs)) {
    const restored = MultiDirectedGraph.from(graph);
    assert.equal(restored.order, report.metrics[name].nodes);
    assert.equal(restored.size, report.metrics[name].edges);
    assert.ok(restored.size > 0);
  }
  assert.equal(report.scenarios.length, 0);
});

test("полное покрытие и контролируемая подмена состояния, частичный набор и отсечка", async () => {
  const all = await runValidation({root: example, stage: "coverage", thresholds: {operations:100}, graphs:true});
  assert.equal(all.ok, true, JSON.stringify(all.diagnostics));
  assert.equal(all.sensitivity.status, "evaluated");
  assert.equal(all.sensitivity.detected, 3);
  assert.equal(all.mutations.byKind.transitionTarget.detected, 3);
  assert.ok(all.graphs.scenarios.nodes.length);
  const partial = await runValidation({root: example, stage:"coverage", features:["dispatch.feature"]});
  assert.equal(partial.sensitivity.status, "partial");
  assert.ok(partial.sensitivity.untested > 0);
  const low = command(example, 1, "--stage", "all", "--feature", "dispatch.feature", "--threshold", "transitions=100");
  assert.equal(low.diagnostics.at(-1).code, "COVERAGE_LOW");
  assert.ok(low.coverage.transitions.missing.length);
  assert.equal(low.sensitivity.status, "partial");
});

test("полное покрытие переходов не подтверждает чувствительность к подмене", async t => {
  const root = await fixture(t);
  const threshold = {root, stage:"all", thresholds:{sensitivity:100}};
  const missing = await runValidation(threshold);
  assert.equal(missing.diagnostics.at(-1).code, "SENSITIVITY_MISSING");
  const feature = join(root, "shop.feature");
  const steps = "Feature: Shop\n Scenario: Buy\n  When I call Shop.buy() as x\n";
  await writeFile(feature, steps + "  Then x is void\n");
  const weak = command(root, 1, "--stage", "all", "--threshold", "sensitivity=100");
  assert.equal(weak.coverage.transitions.percent, 100);
  assert.equal(weak.sensitivity.survived, 1);
  assert.equal(weak.diagnostics.at(-1).code, "SENSITIVITY_LOW");
  await writeFile(feature, steps + "  Then state Shop.State.Sold\n");
  const strong = await runValidation(threshold);
  assert.equal(strong.ok, true);
  assert.equal(strong.sensitivity.detected, 1);
});

test("Gherkin разбирается даже после ошибки компиляции или блокировки сценария", async t => {
  const root = await fixture(t);
  await writeFile(join(root,"main.tsp"), spec.replace("op buy()", "op buy(p: Missing)"));
  await writeFile(join(root,"buy.feature"), "Feature: Shop\n Scenario: Buy\n  When I call Shop.buy() as x\n  Then x is void\n");
  const parsed = await runValidation({root, stage:"gherkin"});
  assert.equal(parsed.ok, true);
  assert.equal(parsed.scenarios.length, 1);
  const invalid = await runValidation({root, stage:"all"});
  assert.equal(invalid.ok, false);
  assert.equal(invalid.diagnostics[0].code, "invalid-ref");
  assert.equal(invalid.coverage.status, "not-evaluated");
  assert.deepEqual(invalid.scenarios.map(item => item.status), ["parsed"]);
  await writeFile(join(root,"main.tsp"), spec.replace("op buy()", "@requires(false) op buy()"));
  assert.equal((await runValidation({root,stage:"compile"})).ok, true);
  const broken = await runValidation({root, stage:"all"});
  assert.equal(broken.ok, false);
  assert.ok(broken.diagnostics.some(d => d.code === "condition.contradiction"));
  assert.equal(broken.coverage.status, "not-evaluated");
  assert.deepEqual(broken.scenarios.map(item => item.status), ["parsed"]);
  const scope = broken.partialAnalysis!;
  const cause = scope.blockedOperations.find(item => item.id === "Shop.buy")!.cause;
  assert.deepEqual(scope.blockedScenarios, [{id:broken.scenarios[0].id, causes:[cause]}]);
  assert.ok(scope.causes[cause].diagnosticIndices.some(index => broken.diagnostics[index].code === "condition.contradiction"));
  const args = ["--stage", "scenarios", "--feature", "buy.feature"];
  const json = command(root, 1, ...args);
  assert.equal(json.partialAnalysis.blockedScenarioPaths[0].step.call.operation, "Shop.buy");
  assert.equal(json.partialAnalysis.blockedScenarioPaths[0].diagnostic.code, "condition.contradiction");
  const [replay] = json.partialAnalysis.scenarioReplays;
  assert.equal(replay.status, "blocked");
  assert.equal(replay.target.id, "Shop.buy");
  const text = spawnSync(process.execPath, [cli, "--root", root, ...args], {encoding:"utf8", timeout:10_000});
  assert.equal(text.status, 1, text.stderr);
  assert.match(text.stdout, /Buy \(buy\.feature:3:\d+\).*Shop\.buy as x.*condition\.contradiction/);
  assert.match(text.stdout, /Buy \(buy\.feature:2:\d+\).*заблокирован.*SCENARIO_REPLAY_BLOCKED/);
});

test("CLI, ESM и общая проверка дают одинаковую оценку для выбранных видов мутаций", async () => {
  const kinds = ["transitionTarget","invertCondition"];
  assert.equal(mutationKinds.length, 6);
  const ir = await compileSpec({root: example, entries:["main.tsp"]});
  const run = await runValidation({root: example, stage:"mutations", mutationKinds:kinds, mutationBudget:50});
  assert.equal(run.ok, true, JSON.stringify(run.diagnostics));
  assert.deepEqual(run.mutations, assessMutations(ir, run.scenarios, {kinds, budget:50}));
  const cliRun = command(example, 0, "--stage", "mutations", "--mutation-budget=50",
    "--mutation-kind", "transitionTarget", "--mutation-kind", "invertCondition", "--threshold", "mutations=1");
  assert.deepEqual(cliRun.mutations, JSON.parse(JSON.stringify(run.mutations)));
  assert.equal(cliRun.mutations.budget, 50);
  assert.deepEqual(new Set(cliRun.mutations.results.map(v => v.kind)), new Set(kinds));
  assert.equal(cliRun.sensitivity.detected, 3);
  const low = command(example, 1, "--stage", "coverage", "--feature", "dispatch.feature",
    "--mutation-kind", "transitionTarget", "--threshold", "mutations=66.67", "--threshold", "states=100");
  assert.deepEqual(low.diagnostics.map(d => d.code), ["COVERAGE_LOW","MUTATIONS_LOW"]);
  assert.equal(low.mutations.detected, 2);
  assert.equal(low.mutations.total, 3);
  assert.equal(low.mutations.untested, 1);
});

test("отчёт различает пропущенную мутацию, исчерпание бюджета и исходную ошибку", async t => {
  const root = await fixture(t);
  const steps = "Feature: Shop\n Scenario: Buy\n  When I call Shop.buy() as x\n  Then x is void\n";
  await writeFile(join(root,"shop.feature"), steps);
  const weak = await runValidation({root, stage:"all", thresholds:{sensitivity:1, mutations:1}});
  assert.deepEqual(weak.diagnostics.map(d => d.code), ["SENSITIVITY_LOW","MUTATIONS_LOW"]);
  assert.equal(weak.mutations.survived, 1);
  assert.equal(weak.mutations.percent, 0);
  const proc = spawnSync(process.execPath, [cli,"--root",root,"--stage","mutations"],
    {encoding:"utf8", timeout: 30000});
  assert.equal(proc.status, 0, proc.stderr);
  assert.match(proc.stdout, /survived transitionTarget Shop\.buy@transition:/);
  const zero = command(root, 1, "--stage", "all", "--mutation-budget", "0", "--threshold", "mutations=0");
  assert.equal(zero.diagnostics.at(-1).code, "MUTATIONS_MISSING");
  assert.equal(zero.mutations.percent, null);
  assert.equal(zero.mutations.replays, 0);
  assert.equal(zero.mutations.truncated, true);
  assert.equal(zero.sensitivity.survived, 1);
  const empty = await runValidation({root, stage:"all", mutationKinds:["replaceSource"], thresholds:{mutations:0}});
  assert.equal(empty.diagnostics.at(-1).code, "MUTATIONS_MISSING");
  await writeFile(join(root,"bad.feature"), steps.replace("x is void", "x is int32"));
  const broken = await runValidation({root, stage:"all"});
  assert.equal(broken.ok, false);
  assert.ok(broken.diagnostics.some(d => d.code === "INVALID_OUTCOME"));
  assert.deepEqual(broken.mutations, {status:"not-evaluated", reason:"scenario-error"});
});

test("параметры мутаций требуют корректного этапа, списка и лимита", async t => {
  const root = await fixture(t);
  const reject = (opts: Record<string, unknown>, reason: RegExp) => assert.rejects(runValidation({root,...opts}),
    err => err instanceof InputError && reason.test(err.message));
  await reject({stage:"mutations"}, /хотя бы один файл \.feature/);
  for (const kinds of [[], ["removeCall","removeCall"], "removeCall", ["unknown"], Array(1)]) {
    await reject({mutationKinds:kinds}, /mutationKinds/);
  }
  for (const budget of [Number.MAX_SAFE_INTEGER+1, 1.5, null, -1]) {
    await reject({mutationBudget:budget}, /mutationBudget/);
  }
  await reject({stage:"check",mutationBudget:0}, /настройки мутаций/);
  await reject({stage:"gherkin",mutationKinds:["removeCall"]}, /настройки мутаций/);
  await reject({thresholds:{mutations:101}}, /порог вне/);
  for (const args of [["--mutation-budget=1.5"], ["--mutation-budget=1","--mutation-budget=2"],
    ["--mutation-kind=oops"]]) {
    assert.equal(command(root, 2, ...args).diagnostics[0].code, "INPUT");
  }
});

test("некорректные пути, этапы, показатели и конфликтующие фильтры", async t => {
  const root = await fixture(t);
  for (const opts of [{entries:["../main.tsp"]}, {stage:"missing"}, {thresholds:{oops:10}},
    {stage:"check",features:["x"]}, {stage:"gherkin",entries:["main.tsp"]}, {stage:"coverage"}]) {
    await assert.rejects(runValidation({root,...opts}), InputError);
  }
  assert.equal(command(root, 2, "--threshold", "outcomes=101").diagnostics[0].code, "INPUT");
  assert.equal(command(root, 2, "--unknown").diagnostics[0].code, "INPUT");
});
