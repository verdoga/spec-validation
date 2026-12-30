import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  InputError, runValidation, skipCatalog, skipNames, type SkipName, type ValidationOptions,
  type ValidationReport,
} from "@spec-validation/contracts";
import { buildSkipPlan } from "../src/skip-plan.mjs";
import { phaseLimits } from "../src/timeouts.mjs";

const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
const example = (name: string) => fileURLToPath(new URL("../examples/" + name, import.meta.url));
const approval = example("approval"), counters = example("counters"), dispatch = example("dispatch");

function command(status: number, ...args: string[]) {
  const result = spawnSync(process.execPath, [cli, ...args], {encoding:"utf8", timeout:30000});
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stderr || result.stdout.slice(0, 500));
  return result.stdout;
}

function report(status: 0 | 1, root: string, ...args: string[]): ValidationReport;
function report(status: 2, root: string, ...args: string[]): Pick<ValidationReport, "ok" | "diagnostics">;
function report(status: number, root: string, ...args: string[]): Pick<ValidationReport, "ok" | "diagnostics"> {
  return JSON.parse(command(status, "--format=json", "--root", root, ...args));
}

async function project(t: TestContext, source: string) {
  const root = await mkdtemp(join(tmpdir(), "spec-skip-"));
  t.after(() => rm(root, {recursive:true, force:true}));
  await writeFile(join(root, "main.tsp"), source);
  return root;
}

async function phases(options: ValidationOptions) {
  const log: string[] = [];
  const value = await runValidation(options, {phase: name => log.push(name)});
  return {log, value};
}

test("обе формы каталога перечисляют разрешённые имена и зависимые проверки", () => {
  const listing = command(0, "--list-skips");
  assert.deepEqual(JSON.parse(command(0, "--list-skips", "--format=json")), skipCatalog);
  for (const {id, alsoSkips} of skipCatalog) {
    const line = listing.split("\n").find(line => line.startsWith(id + " "));
    assert.ok(line, id);
    for (const name of alsoSkips) assert.ok(line.includes(name), id + " → " + name);
  }
  assert.match(command(0, "--help"), /--skip NAME/);
});

test("CLI и API по умолчанию запускают strong с обязательной формализацией", async () => {
  const bare = report(0, counters);
  assert.equal(bare.stage, "strong");
  assert.equal(bare.strong, true);
  assert.equal(bare.formalization?.required, true);
  assert.equal(bare.graphs, undefined);
  assert.deepEqual(bare, report(0, counters, "--stage=strong"));
  assert.deepEqual(bare, report(0, counters, "--strong"));
  assert.deepEqual(bare, JSON.parse(JSON.stringify(await runValidation({root:counters}))));
  const missing = report(1, approval);
  assert.deepEqual(missing.diagnostics.map(d => d.code), Array(3).fill("formalization.missing"));
  for (const options of [{}, {strong:true}, {stage:"strong"}]) {
    assert.deepEqual(missing, JSON.parse(JSON.stringify(await runValidation({root:approval,...options}))));
  }
});

test("отключение требования формализации сохраняет strong, явный all разрешает бюджеты", async () => {
  const optional = report(0, approval, "--skip", "require-formalization");
  assert.equal(optional.strong, true);
  assert.equal(optional.formalization?.required, false);
  assert.equal(optional.formalization?.status, "evaluated");
  assert.deepEqual(optional, JSON.parse(JSON.stringify(await runValidation({root:approval, skip:["require-formalization"]}))));
  const soft = report(0, approval, "--skip=strong", "--mutation-budget=2");
  assert.equal(soft.stage, "all");
  assert.equal(soft.strong, false);
  assert.equal(soft.formalization?.required, false);
  assert.ok("budget" in soft.mutations && soft.mutations.budget === 2);
  assert.deepEqual(soft, JSON.parse(JSON.stringify(await runValidation({root:approval, skip:["strong"], mutationBudget:2}))));
  const all = await runValidation({root:approval, stage:"all"});
  assert.deepEqual(report(0, approval, "--stage=all"), JSON.parse(JSON.stringify(all)));
  assert.deepEqual(await runValidation({root:approval, strong:false}), all);
});

test("отключённые фазы не запускаются, зависимые разделы получают точную причину", async () => {
  for (const {id, alsoSkips} of skipCatalog) {
    const {log, value} = await phases({root:approval, requireFormalization:false, skip:[id]});
    assert.equal(value.ok, true, id + " " + JSON.stringify(value.diagnostics));
    const disabled = new Set([id, ...alsoSkips]);
    assert.deepEqual(value.skipped, skipNames.filter(key => disabled.has(key)), id);
    for (const key of disabled) {
      assert.equal(value.skipReasons?.[key], "skip:" + id);
      assert.ok(!log.includes(key), id + " → " + key);
      if (key === "require-formalization" || key === "strong" || key === "scenarios") continue;
      const section = value[key];
      assert.ok(section && section.status === "not-evaluated" && "reason" in section, key);
      assert.equal(section.reason, "skip:" + id);
    }
    assert.equal(log.includes("exploration"), !disabled.has("reachability") || !disabled.has("counterexamples"));
    assert.equal(log.includes("minimize"), !disabled.has("minimize"));
    for (const stage of ["dataflow", "resources", "system", "completeness"] as const) {
      assert.equal(log.filter(name => name === stage).length, disabled.has(stage) ? 0 : 1, id + " → " + stage);
    }
  }
  const {log, value} = await phases({root:approval, skip:skipNames});
  assert.deepEqual(log, ["input", "compile", "check", "quality"]);
  assert.deepEqual(value.features, []);
  assert.deepEqual(value.skipped, skipNames);
  assert.equal(value.skipReasons?.mutations, "skip:mutations");
});

test("без Gherkin файлы не читаются, без исполнения остаётся проверка синтаксиса", async t => {
  const root = await project(t, 'import "@spec-validation/contracts"; using Spec; @requires(#{path:"arg.ok"}) op ping(ok:boolean):void;');
  const file = join(root, "demo.feature");
  await writeFile(file, "Feature: Demo\n Scenario: Demo\n  When I call unknown() as x\n  Then x is void\n");
  assert.ok((await runValidation({root})).diagnostics.some(d => d.code === "UNKNOWN_OPERATION"));
  const parsed = await phases({root, skip:["scenarios"], graphs:true, timeouts:{gherkin:30}});
  assert.ok(parsed.log.includes("gherkin") && !parsed.log.includes("scenarios"));
  assert.equal(parsed.value.ok, true);
  assert.equal(parsed.value.scenarios[0].status, "parsed");
  assert.deepEqual(parsed.value.gherkin, {status:"evaluated", linked:false});
  assert.equal(parsed.value.graphs?.scenarios, undefined);
  await writeFile(file, "Feature: Demo\n@dangling\n");
  assert.ok((await runValidation({root, skip:["scenarios"]})).diagnostics.some(d => d.code === "GHERKIN_PARSE"));
  const omitted = await phases({root, skip:["gherkin"]});
  assert.equal(omitted.value.ok, true);
  assert.deepEqual(omitted.value.features, []);
  assert.deepEqual(omitted.value.scenarios, []);
  assert.ok(!omitted.log.includes("gherkin") && !omitted.log.includes("scenarios"));
});

test("снятие одного порога не ослабляет остальные, а пропуск границ отключает зависимый поиск", async () => {
  const result = await runValidation({root:dispatch, strong:true, skip:["coverage"]});
  assert.equal(result.ok, false);
  assert.deepEqual(result.diagnostics.map(d => d.code), ["BOUNDARIES_LOW"]);
  assert.equal(result.mutations.status, "evaluated");
  assert.equal(result.sensitivity.status, "evaluated");
  const {value, log} = await phases({root:dispatch, strong:true, skip:["boundaries"]});
  assert.equal(value.ok, true);
  assert.ok(log.includes("termination") && !log.includes("exploration") && !log.includes("minimize"));
  const text = command(0, "--root", dispatch, "--skip", "boundaries", "--skip=impact");
  assert.match(text, /reachability.*skip:boundaries/);
  assert.match(text, /impact.*skip:impact/);
  assert.equal(text.match(/skip:boundaries/g)?.length, 1);
});

test("отдельные части общего поиска работают независимо и не выдают отключённые диагностики", async t => {
  const root = await project(t, `
    import "@spec-validation/contracts";
    using Spec;
    @protocol(P.Start,string,{terminal:[P.Left,P.Right]}) enum P { Start, Left, Right }
    @transition(P.Start,P.Left,void) @transition(P.Start,P.Right,void) op choose():void;
  `);
  const reach = await runValidation({root, strong:true, skip:["counterexamples"]});
  assert.ok(reach.diagnostics.some(d => d.code === "transition.overlap"));
  assert.ok(!reach.diagnostics.some(d => d.code === "exploration.overlap"));
  assert.ok(reach.reachability && "protocols" in reach.reachability);
  const {value, log} = await phases({root, strong:true, skip:["termination","reachability"]});
  assert.ok(log.includes("exploration") && !log.includes("termination"));
  assert.ok(value.diagnostics.some(d => d.code === "exploration.overlap"));
  assert.ok(value.counterexamples && "results" in value.counterexamples && value.counterexamples.results.length);
  assert.ok(!value.diagnostics.some(d => d.code === "STRONG_REACHABILITY"));
});

test("конфликты и повторы отклоняются до этапов анализа", async () => {
  const cases: ValidationOptions[] = [
    {skip:[]}, {skip:["constructor"]}, {skip:["impact","impact"]}, {skip:["strong"],strong:true},
    {skip:["impact"],stage:"compile"}, {skip:["formalization"],requireFormalization:true},
    {skip:["require-formalization"],requireFormalization:true}, {skip:["impact"],targets:["A"]},
    {skip:["gherkin"],features:["test.feature"]}, {skip:["gherkin"],thresholds:{states:100}},
    {skip:["sensitivity"],thresholds:{sensitivity:10}}, {skip:["boundaries"],depth:1},
    {skip:["scenarios"],mutationKinds:["removeCall"]}, {skip:["mutations"],mutationBudget:1},
    {skip:["boundaries"],thresholds:{boundaries:100}}, {skip:["impact"],clearCache:"missing"},
    {skip:["mutations"],prepare:"missing"}, {stage:"all",strong:true}, {stage:"strong",skip:["strong"]},
    {mutationBudget:0}, {thresholds:{states:99}}, {depth:0},
  ];
  for (const options of cases) await assert.rejects(runValidation({root:approval,...options}), InputError);
  assert.throws(() => buildSkipPlan(Array(3)), InputError);
  for (const args of [["--stage=all","--strong"], ["--skip=typo"], ["--skip=impact","--skip","impact"],
    ["--stage=strong","--skip=strong"], ["--mutation-budget=0"], ["--threshold=states=99"], ["--depth=0"],
    ["--list-skips","--skip=impact"]]) {
    assert.equal(report(2, approval, ...args).diagnostics[0]?.code, "INPUT", args.join(" "));
  }
});

test("кеш и лимиты применяются только к включённым фазам", async t => {
  assert.deepEqual({...phaseLimits({skip:["reachability","coverage"],
    timeouts:{reachability:1,counterexamples:9,coverage:1,gherkin:4}})}, {exploration:9,scenarios:4});
  assert.deepEqual({...phaseLimits({skip:["scenarios"],timeouts:{scenarios:1,coverage:2,gherkin:3}})}, {gherkin:3});
  assert.equal(phaseLimits({skip:["boundaries"],timeouts:{exploration:2,minimize:4}}), undefined);
  assert.deepEqual({...phaseLimits({skip:["resources"],timeouts:{dataflow:5,resources:2,system:4}})}, {dataflow:5,system:4});
  const temp = await mkdtemp(join(tmpdir(), "spec-skip-cache-"));
  t.after(() => rm(temp, {recursive:true,force:true}));
  const file = join(temp, "model.cache");
  const prepared = await runValidation({root:approval, prepare:file});
  assert.equal(prepared.cache?.status, "created");
  const skip: SkipName[] = ["mutations","boundaries","impact","termination"];
  const {value, log} = await phases({root:approval, prepared:file, skip, timeouts:{cache:30,mutations:1}});
  assert.deepEqual(log, ["input", "cache", "formalization", "scenarios", "sensitivity", "dataflow", "resources", "system",
    "completeness", "feasibility", "changes", "complexity", "quality", "priorities"]);
  assert.equal(value.stage, "strong");
  assert.equal(value.formalization?.required, true);
  assert.deepEqual(value.diagnostics.map(d => d.code), Array(3).fill("formalization.missing"));
  const {cache, ...cached} = value;
  assert.equal(cache?.status, "reused");
  assert.deepEqual(cached, await runValidation({root:approval, strong:true, skip}));
  const cliReport = report(0, approval, "--prepared", file, "--skip=mutations", "--skip=require-formalization", "--timeout=cache=30");
  assert.equal(cliReport.strong, true);
  assert.deepEqual(cliReport.minimize, {status:"not-evaluated",reason:"skip:mutations"});
});
