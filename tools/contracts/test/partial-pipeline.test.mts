import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { runValidation } from "../src/index.mjs";
import { causeDiagnostics } from "../src/partial-causes.mjs";

const healthySpec = `import "@spec-validation/contracts";
using Spec;
model Badge { note: string; }
namespace Dispatch {
  @protocol(State.Open, string, {terminal: [State.Closed]})
  enum State { Open, Closed }
  @requires(#{gt: #[#{path:"arg.count"}, 1]})
  @transition(State.Open, State.Closed, void)
  op close(count: int32): void;
}
`;
const brokenSpec = `namespace Archive {
  @requires(#{path:"arg.missing"})
  op store(item: Badge): void;
}
`;
const healthyFeature = `Feature: Dispatch
  Scenario: Close
    Given a Badge {"note":"record"} as record
    When I call Dispatch.close(count=2) as result
    Then result is void
    And state Dispatch.State.Closed
`;
const brokenFeature = `Feature: Archive
  Scenario: Store
    When I call Archive.store(item={"note":"record"}) as result
    Then result is void
  Scenario: Combined
    When I call Dispatch.close(count=2) as closed
    And I call Archive.store(item={"note":"record"}) as saved
    Then closed is void
    And saved is void
`;

async function project(t: TestContext, spec: string, features: Record<string, string> = {}) {
  const root = await mkdtemp(join(tmpdir(), "contracts-partial-"));
  t.after(() => rm(root, {recursive:true, force:true}));
  await writeFile(join(root, "main.tsp"), spec);
  for (const [file, text] of Object.entries(features)) await writeFile(join(root, file), text);
  return root;
}

test("независимые сценарии и анализ совпадают с отдельным пакетом при общем неуспехе", async t => {
  const isolated = await project(t, healthySpec, {"dispatch.feature": healthyFeature});
  const root = await project(t, healthySpec + brokenSpec, {"dispatch.feature": healthyFeature, "archive.feature": brokenFeature});
  for (const stage of ["all", "strong"] as const) {
    const separate = await runValidation({root:isolated, stage, graphs:true, requireFormalization:true});
    const report = await runValidation({root, stage, graphs:true, requireFormalization:true});
    const partial = report.partialAnalysis!;
    assert.equal(report.ok, false);
    assert.deepEqual(partial.operations, ["Dispatch.close"]);
    assert.deepEqual(partial.protocols, ["Dispatch.State"]);
    assert.deepEqual(report.scenarios.map(({name, status}) => [name, status]),
      [["Store", "parsed"], ["Combined", "parsed"], ["Close", "passed"]]);
    assert.deepEqual(report.scenarios.find(scenario => scenario.name === "Close"), separate.scenarios[0]);
    assert.deepEqual(partial.coverage, separate.coverage);
    assert.equal(report.coverage.status, "not-evaluated");
    assert.equal(report.metrics.operations, 2);
    assert.ok(report.graphs?.structural?.nodes.some(node => node.key === "Archive.store"));
    assert.deepEqual(report.graphs?.scenarios, separate.graphs?.scenarios);
    assert.deepEqual(report.dataflow, separate.dataflow);
    assert.deepEqual(report.system, separate.system);
    assert.deepEqual(report.termination, separate.termination);
    assert.deepEqual(report.boundaries, separate.boundaries);
    assert.deepEqual(report.reachability?.protocols, separate.reachability?.protocols);
    assert.ok(!report.diagnostics.some(diagnostic => diagnostic.code === "UNKNOWN_OPERATION" ||
      diagnostic.code === "UNKNOWN_TYPE" || diagnostic.code === "COVERAGE_LOW"));
    const bad = report.diagnostics.find(diagnostic => diagnostic.code === "condition.path")!;
    assert.ok(bad?.id);
    const cause = partial.blockedOperations[0].cause;
    assert.ok(partial.causes[cause].diagnosticIndices.includes(report.diagnostics.indexOf(bad)));
    assert.deepEqual(partial.blockedScenarios?.map(row => row.causes), [[cause], [cause]]);
    assert.deepEqual(report.diagnostics.find(item => item.code === "formalization.missing")?.dependsOn, [bad.id]);
  }
  const chosen = await runValidation({root, stage:"scenarios", features:["archive.feature"]});
  assert.deepEqual(chosen.features, ["archive.feature"]);
  const paths = chosen.partialAnalysis?.blockedScenarioPaths ?? [];
  assert.deepEqual(paths.map(path => [path.id, path.name, path.step?.index, path.step?.call?.operation]), [
    ["archive.feature:2", "Store", 0, "Archive.store"],
    ["archive.feature:5", "Combined", 1, "Archive.store"],
  ]);
  for (const path of paths) {
    assert.equal(path.kind, "dependency");
    assert.equal(path.distance, 1);
    assert.equal(path.step?.source.file, "archive.feature");
    assert.equal(path.anchor.kind, "rule");
    assert.equal(path.diagnostic.code, "condition.path");
    assert.equal(chosen.diagnostics[path.diagnostic.index].rule, path.anchor.id);
  }
});

test("общий неисправный тип блокирует сигнатуры и явное значение в сценарии", async t => {
  const expected = ["Items.read", "Shop.store"];
  const root = await project(t, `import "@spec-validation/contracts";
using Spec;
@invariant(#{path:"self.missing"}) model Shared { count: int32; }
namespace Items { @requires(true) op read(value: Shared): void; }
namespace Shop { @requires(true) op store(value: Shared): void; }
namespace Free { @requires(true) op close(): void; }
`, {"checks.feature": `Feature: Checks
  Scenario: Usable
    When I call Free.close() as result
    Then result is void
  Scenario: Affected signature
    When I call Items.read(value={"count":1}) as result
    Then result is void
  Scenario: Affected fixture
    Given a Shared {"count":1} as value
    When I call Free.close() as result
    Then result is void
  Scenario: No such call
    When I call Free.unknown() as result
    Then result is void
`});
  const report = await runValidation({root, stage:"scenarios"});
  assert.equal(report.ok, false);
  assert.deepEqual(report.partialAnalysis?.operations, ["Free.close"]);
  assert.deepEqual(report.partialAnalysis?.blockedOperations.map(row => row.id).sort(), expected);
  assert.deepEqual(report.scenarios.map(scenario => scenario.status), ["passed", "parsed", "parsed", "invalid"]);
  assert.equal(report.gherkin && "linked" in report.gherkin && report.gherkin.linked, true);
  assert.equal(report.partialAnalysis?.blockedScenarios?.length, 2);
  assert.deepEqual(report.partialAnalysis?.blockedScenarioPaths?.map(path =>
    [path.name, path.step?.action, path.step?.target.kind, path.step?.target.id]), [
    ["Affected signature", "call", "operation", "Items.read"],
    ["Affected fixture", "given", "type", "Shared"],
  ]);
  assert.equal(report.partialAnalysis?.coverage?.operations.total, 1);
  assert.equal(report.coverage.status, "not-evaluated");
  assert.equal(report.termination, undefined);
  assert.equal(report.dataflow, undefined);
  assert.deepEqual(report.diagnostics.map(diagnostic => diagnostic.code), ["condition.path", "UNKNOWN_OPERATION"]);
});

test("инвариант отдельной фикстуры проверяется при повторе за пределами целей оценок", async t => {
  const fixture = {"dispatch.feature":healthyFeature};
  const independent = await project(t, healthySpec, fixture);
  const spec = healthySpec.replace("model Badge", '@invariant(#{eq: #[#{path:"self.note"}, "record"]}) model Badge');
  const affected = await project(t, spec + brokenSpec, fixture);
  const clean = await runValidation({root:independent, stage:"all"});
  const report = await runValidation({root:affected, stage:"all"});
  assert.equal(report.scenarios[0].status, "passed");
  const extra = report.scenarios[0].hits!.conditions.find(rule => rule.startsWith("Badge@"));
  assert.ok(extra);
  assert.ok(!report.partialAnalysis?.rules.includes(extra));
  assert.deepEqual(report.partialAnalysis?.coverage, clean.coverage);
  assert.deepEqual(report.boundaries, clean.boundaries);
  assert.deepEqual(report.mutations, clean.mutations);
  assert.deepEqual(report.sensitivity, clean.sensitivity);
  assert.deepEqual(report.minimize, clean.minimize);
  assert.deepEqual(report.reachability, clean.reachability);

  await writeFile(join(affected, "dispatch.feature"), healthyFeature.replace('"record"', '"missing"'));
  const invalid = await runValidation({root:affected, stage:"scenarios"});
  assert.equal(invalid.scenarios[0].status, "invalid");
  assert.ok(invalid.diagnostics.some(diagnostic => diagnostic.code === "INVARIANT_FAILED" && diagnostic.rule === extra));
});

test("явный неисправный подтип блокирует фикстуру только там, где метка задаёт тип", async t => {
  const child = '{"$type":"Child","n":1,"tag":"x"}';
  const root = await project(t, `import "@spec-validation/contracts";
using Spec;
model Base { n: int32; }
@invariant(#{path:"self.missing"}) model Child extends Base { tag: string; }
model Envelope { rows: Base[]; }
model Raw { $type: string; dictionary: Record<string>; }
op handle(value: Envelope): Base;
op open(): void;
@snapshot(Base) op observe(): void;
`, {"checks.feature": `Feature: Fixture kinds
  Scenario: Ordinary marker field
    Given a Raw {"$type":"Child","dictionary":{"$type":"Child"}} as raw
    When I call open() as result
    Then result is void
  Scenario: Given subtype
    Given a Base ${child} as value
    When I call open() as result
    Then result is void
  Scenario: Nested input subtype
    When I call handle(value={"rows":[${child}]}) as result
    Then result is Base = {"n":1}
  Scenario: Result subtype
    When I call handle(value={"rows":[{"n":1}]}) as result
    Then result is Base = ${child}
  Scenario: Snapshot subtype
    Given snapshot before result = ${child}
    When I call observe() as result
    Then result is void
    And snapshot after result = {"n":1}
`});
  const report = await runValidation({root, stage:"scenarios"});
  assert.equal(report.ok, false);
  assert.deepEqual(report.scenarios.map(item => item.status), ["passed", "parsed", "parsed", "parsed", "parsed"]);
  const scope = report.partialAnalysis!;
  const causes = scope.blockedScenarios!.map(item => item.causes);
  assert.equal(causes.length, 4);
  assert.ok(causes.every(row => row.length === 1 && row[0] === causes[0][0]));
  const index = scope.causes[causes[0][0]].diagnosticIndices[0];
  assert.equal(report.diagnostics[index].code, "condition.path");
  assert.ok(!report.diagnostics.some(diagnostic => ["TYPE_MISMATCH", "RESULT_VALUE", "UNKNOWN_TYPE"].includes(diagnostic.code)));
});

test("неисправный подтип по дискриминатору блокирует простую и составную фикстуры", async t => {
  const root = await project(t, `import "@spec-validation/contracts";
using Spec;
model Base { kind: string; n: int32; }
@invariant(#{path:"self.missing"}) model Checked extends Base { kind: "checked"; tag: string; }
model Envelope { rows: Base[]; }
op handle(value: Envelope): void;
`, {"checks.feature": `Feature: Fixture kinds
  Scenario: Base accepts the value
    When I call handle(value={"rows":[{"kind":"checked","n":1}]}) as result
    Then result is void
  Scenario: Given subtype
    Given a Base {"kind":"checked","n":1,"tag":"x"} as value
    When I call handle(value={"rows":[$value]}) as result
    Then result is void
  Scenario: Bound discriminator
    Given a "checked" "checked" as kind
    Given a string "x" as tag
    When I call handle(value={"rows":[{"kind":$kind,"n":1,"tag":$tag}]}) as result
    Then result is void
`});
  const report = await runValidation({root, stage:"scenarios"});
  assert.deepEqual(report.scenarios.map(item => item.status), ["passed", "parsed", "parsed"]);
  const scope = report.partialAnalysis!;
  const [given, bound] = scope.blockedScenarios!;
  assert.equal(scope.blockedScenarios!.length, 2);
  assert.equal(given.causes.length, 1);
  assert.deepEqual(bound.causes, given.causes);
  const diagnostic = scope.causes[given.causes[0]].diagnosticIndices[0];
  assert.equal(report.diagnostics[diagnostic].code, "condition.path");
  const paths = scope.blockedScenarioPaths!;
  assert.deepEqual(paths.map(path => [path.id, path.step?.action, path.step?.index, path.step?.source.line]),
    [[given.id, "given", 0, 6], [bound.id, "call", 2, 12]]);
  for (const path of paths) {
    assert.equal(path.kind, "dependency");
    assert.deepEqual(path.step?.target, {kind:"type", id:"Checked"});
    assert.equal(path.step?.source.file, "checks.feature");
    assert.equal(path.step?.source.column, 5);
    assert.equal(path.start.id, "Checked");
    assert.equal(path.anchor.ruleKind, "invariant");
    assert.equal(path.diagnostic.index, diagnostic);
  }
  assert.deepEqual(paths[1].step?.call, {operation:"handle", alias:"result"});
});

test("частичная проверка выбирает подходящий вариант объединения по всей структуре", async t => {
  const root = await project(t, `import "@spec-validation/contracts";
using Spec;
model Base { kind: string; }
@invariant(#{path:"self.missing"}) model Child extends Base { kind: "x"; detail: string; more: string; }
model Valid { kind: "x"; detail: string; }
op run(value: Base | Valid): void;
`, {"checks.feature": `Feature: Fixture kinds
  Scenario: Literal fits Valid
    When I call run(value={"kind":"x","detail":"ok"}) as result
    Then result is void
  Scenario: Template fits Valid
    Given a "x" "x" as kind
    When I call run(value={"kind":$kind,"detail":"ok"}) as result
    Then result is void
  Scenario: Template needs Child
    Given a "x" "x" as kind
    When I call run(value={"kind":$kind,"detail":"ok","more":"details"}) as result
    Then result is void
`});
  const report = await runValidation({root, stage:"scenarios"});
  assert.deepEqual(report.scenarios.map(item => item.status), ["passed", "passed", "parsed"]);
  const scope = report.partialAnalysis!;
  const [blocked] = scope.blockedScenarios!;
  assert.equal(scope.blockedScenarios!.length, 1);
  assert.equal(blocked.id, report.scenarios[2].id);
  assert.equal(report.diagnostics[scope.causes[blocked.causes[0]].diagnosticIndices[0]].code, "condition.path");
});

test("полная блокировка сохраняет отдельную причину из фикстуры в плане исправлений", async t => {
  const spec = `import "@spec-validation/contracts";
using Spec;
model Base { n: int32; }
@invariant(#{path:"self.missing"}) model Child extends Base { tag: string; }
@requires(#{path:"arg.missing"}) op open(): void;
`;
  const root = await project(t, spec, {"checks.feature": `Feature: Fixture kinds
  Scenario: Given subtype
    Given a Base {"$type":"Child","n":1,"tag":"x"} as value
    When I call open() as result
    Then result is void
`});
  const report = await runValidation({root, stage:"priorities"});
  const scope = report.partialAnalysis!;
  assert.equal(scope.status, "blocked");
  assert.deepEqual(report.scenarios.map(item => item.status), ["parsed"]);
  const [scenario] = scope.blockedScenarios!;
  assert.equal(scenario.causes.length, 2);
  const [path] = scope.blockedScenarioPaths!;
  assert.equal(path.step?.call?.operation, "open");
  assert.equal(path.step?.target.kind, "operation");
  const causes = causeDiagnostics(scope.causes, scenario.causes);
  assert.deepEqual(causes.map(index => report.diagnostics[index].code), ["condition.path", "condition.path"]);
  assert.equal(report.priorities?.causes.filter(cause =>
    cause.blockedExamples.some(item => item.section === "scenarios" && item.target === scenario.id)).length, 2);
  assert.ok(report.priorities?.causes.every(cause =>
    cause.examples.every(item => item.section !== "scenarios")));

  await writeFile(join(root, "main.tsp"), spec.replace('#{path:"arg.missing"}', "true"));
  const fixed = await runValidation({root, stage:"priorities"});
  assert.equal(fixed.partialAnalysis?.status, "partial");
  assert.deepEqual(fixed.scenarios.map(item => item.status), ["parsed"]);
  assert.equal(fixed.partialAnalysis?.blockedScenarios?.[0].causes.length, 1);
});

test("шаг состояния объясняется через топологию протокола", async t => {
  const root = await project(t, healthySpec + `
namespace Archive {
  @requires(#{path:"arg.missing"})
  @transition(Dispatch.State.Open, Dispatch.State.Closed, void)
  op store(): void;
}
@requires(true) op check(): void;
`, {"state.feature": `Feature: State
  Scenario: Affected protocol
    Given state Dispatch.State.Open
    When I call check() as checked
    Then checked is void
`});
  const report = await runValidation({root, stage:"scenarios", features:["state.feature"]});
  assert.deepEqual(report.scenarios.map(item => item.status), ["parsed"]);
  const [path] = report.partialAnalysis!.blockedScenarioPaths!;
  assert.equal(path.kind, "dependency");
  assert.deepEqual(path.step?.target, {kind:"protocol", id:"Dispatch.State.Open"});
  assert.equal(path.start.kind, "protocol-topology");
  assert.equal(path.start.id, "Dispatch.State");
  assert.equal(path.edges[0].kind, "transition");
  assert.equal(path.edges[0].direction, "reverse");
  assert.equal(path.anchor.owner, "Archive.store");
  assert.equal(path.diagnostic.code, "condition.path");
});

test("локальная граница использует сигнатуру зависимого вызова без анализа его поведения", async t => {
  const root = await project(t, `import "@spec-validation/contracts";
using Spec;
enum Site { read }
@requires(#{path:"arg.missing"}) op read(): int32;
@call(Site.read, read)
@ensures(#{gt: #[#{path:"steps.Site.read.result"}, 1]})
op collect(): void;
`);
  const report = await runValidation({root, stage:"boundaries"});
  assert.equal(report.ok, false);
  assert.equal(report.partialAnalysis?.status, "blocked");
  assert.deepEqual(report.partialAnalysis?.local?.operations, ["collect"]);
  assert.deepEqual(report.partialAnalysis?.localSections, ["boundaries"]);
  assert.ok(report.boundaries && "points" in report.boundaries);
  assert.deepEqual(report.boundaries.unsupported, []);
  assert.deepEqual(report.boundaries.points.map(({operation, path, value}) => [operation, path, value]),
    [0, 1, 2].map(value => ["collect", "steps.Site.read.result", value]));
});

test("выполнимость и изменения запускаются локально при общем запрете, план объясняет блокировки", async t => {
  const root = await project(t, `import "@spec-validation/contracts";
using Spec;
enum Site { read }
model Reading { unit: string; }
@requires(#{path:"arg.missing"}) op read(): int32;
@call(Site.read, read)
@snapshot(Reading)
@ensures(#{unchanged: "data"})
op collect(): void;
`, {"checks.feature": `Feature: Checks
  Scenario: Read
    When I call read() as result
    Then result is int32
`});
  const report = await runValidation({root, stage:"all", targets:["read", "collect"]});
  assert.equal(report.ok, false);
  assert.equal(report.partialAnalysis?.status, "blocked");
  assert.deepEqual(report.partialAnalysis?.local?.operations, ["collect"]);
  assert.ok(report.partialAnalysis?.localSections?.includes("feasibility"));
  assert.ok(report.partialAnalysis?.localSections?.includes("changes"));
  assert.deepEqual(report.partialAnalysis?.blockedImpactTargets?.map(({id}) => id), ["read", "collect"]);
  assert.ok(report.feasibility && "results" in report.feasibility);
  assert.deepEqual(report.feasibility.results.map(({operation}) => operation), ["collect"]);
  assert.ok(report.changes && "totals" in report.changes);
  assert.equal(report.changes.totals.preserved, 1);
  assert.ok(report.priorities && report.priorities.status !== "not-evaluated");

  const phases: string[] = [];
  const plan = await runValidation({root, stage:"priorities"}, {phase: name => phases.push(name)});
  assert.equal(plan.ok, false);
  assert.deepEqual(phases, ["input", "compile", "check", "scenarios", "priorities"]);
  assert.equal(plan.partialAnalysis?.blockedScenarios?.length, 1);
  assert.ok(plan.priorities && plan.priorities.status !== "not-evaluated");
  assert.equal(plan.feasibility, undefined);
  assert.equal(plan.changes, undefined);
});

test("выбор этапа, область влияния и повторная проверка с кешем компиляции", async t => {
  const root = await project(t, healthySpec + brokenSpec, {"dispatch.feature": healthyFeature});
  const phases: string[] = [];
  const hooks = {phase: (name: string) => phases.push(name)};
  const check = await runValidation({root, stage:"check"}, hooks);
  assert.equal(check.ok, false);
  assert.equal(check.partialAnalysis, undefined);
  assert.deepEqual(phases, ["input", "compile", "check"]);
  phases.length = 0;
  const focused = await runValidation({root, operation:"Dispatch.close"}, hooks);
  assert.equal(focused.ok, true);
  assert.equal(focused.partialAnalysis, undefined);
  assert.deepEqual(phases, ["input", "compile", "check", "quality"]);

  const options = {root, stage:"impact", targets:["Archive.store", "Dispatch.close"], graphs:true};
  const direct = await runValidation(options);
  assert.deepEqual(direct.partialAnalysis?.sections, ["scenarios", "coverage", "impact"]);
  assert.deepEqual(direct.partialAnalysis?.blockedImpactTargets?.map(row => row.id), ["Archive.store"]);
  assert.ok(direct.impact && "results" in direct.impact && direct.impact.results.length === 1);
  assert.ok(!direct.diagnostics.some(item => item.code === "impact.unknown"));
  assert.equal(direct.complexity, undefined);

  const failedCache = join(root, "invalid.cache");
  const invalid = await runValidation({root, prepare:failedCache});
  assert.equal(invalid.cache, undefined);
  await assert.rejects(readFile(failedCache), {code:"ENOENT"});
  const file = join(root, "compiled.cache");
  const compile = await runValidation({root, stage:"compile", prepare:file});
  assert.equal(compile.cache?.status, "created");
  const {cache, ...cached} = await runValidation({...options, prepared:file});
  assert.equal(cache?.status, "reused");
  assert.deepEqual(cached, direct);
});
