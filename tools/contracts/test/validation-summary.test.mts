import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { runValidation, type Diagnostic, type ValidationReport } from "@spec-validation/contracts";
import { summarizeValidation, validationSummaryLines, validationVerdictLines } from "../src/validation-summary.mjs";

test("доля 1003 из 1004 относится только к наличию правил", () => {
  const operations = {declared:1004, total:1004, covered:1003, percent:100 * 1003 / 1004,
    evidence:[], exempt:[], missing:[{id:"Example.missing", reason:"no-rule" as const}]};
  const empty = {declared:0, total:0, covered:0, percent:null, evidence:[], exempt:[], missing:[]};
  const skipped = {status:"not-evaluated", reason:"no-scenarios"} as const;
  const report: ValidationReport = {stage:"strong", strong:true, ok:false, metrics:{}, diagnostics:[], entries:[],
    features:[], scenarios:[], coverage:skipped, sensitivity:skipped, mutations:skipped,
    formalization:{status:"evaluated", required:true, operations, models:empty, properties:empty},
    completeness:{status:"not-evaluated", reason:"skip:completeness"}};
  const summary = summarizeValidation(report, {staticDiagnostics:[], scenarioReason:"no-scenarios"});
  assert.deepEqual(summary.descriptionCompleteness,{status:"not-evaluated", reason:"skip:completeness"});
  assert.deepEqual(summary.scenarioCoverage,skipped);
  assert.deepEqual(summary.verification.confirmed,[]);
  const lines = [...validationSummaryLines(summary)];
  assert.deepEqual(lines.filter(line=>line.includes("1003/1004")),
    ["  Формализация, операции — 1003/1004 (99.90%), пропущено 1, исключено 0"]);
  assert.deepEqual(lines.join("\n").match(/\d+\.\d+%/g),["99.90%"]);
});

test("сводка выполнимости считает все противоречия при сокращении диагностик", () => {
  const code = "feasibility.impossible";
  const errors: Diagnostic[] = Array.from({length:128}, (_, index) => ({code, severity:"error" as const,
    value:`Rejected${index}`, message:"Постусловия исключают объявленный отказ"}));
  errors.push({code, severity:"error", value:22, message:"Других объявленных отказов, исключённых постусловиями, — 22"});
  const diagnostics = [{code, severity:"warning" as const, value:10, message:"Других исключённых отказов — 10"}, ...errors];
  const skipped = {status:"not-evaluated"} as const;
  const report: ValidationReport = {stage:"feasibility", strong:false, ok:false, metrics:{}, diagnostics,
    entries:[], features:[], scenarios:[], coverage:skipped, sensitivity:skipped, mutations:skipped,
    feasibility:{status:"evaluated", total:160, possible:0, impossible:160, unknown:0, results:[], diagnostics}};
  const summary = summarizeValidation(report);
  const finding = summary.verification.violations.find(item => item.check === "feasibility");
  assert.equal(finding?.count, 150);
  assert.equal(summary.verification.checks.feasibility.errors, 129);
  assert.deepEqual(finding?.diagnosticIndices, errors.map((_, index) => index + 1));
  assert.match([...validationVerdictLines(summary)].join("\n"), /Противоречия объявленных отказов с постусловиями \(150\)/);
});

test("заключение отделяет неполный вход от доказанного пропуска и считает все исходы", async t => {
  const root = await mkdtemp(join(tmpdir(), "spec-validation-summary-"));
  t.after(() => rm(root, {recursive:true, force:true}));
  const outcomes = Array.from({length:257}, (_, index) => index).join(" | ");
  await writeFile(join(root, "main.tsp"), `import "@spec-validation/contracts";
using Spec;
namespace Review;
@protocol(Phase.Ready) enum Phase { Ready }
@invariant(#{gt: #[#{path:"self.n"}, 10]}) model Document { @maxValue(5) n: int32; }
@transition(Phase.Ready, Phase.Ready, void, {}, #{path:"arg.a"})
@transition(Phase.Ready, Phase.Ready, void, {}, #{path:"arg.b"})
op guarded(a: boolean, b: boolean, document: Document): void;
@transition(Phase.Ready, Phase.Ready, 0) op many(): ${outcomes};
@requires(true) @transition(Phase.Ready, Phase.Ready, 0) op limited(): ${outcomes};
@outcome(Phase.Ready, void, "allowed") op declared(): void;`);
  const report = await runValidation({root, stage:"check"});
  const gap = report.diagnostics.find(d => d.code === "transition.gap");
  assert.equal(gap?.reason, "incomplete-input");
  assert.equal(gap?.witness, undefined);
  const missing = new Map(report.diagnostics.filter(d => d.code === "transition.missing")
    .map(d => [d.operation, d.transitionMissing]));
  assert.deepEqual(missing.get("Review.many"), {total:256, allowed:0, unknown:256, limited:0});
  assert.deepEqual(missing.get("Review.limited"), {total:256, allowed:0, unknown:0, limited:256});
  assert.deepEqual(missing.get("Review.declared"), {total:1, allowed:1, unknown:0, limited:0});
  assert.equal(report.transitionOutcomes?.filter(row => row.operation === "Review.many").length, 12);
  const {verification} = report.summary!;
  assert.equal(verification.unknown.find(row => row.reason === "incomplete-input")?.count, 1);
  assert.equal(verification.unknown.find(row => row.label === "Исходы без перехода и без доказанного запрета")?.count, 256);
  const missingLimit = verification.limits.find(row => row.label === "Исходы без перехода, анализ которых достиг предела");
  assert.equal(missingLimit?.count, 256);
  const missingIndex = report.diagnostics.findIndex(d => d.code === "transition.missing" && d.reason === "limit");
  const outcomeIndex = report.diagnostics.findIndex(d => d.code === "transition.outcome-limit" && d.operation === "Review.limited");
  assert.ok(missingIndex >= 0 && outcomeIndex >= 0);
  assert.deepEqual(missingLimit?.diagnosticIndices, [missingIndex]);
  const outcomeLimit = verification.limits.find(row => row.reason === "limit");
  assert.equal(outcomeLimit?.count, 1);
  assert.deepEqual(outcomeLimit?.diagnosticIndices, [outcomeIndex]);
  const {omissions} = report.summary!;
  const gapIndex = report.diagnostics.indexOf(gap!);
  assert.ok(omissions?.some(item => item.reason === "incomplete-input" && item.sections.includes("check") &&
    item.diagnosticIndices?.includes(gapIndex)));
  const limitOmissions = omissions?.filter(item => item.kind === "limit" && item.sections.includes("check"));
  assert.deepEqual(limitOmissions?.map(({reason, diagnosticIndices}) => [reason, diagnosticIndices]), [
    ["transition-limit", [missingIndex]], ["limit", [outcomeIndex]],
  ]);
  assert.match([...validationVerdictLines(report.summary!, report.diagnostics)].join("\n"),
    /Проверки исходов, достигшие предела \(1\)/);
  assert.match([...validationSummaryLines(report.summary!, report.diagnostics)].join("\n"),
    /Причина неполной проверки \(limit\) — check\n.*\(transition\.outcome-limit\)/);
  assert.equal(verification.violations.find(row => row.label === "Явно разрешённые исходы без перехода")?.count, 1);
  assert.ok(verification.violations.every(row => row.label !== "Входы без действующей охраны"));
});

test("заключение различает граф статической проверки и объявленные переходы", async t => {
  const root = await mkdtemp(join(tmpdir(), "spec-validation-topology-"));
  t.after(() => rm(root, {recursive:true, force:true}));
  await writeFile(join(root, "main.tsp"), `import "@spec-validation/contracts";
using Spec;
namespace Courier;
@protocol(Status.Waiting, string, {terminal: [Status.Sent]}) enum Status { Waiting, Sent }
@ensures(#{inState:"Courier.Status.Waiting"})
@transition(Status.Waiting, Status.Sent, int32)
@transition(Status.Waiting, Status.Waiting, void)
op transmit(): int32 | void;`);
  const report = await runValidation({root, stage:"termination"});
  assert.ok(report.diagnostics.some(d => d.code === "condition.contradiction"));
  assert.deepEqual(report.metrics.protocols?.["Courier.Status"]?.unreachable, ["Courier.Status.Sent"]);
  assert.ok(report.termination && "protocols" in report.termination);
  assert.deepEqual(report.termination.protocols["Courier.Status"]?.openCycles, [["Courier.Status.Waiting"]]);
  const verdict = [...validationVerdictLines(report.summary!, report.diagnostics)].join("\n");
  assert.match(verdict, /Структурно недостижимые состояния по графу статической проверки \(1\)/);
  assert.match(verdict, /Циклы без подтверждения завершимости при наличии выхода по объявленным переходам \(1\)/);
  assert.ok(report.summary!.verification.confirmed.every(row => row.check !== "termination"));
});

test("провал сценария виден отдельно от состоявшегося покрытия", async t => {
  const root = await mkdtemp(join(tmpdir(), "spec-validation-summary-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(join(root,"main.tsp"),"op run():void;");
  await writeFile(join(root,"run.feature"),`Feature: Run
  Scenario: Accepted outcome
    When I call run() as result
    Then result is void
  Scenario: Bad outcome
    When I call run() as result
    Then result is string
`);
  const report = await runValidation({root, stage:"scenarios"});
  assert.equal(report.ok,false);
  assert.deepEqual(report.scenarios.map(s=>s.status),["passed","invalid"]);
  const {verification, scenarioCoverage} = report.summary!;
  assert.deepEqual(verification.checks.scenarios,{status:"partial", reason:"scenario-error"});
  assert.ok(verification.confirmed.some(row=>row.check==="scenarios" && row.count===1));
  assert.ok(verification.violations.some(row=>row.check==="scenarios" && row.count===1));
  assert.equal(scenarioCoverage.status,"partial");
  assert.deepEqual(scenarioCoverage.metrics.operations,{total:1, covered:1, percent:100});
  const cause = report.summary!.omissions!.find(item => item.reason === "scenario-error");
  assert.ok(cause?.diagnosticIndices?.length);
  assert.ok(cause.sections.includes("scenarios"));
  assert.equal(cause.kind, "diagnostic");
});

test("барьер check имеет собственные причины и учитывает действительно выполненные проверки", async t => {
  const root = await mkdtemp(join(tmpdir(), "spec-validation-omissions-"));
  t.after(() => rm(root, {recursive:true, force:true}));
  await writeFile(join(root, "main.tsp"), `import "@spec-validation/contracts";
@Spec.requires(#{path:"arg.missing"}) op run(ok: boolean): void;
op other(): void;`);
  await writeFile(join(root, "run.feature"), `Feature: Run
  Scenario: Run
    When I call run(ok=true) as result
    Then result is void
`);
  const strong = await runValidation({root});
  assert.equal(strong.ok, false);
  assert.deepEqual(strong.partialAnalysis?.operations, ["other"]);
  assert.deepEqual(strong.summary!.scenarioCoverage, {status:"not-evaluated", reason:"check-error"});
  const gate = strong.summary!.omissions!.filter(item => item.kind === "global-gate");
  assert.equal(gate.length, 1);
  assert.equal(gate[0].reason, "check-error");
  assert.ok(["scenarios", "coverage", "sensitivity", "mutations", "minimize"]
    .every(section => gate[0].sections.includes(section)));
  assert.ok(["gherkin", "formalization", "check", "completeness", "dataflow", "resources", "termination"]
    .every(section => !gate[0].sections.includes(section)));
  const scoped = strong.summary!.omissions!.find(item => item.reason === "partial-analysis" && item.scope === "connected");
  assert.deepEqual(scoped?.sections, strong.partialAnalysis?.sections);
  assert.ok(["dataflow", "resources", "termination"].every(section => scoped?.sections.includes(section)));
  assert.equal(strong.summary!.verification.checks.resources.scope, "connected");
  assert.deepEqual(strong.summary!.omissions!.find(item => item.reason === "blocked-dependencies")?.diagnosticIndices,
    gate[0].diagnosticIndices);
  const causes = gate[0].diagnosticIndices!.map(index => strong.diagnostics[index]);
  assert.deepEqual(causes.map(item => item.code), ["condition.path"]);
  assert.ok(causes[0].id);
  const missing = strong.diagnostics.filter(diagnostic => diagnostic.code === "formalization.missing");
  assert.deepEqual(missing.find(item => item.operation === "run")?.dependsOn, [causes[0].id]);
  assert.equal(missing.find(item => item.operation === "other")?.dependsOn, undefined);

  for (const entry of ["../src/cli.mjs", "../../validators/validate.mjs"]) {
    const cli = fileURLToPath(new URL(entry, import.meta.url));
    const args = entry.includes("validators") ? ["--check", "contracts"] : [];
    const result = spawnSync(process.execPath, [cli, "--root", root, ...args], {encoding:"utf8", timeout:30000});
    assert.equal(result.status, 1, result.stderr || result.stdout);
    const text = result.stdout + result.stderr;
    assert.match(text, /Общий запрет запуска \(check-error\).*coverage/);
    assert.match(text, /Проверка ограничена доступной областью \(partial-analysis, связанная область\).*resources/);
    assert.match(text, /Заблокировано сценариев 1/);
    assert.ok(text.includes(`${causes[0].id} (condition.path)`));
  }

  const partial = await runValidation({root, stage:"resources"});
  assert.deepEqual(partial.summary!.verification.checks.reachability, {status:"not-evaluated", reason:"stage"});
  const partialGate = partial.summary!.omissions!.find(item => item.kind === "global-gate");
  assert.ok(partialGate?.sections.includes("scenarios"));
  assert.ok(!partialGate?.sections.includes("resources"));
  assert.ok(!partialGate?.sections.includes("gherkin"));
  assert.ok(!partialGate?.sections.includes("reachability"));

  await writeFile(join(root, "main.tsp"), "op run(ok: boolean): void;");
  const fixed = await runValidation({root});
  assert.ok(fixed.diagnostics.some(diagnostic => diagnostic.code === "formalization.missing"));
  assert.equal(fixed.summary!.verification.checks.scenarios.status, "evaluated");
  assert.ok(!fixed.summary!.omissions!.some(item => item.kind === "global-gate"));
});

test("локальный анализ показывает собственные причины при полном блоке связанной области", () => {
  const operations = Array.from({length:543}, (_, index) => `Example.op${index}`);
  const blocked = operations.map(id => ({id, cause:0}));
  const skipped = {status:"not-evaluated"} as const;
  const report: ValidationReport = {stage:"all", strong:false, ok:false, metrics:{}, entries:[], features:[], scenarios:[],
    coverage:skipped, sensitivity:skipped, mutations:skipped,
    diagnostics:[{severity:"error", code:"condition.path", id:"connected", message:"Условия связанной области"},
      {severity:"error", code:"condition.arity", id:"local", message:"Условия локальной области"}],
    partialAnalysis:{status:"blocked", scope:"local", sections:[], localSections:["feasibility"],
      operations:[], blockedOperations:blocked, protocols:[], blockedProtocols:[], rules:[],
      causes:[{diagnosticIndices:[0], dependencies:[]}], local:{status:"partial", scope:"local",
        operations:operations.slice(31), blockedOperations:blocked.slice(0, 31), protocols:[], blockedProtocols:[], rules:[],
        causes:[{diagnosticIndices:[1], dependencies:[]}]}},
    feasibility:{status:"evaluated", total:512, possible:512, impossible:0, unknown:0, results:[], diagnostics:[]},
  };
  const summary = summarizeValidation(report, {compiled:true, blocker:"check-error", blockingDiagnostics:report.diagnostics,
    staticDiagnostics:report.diagnostics});
  assert.deepEqual(summary.verification.checks.feasibility, {status:"partial", reason:"partial-analysis", scope:"local"});
  assert.deepEqual(summary.verification.checks.dataflow, {status:"not-evaluated", reason:"check-error"});
  const scoped = summary.omissions!.find(item => item.scope === "local");
  assert.deepEqual(scoped?.sections, ["feasibility"]);
  assert.deepEqual(scoped?.diagnosticIndices, [1]);
  assert.deepEqual(summary.partialAnalysis?.local?.blockedOperations.examples[0].diagnosticIndices, [1]);
  assert.deepEqual(summary.partialAnalysis?.connected.blockedOperations.examples[0].diagnosticIndices, [0]);
  const text = [...validationSummaryLines(summary, report.diagnostics)].join("\n");
  assert.match(text, /Связанная область после ошибок — операций 0\/543.*\n  Запущенные этапы — нет/);
  assert.match(text, /Локальная область после ошибок — операций 512\/543.*\n  Запущенные этапы — feasibility/);
  assert.match(text, /\blocal \(condition\.arity\)/);
  assert.match(text, /\bconnected \(condition\.path\)/);
  assert.ok(!summary.partialAnalysis?.coverage);
});

test("при подготовке и повторном запуске сохраняются явные и зависимые пропуски", async t => {
  const root = await mkdtemp(join(tmpdir(), "spec-validation-omissions-"));
  t.after(() => rm(root, {recursive:true, force:true}));
  await writeFile(join(root, "main.tsp"), "op run(): void;");
  const file = join(root, "model.cache");
  const prepare = await runValidation({root, prepare:file});
  assert.equal(prepare.ok, true);
  assert.equal(prepare.summary!.verification.checks.resources.reason, "stage");
  const options = {root, stage:"all", skip:["boundaries"]};
  const direct = await runValidation(options);
  const cached = await runValidation({...options, prepared:file});
  assert.equal(cached.ok, true);
  assert.equal(cached.cache?.status, "reused");
  assert.deepEqual(cached.summary, direct.summary);
  const {omissions, scenarioCoverage} = cached.summary!;
  assert.deepEqual(scenarioCoverage, {status:"not-evaluated", reason:"no-scenarios"});
  assert.deepEqual(omissions!.find(item => item.kind === "explicit-skip")?.sections, ["boundaries"]);
  assert.deepEqual(omissions!.find(item => item.kind === "dependent-skip")?.sections,
    ["reachability", "counterexamples", "minimize"]);
  assert.ok(!omissions!.find(item => item.reason === "no-scenarios")?.diagnosticIndices);
});

test("ошибка контракта и отсутствие сценариев имеют отдельные области пропуска", async t => {
  const root = await mkdtemp(join(tmpdir(), "spec-validation-omissions-"));
  t.after(() => rm(root, {recursive:true, force:true}));
  await writeFile(join(root, "main.tsp"), `import "@spec-validation/contracts";
@Spec.requires(#{path:"arg.missing"}) op run(): void;`);
  const dependent = ["scenarios", "coverage", "sensitivity", "mutations", "minimize"];
  for (const stage of ["all", "strong"]) {
    const report = await runValidation({root, stage, requireFormalization:false});
    const {omissions} = report.summary!;
    const gate = omissions!.find(item => item.kind === "global-gate");
    const absent = omissions!.find(item => item.reason === "no-scenarios");
    assert.equal(gate?.reason, "check-error");
    assert.ok(dependent.every(section => gate?.sections.includes(section) && absent?.sections.includes(section)));
    assert.ok(gate?.sections.includes("dataflow"));
    assert.ok(absent && !absent.sections.includes("dataflow"));
    assert.equal(absent.kind, "not-applicable");
    assert.equal(absent.diagnosticIndices, undefined);
    assert.deepEqual(report.diagnostics.map(item => item.code), ["condition.path"]);
    assert.match([...validationSummaryLines(report.summary!, report.diagnostics)].join("\n"),
      /Нет сценариев \(no-scenarios\).*mutations/);
  }

  const disabled = await runValidation({root, stage:"all", skip:["coverage"]});
  const disabledAbsent = disabled.summary!.omissions!.find(item => item.reason === "no-scenarios");
  assert.ok(disabledAbsent?.sections.includes("scenarios"));
  assert.ok(!disabledAbsent.sections.includes("coverage") && !disabledAbsent.sections.includes("minimize"));
  for (const options of [{stage:"check"}, {specOnly:true}, {skip:["gherkin"]}]) {
    const report = await runValidation({root, ...options});
    assert.ok(!report.summary!.omissions!.some(item => item.reason === "no-scenarios"));
  }

  await writeFile(join(root, "empty.feature"), "Feature: Empty\n");
  const empty = await runValidation({root, stage:"strong", requireFormalization:false, features:["empty.feature"]});
  assert.equal(empty.summary!.verification.checks.gherkin.status, "evaluated");
  assert.ok(empty.gherkin && "linked" in empty.gherkin && empty.gherkin.status === "failed");
  assert.deepEqual(empty.diagnostics.map(item => item.code), ["condition.path", "EMPTY_FEATURE"]);
  assert.ok(dependent.every(section => empty.summary!.omissions!.some(item => item.reason === "no-scenarios" &&
    item.sections.includes(section))));
  const all = await runValidation({root, stage:"all", features:["empty.feature"]});
  assert.equal(all.summary!.verification.checks.gherkin.status, "evaluated");
  assert.deepEqual(all.diagnostics.map(item => item.code), ["condition.path", "EMPTY_FEATURE"]);
  assert.ok(dependent.every(section => all.summary!.omissions!.some(item => item.reason === "no-scenarios" &&
    item.sections.includes(section))));

  await writeFile(join(root, "broken.feature"), "Feature: Broken\n@dangling\n");
  const malformed = await runValidation({root, stage:"strong", requireFormalization:false});
  assert.ok(malformed.diagnostics.some(item => item.code === "GHERKIN_PARSE"));
  assert.ok(!malformed.summary!.omissions!.some(item => item.reason === "no-scenarios"));
});
