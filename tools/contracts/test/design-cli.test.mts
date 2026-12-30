import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { readFile, mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { analysisStages, analyzeCompleteness, analyzeDataFlow, analyzeResources, analyzeSystem, compileSpec, InputError, missingDataFlow,
  runScenarios, runValidation, systemStateAt } from "@spec-validation/contracts";

const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
const root = fileURLToPath(new URL("../examples/approval/", import.meta.url));
const parcel = fileURLToPath(new URL("../examples/dispatch/", import.meta.url));
const traceStages = ["dataflow", "resources", "system", "completeness"] as const;
const newStages = ["feasibility", "changes", "priorities"] as const;
function command(exit: number, ...args: string[]) {
  const proc = spawnSync(process.execPath, [cli,"--format","json",...args], {encoding:"utf8",timeout:30000});
  assert.equal(proc.status, exit, proc.stderr || proc.stdout.slice(0,1000));
  return JSON.parse(proc.stdout);
}
async function project(t: TestContext, spec?: string, feature?: string) {
  const dir = await mkdtemp(join(tmpdir(),"contracts-design-"));
  t.after(() => rm(dir,{recursive:true,force:true}));
  if (spec) await writeFile(join(dir,"main.tsp"),spec);
  if (feature) await writeFile(join(dir,"scenario.feature"),feature);
  return dir;
}

test("список, все стадии и отдельные проекции доступны без внешних настроек", async () => {
  assert.deepEqual(command(0,"--list-stages"), analysisStages);
  const design = [...traceStages, ...newStages, "termination", "reachability", "counterexamples", "boundaries", "minimize",
    "complexity", "impact"];
  for (const {id:stage,features} of analysisStages) {
    const report = await runValidation({root,stage, requireFormalization:false});
    assert.equal(report.ok,true,stage+" "+JSON.stringify(report.diagnostics));
    if (features === "none") assert.deepEqual(report.features,[]);
    if (design.includes(stage)) assert.ok(report[stage],stage);
    for (const name of [...traceStages, ...newStages]) {
      assert.equal(!!report[name], stage === "strong" || stage === "all" || stage === name, stage + " → " + name);
    }
    if (["structural","data","behavior"].includes(stage)) assert.deepEqual(Object.keys(report.graphs), [stage]);
    if (stage === "scenarios") {
      assert.equal(report.scenarios.length,4);
      assert.equal(report.sensitivity.status,"not-evaluated");
    }
    if (stage === "sensitivity") {
      assert.equal(report.sensitivity.percent,100);
      assert.equal(report.mutations.status,"not-evaluated");
    }
  }
});

test("доступность новых этапов через API, каталог, фазовые таймеры и подготовленную модель", async t => {
  const root = await project(t, `import "@spec-validation/contracts";
using Spec;
namespace Settings;
model Reading { unit: string; }
@snapshot(Reading)
@ensures(#{unchanged: "data"})
op inspect(): void;
`);
  const prepared = join(root, "model.json");
  command(0, "--root", root, "--stage", "compile", "--prepare", prepared);
  const skips = command(0, "--list-skips");
  for (const stage of newStages) {
    assert.deepEqual(skips.find(row => row.id === stage)?.alsoSkips, []);
    const phases: string[] = [];
    const report = await runValidation({root, stage}, {phase: name => phases.push(name)});
    assert.equal(report.ok, true);
    assert.ok(phases.includes(stage));
    const timed = command(0, "--root", root, "--stage", stage, "--prepared", prepared, "--timeout", stage+"=30");
    assert.equal(timed.cache.status, "reused");
    assert.deepEqual(timed[stage], JSON.parse(JSON.stringify(report[stage])));
    assert.equal(command(2, "--root", root, "--stage", stage, "--skip", stage).diagnostics[0].code, "INPUT");
    if (stage === "feasibility") assert.equal(timed.feasibility.total, 1);
    if (stage === "changes") assert.equal(timed.changes.totals.preserved, 1);
    if (stage === "priorities") {
      assert.deepEqual(phases, ["input", "compile", "check", "quality", "priorities"]);
      assert.equal(report.coverage.status, "not-evaluated");
    }
  }
  const skipped = command(0, "--root", root, "--stage", "all", "--spec-only", ...newStages.flatMap(stage =>
    ["--skip", stage]));
  for (const stage of newStages) {
    assert.deepEqual(skipped[stage], {status: "not-evaluated", reason: "skip:"+stage});
  }
});

test("строгая проверка включает оценки, запреты на сокращение проверок и границы", async () => {
  const ok = command(0,"--root",root,"--strong","--skip","require-formalization");
  assert.equal(ok.stage,"strong");
  assert.equal(ok.coverage.flows.percent,100);
  assert.equal(ok.mutations.detected,12);
  assert.ok(ok.mutations.budget>1000);
  assert.ok(ok.sensitivity.budget>1000);
  assert.equal(ok.boundaries.percent,100);
  assert.equal(ok.minimize.verified,true);
  assert.equal(ok.minimize.kept.length,3);
  assert.equal(ok.reachability.confirmed,2);
  assert.equal(ok.counterexamples.total,0);
  assert.equal(ok.termination.withoutExit,0);
  assert.equal(ok.summary.rulePresence.operations.covered,2);
  assert.equal(ok.summary.rulePresence.operations.total,5);
  assert.equal(ok.summary.descriptionCompleteness.status,"evaluated");
  assert.equal(ok.summary.scenarioCoverage.metrics.operations.percent,100);
  assert.equal(ok.summary.verification.checks.check.status,"evaluated");
  assert.equal(ok.summary.verification.checks.scenarios.status,"evaluated");
  assert.ok(ok.summary.verification.confirmed.some(row=>row.check==="scenarios" && row.count>0));
  assert.ok(ok.summary.verification.confirmed.every(row=>row.check!=="termination"));
  assert.deepEqual(ok, JSON.parse(JSON.stringify(await runValidation({root,stage:"strong",skip:["require-formalization"]}))));
  for (const opts of [{stage:"check"},{mutationKinds:["removeCall"]},{mutationBudget:2},
    {depth:2},{explorationBudget:1},{targets:["Approval.approve"]},{thresholds:{operations:50}}]) {
    await assert.rejects(runValidation({root,strong:true,...opts}), err => err instanceof InputError && /strong/.test(err.message));
  }
  const bad = await runValidation({root:parcel,strong:true});
  assert.equal(bad.ok,false);
  assert.ok(bad.diagnostics.some(d=>d.code==="BOUNDARIES_LOW"));
  assert.equal(bad.mutations.percent,100);
  const threshold = command(1,"--root",parcel,"--stage","boundaries","--threshold","boundaries=100");
  assert.equal(threshold.diagnostics.at(-1).code,"BOUNDARIES_LOW");
  assert.equal(threshold.mutations.status,"not-evaluated");
});

test("при ошибке компиляции strong разбирает Gherkin, неполный вход не получает фиктивных оценок", async t => {
  const text = "Feature: Demo\n Scenario: Demo\n  When I run missing\n  Then x is void\n";
  const bad = await project(t,"op sum(): Missing;",text);
  const report = await runValidation({root:bad,strong:true});
  assert.equal(report.ok,false);
  assert.ok(report.diagnostics.some(d=>d.code==="invalid-ref"));
  assert.equal(report.gherkin.status,"failed");
  assert.equal(report.gherkin.linked,false);
  assert.equal(report.impact.reason,"compile-error");
  for (const stage of traceStages) {
    assert.deepEqual(report[stage], {status:"not-evaluated",reason:"compile-error"});
    const blocked = await runValidation({root:bad,stage});
    assert.equal(blocked.ok,false);
    assert.deepEqual(blocked[stage],report[stage]);
  }
  assert.equal(report.mutations.reason,"compile-error");
  const source = await readFile(join(root,"main.tsp"),"utf8");
  const partial = await project(t,source);
  const only = await runValidation({root:partial, skip:["require-formalization"]});
  assert.equal(only.ok,true,JSON.stringify(only.diagnostics));
  assert.equal(only.coverage.status,"not-evaluated");
  assert.equal(only.minimize.reason,"no-scenarios");
  assert.equal(only.boundaries.percent,null);
  assert.ok(only.boundaries.points.length>0);
  assert.equal(only.reachability.confirmed,2);
  assert.deepEqual(only.summary.scenarioCoverage,{status:"not-evaluated",reason:"no-scenarios"});
  assert.deepEqual(only.summary.verification.checks.scenarios,{status:"not-evaluated",reason:"no-scenarios"});
  assert.ok(only.summary.verification.confirmed.some(row=>row.check==="reachability" && row.count===2));
  await writeFile(join(partial,"x.feature"),text);
  for (const stage of ["compile","check","termination","structural","data","behavior","complexity"]) {
    assert.equal((await runValidation({root:partial, stage})).ok,true,stage);
  }
  const invalid = await runValidation({root:partial, skip:["require-formalization"]});
  assert.equal(invalid.ok, false);
  assert.equal(invalid.gherkin.status, "failed");
});

test("лимиты, режимы, ошибки цели и пороги отдельных этапов", async () => {
  for (const opts of [{depth:-1},{depth:1.5},{explorationBudget:Infinity},{targets:[""]},
    {targets:["op","op"]},{targets:[]},{stage:"strong",strong:false},{stage:"graphs",targets:["foo"]},
    {stage:"termination",depth:0},{stage:"scenarios",thresholds:{states:1}},
    {stage:null},{strong:null},{strong:0},{requireFormalization:null},{requireFormalization:0}]) {
    await assert.rejects(runValidation({root,...opts}),InputError);
  }
  const failed=command(1,"--root",root,"--stage","impact","--target","Approval.missing");
  assert.equal(failed.diagnostics.at(-1).code,"impact.unknown");
  const limit=command(0,"--root",root,"--stage","reachability","--depth=0","--exploration-budget=0");
  assert.equal(limit.reachability.attempts,0);
  const wrong=command(2,"--root",root,"--stage","strong","--depth","1");
  assert.equal(wrong.diagnostics[0].code,"INPUT");
});

test("при сохранении ошибки пересечения доступны свидетельство и независимый протокол",async t=>{
  const dir = await project(t,`
import "@spec-validation/contracts";
using Spec;
namespace Demo;

@protocol(P.Start,string,{terminal:[P.Left,P.Right]}) enum P { Start, Left, Right }
@transition(P.Start,P.Left,void)
@transition(P.Start,P.Right,void)
op choose():void;
@protocol(Q.Open,string,{terminal:[Q.Closed]}) enum Q { Open, Closed }
@transition(Q.Open,Q.Closed,void)
op close():void;`);
  for (const stage of ["all","strong","counterexamples"]) {
    const report=await runValidation({root:dir,stage});
    assert.equal(report.ok,false);
    assert.ok(report.diagnostics.some(d=>d.code==="transition.overlap" && d.severity==="error"));
    const omissions=report.summary?.omissions;
    assert.ok(omissions);
    if (stage === "all") {
      assert.ok(report.partialAnalysis?.sections.includes("counterexamples"));
      assert.ok(report.partialAnalysis?.sections.includes("completeness"));
      assert.deepEqual(report.partialAnalysis?.blockedProtocols.map(row=>row.id),["Demo.P"]);
      assert.deepEqual(Object.keys(report.reachability.protocols),["Demo.Q"]);
      assert.ok(!omissions.some(item=>item.kind==="global-gate" && item.sections.includes("reachability")));
      continue;
    }
    assert.ok(!omissions.some(item=>item.kind==="global-gate" && item.sections.includes("counterexamples")));
    const proof=report.counterexamples.results.find(r=>r.code==="exploration.overlap");
    assert.equal(proof.steps[0].operation,"Demo.choose");
    if (stage === "strong") assert.equal(report.reachability.protocols["Demo.Q"].confirmed.length,2);
  }
  const output=spawnSync(process.execPath,[cli,"--root",dir,"--stage","counterexamples"],{encoding:"utf8"});
  assert.equal(output.status,1);
  assert.match(output.stdout,/exploration\.overlap.*Demo\.choose/);
});

test("после ошибки пути доступна только статическая полнота, ошибка формы блокирует и её", async t => {
  const source = `import "@spec-validation/contracts";
using Spec;
@requires(#{path:"arg.missing"})
op run():void;`;
  const dir = await project(t,source,"Feature: Task\n Scenario: Run\n  When I call run() as a\n  Then a is void\n");
  const baseline = command(1,"--root",dir,"--stage=check");
  assert.deepEqual(baseline.diagnostics.map(d=>[d.code,d.source]),[
    ["condition.path",{file:"main.tsp",line:3,column:1}],
  ]);
  assert.deepEqual(baseline.summary.rulePresence,{status:"not-evaluated",reason:"stage"});
  assert.deepEqual(baseline.summary.descriptionCompleteness,{status:"not-evaluated",reason:"stage"});
  assert.deepEqual(baseline.summary.scenarioCoverage,{status:"not-evaluated",reason:"stage"});
  assert.deepEqual(baseline.summary.verification.checks.check,{status:"evaluated",errors:1});
  const skipped = await runValidation({root:dir,skip:["completeness"]});
  assert.deepEqual(skipped.completeness,{status:"not-evaluated",reason:"skip:completeness"});
  assert.deepEqual(skipped.diagnostics.map(d=>d.code),["condition.path","formalization.missing"]);
  for (const stage of ["completeness","strong","all"] as const) {
    const phases: string[] = [];
    const report = await runValidation({root:dir,stage},{phase:p=>phases.push(p)});
    assert.equal(report.ok,false);
    const expected = stage === "strong" ? JSON.parse(JSON.stringify(skipped.diagnostics)) : baseline.diagnostics;
    assert.deepEqual(JSON.parse(JSON.stringify(report.diagnostics)),expected);
    assert.equal(report.completeness.status,"partial");
    assert.equal(report.completeness.reason,"check-error");
    assert.equal(report.completeness.data.categories.transfers.reason,"check-error");
    assert.equal(report.summary.descriptionCompleteness.status,"partial");
    assert.deepEqual(report.summary.descriptionCompleteness.transfers,{status:"not-evaluated",reason:"check-error"});
    assert.deepEqual(report.summary.scenarioCoverage,{status:"not-evaluated",reason:"check-error"});
    assert.deepEqual(report.summary.verification.checks.reachability,
      {status:"not-evaluated",reason:stage==="completeness" ? "stage" : "check-error"});
    assert.ok(report.completeness.gaps.some(g=>g.reason==="condition.path" && g.source.line===3));
    assert.deepEqual(phases.filter(p=>traceStages.includes(p)),["completeness"]);
    assert.ok(!phases.includes("mutations") && !phases.includes("exploration"));
    if (stage === "strong") assert.equal(report.gherkin.linked,false);
    if (stage !== "completeness") assert.equal(report.dataflow.reason,"check-error");
    const cliReport = command(1,"--root",dir,"--stage="+stage);
    assert.deepEqual(cliReport.completeness,JSON.parse(JSON.stringify(report.completeness)));
    assert.deepEqual(cliReport.diagnostics,expected);
  }
  const file = join(dir,"invalid.cache");
  const prepare = await runValidation({root:dir,prepare:file});
  assert.equal(prepare.cache,undefined);
  await assert.rejects(readFile(file),{code:"ENOENT"});
  await writeFile(join(dir,"main.tsp"),source+'\n@requires(#{eq:#[1,2], extra:true}) op broken():void;');
  const invalid = command(1,"--root",dir,"--stage=completeness");
  assert.ok(invalid.diagnostics.some(d=>d.code==="condition.shape" && d.source.line===5));
  assert.deepEqual(invalid.completeness,{status:"not-evaluated",reason:"check-error"});
});

test("компактный отчёт сохраняет число пропусков, CLI выводит только первые 20", async t => {
  const sites = Array.from({length:101},(_,i)=>"s"+i);
  const params = Array.from({length:100},(_,i)=>"p"+i+":string");
  const dir = await project(t,`import "@spec-validation/contracts";
using Spec;
enum S { ${sites.join(",")} }
op consume(${params.join(",")}): void;
${sites.map(site=>"@call(S."+site+",consume)").join("\n")}
op run():void;`);
  const report = command(0,"--root",dir,"--stage=all","--spec-only");
  assert.equal(report.dataflow.mode,"compact");
  assert.equal(report.dataflow.findings.length,32);
  assert.equal([...missingDataFlow(report.dataflow)].length,10100);
  assert.equal(report.completeness.gapCount,10101);
  assert.equal(report.completeness.examplesTruncated,true);
  for (const [stage,count] of [["dataflow",10100],["completeness",10101]] as const) {
    const text = spawnSync(process.execPath,[cli,"--root",dir,"--stage",stage],{encoding:"utf8"});
    assert.equal(text.status,0,text.stderr);
    assert.match(text.stdout,new RegExp(count+", .*примеры сокращены"));
    assert.ok(text.stdout.includes("Ещё пропусков "+(count-20)));
  }
});

test("явный режим TypeSpec изолирует ошибочный Gherkin от анализа проекта",async t=>{
  const dir=await project(t,"op ping(): void;","Feature: broken\nScenario: X\nWhen unknown\nThen unknown\n");
  assert.deepEqual(await runValidation({root:dir,specOnly:true}), await runValidation({root:dir,stage:"all",specOnly:true}));
  for (const stage of [...traceStages,"all","boundaries","counterexamples","reachability","impact"]) {
    const result=await runValidation({root:dir,stage,specOnly:true});
    assert.equal(result.ok,true,stage);
    assert.equal(result.gherkin.reason,"spec-only");
  }
  for(const opts of [{strong:true}, {features:["*.feature"]}, {stage:"minimize"}]) {
    await assert.rejects(runValidation({root:dir,specOnly:true,...opts}), /specOnly/);
  }
});

test("полный анализ совпадает с API, отключение трасс сохраняет статическую часть", async () => {
  const ir = await compileSpec({root,entries:["main.tsp"]});
  const traces = await runScenarios(ir, {root,features:["approval.feature"]});
  const all = await runValidation({root, stage:"all"});
  const resources = analyzeResources(ir, traces);
  assert.deepEqual(all.dataflow,analyzeDataFlow(ir,traces));
  assert.deepEqual(all.resources,resources);
  assert.deepEqual(all.system,analyzeSystem(ir,{...traces,events:resources.events}));
  assert.deepEqual(all.completeness,analyzeCompleteness(ir,traces));
  assert.equal(all.completeness.data.categories.transfers.total,all.dataflow.transfers.total);
  assert.ok(all.dataflow.transfers.linked > 0);
  assert.ok(all.system.changes > 0);
  const only = await runValidation({root,specOnly:true});
  assert.equal(only.completeness.data.categories.transfers.reason,"spec-only");
  assert.deepEqual(only.dataflow,analyzeDataFlow(ir));
  assert.equal(only.dataflow.transfers.status,"not-evaluated");
  assert.deepEqual(only.system.scenarios,[]);
  for (const key of ["scenarios","gherkin"]) {
    const skipped = await runValidation({root,stage:"all",skip:[key]});
    for (const name of ["dataflow","resources","system"] as const) assert.deepEqual(skipped[name],only[name],key + " → " + name);
    assert.deepEqual(skipped.completeness.structural,only.completeness.structural);
    assert.deepEqual(skipped.completeness.data.categories.inputs,only.completeness.data.categories.inputs);
    assert.equal(skipped.completeness.data.categories.transfers.reason,"skip:" + key);
  }
  const skipped = await runValidation({root,stage:"all",graphs:true,skip:["dataflow"]});
  assert.deepEqual(skipped.dataflow,{status:"not-evaluated",reason:"skip:dataflow"});
  assert.equal(skipped.completeness.data.reason,"skip:dataflow");
  assert.ok(skipped.graphs.data);
  assert.deepEqual(skipped.coverage.flows,all.coverage.flows);
  assert.deepEqual(skipped.system,all.system);
});

test("system использует события один раз, изолирует диагностику ресурсов и учитывает пропуск", async t => {
  const source = `import "@spec-validation/contracts";
using Spec;
@acquires("slot") op take(): void;
@releases("slot") op free(): void;`;
  const start = "Feature: Slot\n Scenario: Task\n  When I call take() as a\n  Then a is void\n";
  const dir = await project(t,source,start + "  When I call free() as b\n  Then b is void\n");
  const all = await runValidation({root:dir,stage:"all"});
  assert.equal(all.ok,true,JSON.stringify(all.diagnostics));
  assert.deepEqual(all.resources.events.map(e=>e.kind),["acquire","release"]);
  assert.equal(all.system.changes,2);
  const phases: string[] = [];
  const only = await runValidation({root:dir,stage:"system",timeouts:{system:30}},{phase:p=>phases.push(p)});
  assert.deepEqual(only.system,all.system);
  assert.equal(only.resources,undefined);
  assert.ok(phases.includes("system") && !phases.includes("resources"));
  const skipped = await runValidation({root:dir,stage:"all",skip:["resources"]});
  assert.equal(skipped.system.changes,0);
  assert.equal(skipped.system.resourceEvents,"skipped");
  assert.equal(skipped.completeness.behavior.categories.resources.reason,"skip:resources");
  await writeFile(join(dir,"scenario.feature"),start);
  const leak = command(1,"--root",dir,"--stage=resources","--timeout=resources=30");
  assert.equal(leak.resources.leaks,1);
  assert.deepEqual(leak.diagnostics.map(d=>[d.code,d.source.file,d.source.line]),[["resource.leak","scenario.feature",3]]);
  const log = command(0,"--root",dir,"--stage=system");
  assert.equal(log.system.changes,1);
  assert.equal(systemStateAt(log.system,"scenario.feature:2",1).resources[0].alias,"a");
  assert.equal(log.resources,undefined);
  assert.deepEqual(log.diagnostics,[]);
  const info = command(0,"--root",dir,"--stage=completeness");
  assert.deepEqual(info.diagnostics,[]);
  assert.equal(info.resources,undefined);
});

test("расхождение источника и приёмника видно в сводке и блокирует strong", async t => {
  const dir = await project(t,`import "@spec-validation/contracts";
using Spec;
enum S { read, save }
op read(key:string): string;
op save(id:string): void;
@inputFlow(run::parameters.key, S.read, read::parameters.key)
@call(S.read, read)
@call(S.save, save, {after:S.read})
op run(key:string): void;`);
  const brief = spawnSync(process.execPath,[cli,"--root",dir,"--stage=dataflow","--spec-only"],{encoding:"utf8"});
  assert.equal(brief.status,0,brief.stderr);
  assert.match(brief.stdout,/dataflow \(evaluated\).*входы 1\/2.*результаты 0\/1.*no-observations/);
  assert.match(brief.stdout,/DATAFLOW_INPUT_MISSING main\.tsp:8:1 run S\.save/);
  assert.match(brief.stdout,/пропусков в контракте 2, передач без правила 0/);
  const report = await runValidation({root:dir,skip:["require-formalization"]});
  assert.equal(report.ok,false);
  assert.deepEqual(report.diagnostics.map(d=>d.code),["DATAFLOW_GAP","STRONG_WARNING"]);
  assert.deepEqual([...missingDataFlow(report.dataflow)],report.dataflow.findings);
  assert.deepEqual(report.dataflow.diagnostics[0].source,{file:"main.tsp",line:8,column:1});
  const skipped = await runValidation({root:dir,skip:["require-formalization","dataflow"]});
  assert.deepEqual(skipped.diagnostics,[]);
  assert.equal(skipped.ok,true);
  const info = await runValidation({root:dir,stage:"completeness"});
  assert.equal(info.ok,true);
  assert.deepEqual(info.diagnostics,[]);
  assert.equal(info.completeness.data.missing,2);
});

test("неоднозначные события дают partial журнала и две причины неполноты в strong", async t => {
  const dir = await project(t,`import "@spec-validation/contracts";
using Spec;
scalar Id extends string;
@acquires(Id) op take(a:Id,b:Id):void;
@releases(Id) op free(id:Id):void;`,
  'Feature: Slot\n Scenario: Task\n  When I call take(a="x", b="y") as t\n  Then t is void\n');
  const strict = await runValidation({root:dir});
  assert.equal(strict.ok,false);
  assert.equal(strict.resources.status,"partial");
  assert.equal(strict.resources.eventsPartial,true);
  assert.equal(strict.system.status,"partial");
  assert.equal(strict.system.resourceEvents,"partial");
  assert.equal(strict.completeness.status,"partial");
  assert.ok(!strict.diagnostics.some(d=>d.code==="STRONG_INCOMPLETE" && d.message.includes("completeness")));
  assert.ok(strict.diagnostics.some(d=>d.code==="STRONG_WARNING"));
  for (const key of ["resources","system"]) {
    assert.ok(strict.diagnostics.some(d=>d.code==="STRONG_INCOMPLETE" && d.message.includes(key)));
  }
  const journal = await runValidation({root:dir,stage:"system"});
  assert.deepEqual(journal.system,strict.system);
  assert.ok(!journal.diagnostics.some(d=>d.code==="resource.unknown"));
});

test("полнота не меняет strong, на подготовленной модели сохраняются координаты пробелов", async t => {
  const dir = await project(t,`import "@spec-validation/contracts";
using Spec;
model Payload {
  extra: unknown;
}
@formalizationException("Внешний обработчик")
op submit(payload:Payload):void;`);
  const strict = await runValidation({root:dir});
  assert.equal(strict.ok,true,JSON.stringify(strict.diagnostics));
  assert.deepEqual(strict.diagnostics,[]);
  assert.equal(strict.completeness.structural.categories.fields.percent,0);
  assert.equal(strict.completeness.behavior.categories.operations.percent,0);
  const gap = strict.completeness.gaps.find(item=>item.check==="fields");
  assert.deepEqual(gap.source,{file:"main.tsp",line:4,column:3});
  const cache = join(dir,"model.cache");
  assert.equal((await runValidation({root:dir,prepare:cache})).cache?.status,"created");
  const phases: string[] = [];
  const report = await runValidation({root:dir,prepared:cache,stage:"completeness",timeouts:{completeness:30}},
    {phase:key=>phases.push(key)});
  assert.deepEqual(phases,["input","cache","completeness","quality"]);
  assert.deepEqual(report.completeness,strict.completeness);
  const text = spawnSync(process.execPath,[cli,"--root",dir,"--stage=completeness","--prepared",cache],{encoding:"utf8"});
  assert.equal(text.status,0,text.stderr);
  assert.match(text.stdout,/Полнота описания — completeness — .*structural=.*data=.*transfers=.*behavior=/);
  assert.match(text.stdout,/structural fields main\.tsp:4:3 Payload/);
  const skipped = await runValidation({root:dir,skip:["completeness"]});
  assert.equal(skipped.ok,true);
  assert.deepEqual(skipped.completeness,{status:"not-evaluated",reason:"skip:completeness"});
  assert.deepEqual(skipped.formalization,strict.formalization);
});
