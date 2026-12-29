import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { readFile, mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { analysisStages, InputError, runValidation } from "@spec-validation/contracts";

const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
const root = fileURLToPath(new URL("../examples/approval/", import.meta.url));
const parcel = fileURLToPath(new URL("../examples/dispatch/", import.meta.url));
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
  const design = ["termination","reachability","counterexamples","boundaries","minimize","complexity","impact"];
  for (const {id:stage,features} of analysisStages) {
    const report = await runValidation({root,stage, requireFormalization:false});
    assert.equal(report.ok,true,stage+" "+JSON.stringify(report.diagnostics));
    if (features === "none") assert.deepEqual(report.features,[]);
    if (design.includes(stage)) assert.ok(report[stage],stage);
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
    if (stage === "all") {
      assert.equal(report.counterexamples,undefined);
      continue;
    }
    const proof=report.counterexamples.results.find(r=>r.code==="exploration.overlap");
    assert.equal(proof.steps[0].operation,"Demo.choose");
    if (stage === "strong") assert.equal(report.reachability.protocols["Demo.Q"].confirmed.length,2);
  }
  const output=spawnSync(process.execPath,[cli,"--root",dir,"--stage","counterexamples"],{encoding:"utf8"});
  assert.equal(output.status,1);
  assert.match(output.stdout,/exploration\.overlap.*Demo\.choose/);
});

test("явный режим TypeSpec изолирует ошибочный Gherkin от анализа проекта",async t=>{
  const dir=await project(t,"op ping(): void;","Feature: broken\nScenario: X\nWhen unknown\nThen unknown\n");
  assert.deepEqual(await runValidation({root:dir,specOnly:true}), await runValidation({root:dir,stage:"all",specOnly:true}));
  for (const stage of ["all","boundaries","counterexamples","reachability","impact"]) {
    const result=await runValidation({root:dir,stage,specOnly:true});
    assert.equal(result.ok,true,stage);
    assert.equal(result.gherkin.reason,"spec-only");
  }
  for(const opts of [{strong:true}, {features:["*.feature"]}, {stage:"minimize"}]) {
    await assert.rejects(runValidation({root:dir,specOnly:true,...opts}), /specOnly/);
  }
});
