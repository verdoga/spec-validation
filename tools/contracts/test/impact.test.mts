import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtemp, writeFile, rm} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {fileURLToPath} from "node:url";
import {runValidation, compileSpec, analyzeImpact, runScenarios} from "@spec-validation/contracts";

const root = fileURLToPath(new URL("../examples/dispatch/", import.meta.url));

test("автономный вызов восстанавливает наблюдения из сценариев без графа", async () => {
  for (const [name,n] of [["dispatch",2],["approval",1],["bulletin",1]]) {
    const root = fileURLToPath(new URL("../examples/"+name+"/", import.meta.url));
    const report = await runValidation({root,stage:"impact"});
    const ir = await compileSpec({root,entries:report.entries});
    const suite = await runScenarios(ir,{root,features:report.features});
    const before = structuredClone(suite.scenarios);
    const standalone = analyzeImpact(ir,{scenarios:suite.scenarios});
    assert.equal(standalone.flows[0].observations.length,n);
    assert.deepEqual(standalone,report.impact);
    assert.deepEqual(suite.scenarios,before);
  }
});

test("путь от поля до владельцев, параметра, условий, переходов и реальной передачи", async () => {
  const {ok, impact} = await runValidation({root, stage:"impact", targets:["Parcel.Label.id"]});
  assert.equal(ok,true);
  const [row] = impact.results;
  assert.deepEqual(row.direct,["Parcel.prepare","Parcel.send"]);
  assert.deepEqual(row.indirect,["Parcel.dispatch"]);
  assert.equal(row.directScenarios.length,4);
  assert.equal(row.scenarios.length,5);
  assert.ok(row.conditions.includes("Parcel.send@requires:main.tsp:27:1"));
  assert.equal(row.transitions.length,3);
  assert.equal(impact.flows.length,1);
  const [flow] = impact.flows;
  assert.equal(flow.fromSite, "Parcel.dispatch#Parcel.Step.prepare");
  assert.equal(flow.toSite, "Parcel.dispatch#Parcel.Step.send");
  assert.equal(flow.target,"Parcel.send::parameters.label");
  assert.equal(flow.origin,"Parcel.prepare::result:Parcel.Label");
  assert.equal(flow.source.line,33);
  assert.deepEqual(row.chains[0].observations,["dispatch.feature:18","dispatch.feature:19"]);
  assert.equal(flow.observations[0].source.line,12);
  assert.equal(flow.observations[0].from,"dispatch.feature:18/ticket");
  assert.equal(flow.observations[0].to,"dispatch.feature:18/sent");
  for (const {operation,steps} of row.paths) {
    assert.equal(steps[0].source,row.target);
    assert.equal(steps.at(-1).target,operation);
    for (let i=1;i<steps.length;i++) assert.equal(steps[i].source,steps[i-1].target);
  }
  const prep = await runValidation({root,stage:"impact",targets:["Parcel.prepare"]});
  const ready = prep.impact.rules.find(r=>r.to==="Parcel.Phase.Ready");
  assert.equal(ready.from,"Parcel.Phase.Queued");
  assert.equal(ready.outcome,"Parcel.Label");
  assert.deepEqual(ready.evidence,row.chains[0].observations);
  assert.ok(prep.impact.results[0].transitions.includes(ready.id));
  const step = await runValidation({root,stage:"impact",targets:[ready.id]});
  assert.ok(step.impact.operations.includes("Parcel.prepare"));
});

test("нет ложной связи через namespace, общий скаляр и соседний метод", async t => {
  const dir = await mkdtemp(join(tmpdir(),"impact-test-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  await writeFile(join(dir,"main.tsp"),'import "@spec-validation/contracts"; using Spec; namespace App;\n'+
    'model A { id:string; } model B extends A {} model Other { id:string; }\n'+
    'interface X { one(data:B): string; other(data:Other):string; }\n'+
    'enum Step { one, root } @call(Step.one, X.one) op process(): void;\n'+
    '@call(Step.root, process) op invoke(): void;');
  const ir = await compileSpec({root:dir,entries:["main.tsp"]});
  assert.deepEqual(ir.diagnostics,[]);
  const result = analyzeImpact(ir,{targets:["App.A.id","App.Other.id","App.X"]});
  const [base, other, iface] = result.results;
  assert.deepEqual(base.direct,["App.X.one"]);
  assert.deepEqual(base.indirect,["App.process","App.invoke"]);
  assert.deepEqual(other.direct,["App.X.other"]);
  assert.deepEqual(other.indirect,[]);
  assert.deepEqual(iface.direct,["App.X.one","App.X.other"]);
  assert.deepEqual(result.scenarios,[]);
  const invalid = analyzeImpact(ir,{targets:["App"]});
  assert.equal(invalid.diagnostics[0].code,"impact.unknown");
});

test("влияние через явный поток и преобразователь проходит к получателю", async t => {
  const dir = await mkdtemp(join(tmpdir(),"impact-derive-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  await writeFile(join(dir,"main.tsp"),'import "@spec-validation/contracts"; using Spec; namespace App;\n'+
    'model Packet { raw:string; } enum Steps { read, parse, save }\n'+
    'op read():Packet; op parse(data:string):int32; op save(count:int32):void;\n'+
    '@call(Steps.read,read) @call(Steps.parse,parse) @call(Steps.save,save)\n'+
    '@derive(Steps.read,Packet,Steps.save,save::parameters.count,parse,{field:"raw"}) op run():void;');
  const report=await runValidation({root:dir,stage:"impact",targets:["App.Packet.raw"]});
  assert.deepEqual(report.diagnostics,[]);
  const [row]=report.impact.results;
  assert.deepEqual(row.direct,["App.read"]);
  assert.deepEqual(new Set(row.indirect),new Set(["App.parse","App.save","App.run"]));
  assert.equal(row.chains[0].via,"App.parse");
  assert.equal(row.chains[0].consumer,"App.save");
  assert.equal(report.impact.flows[0].field,"raw");
  assert.ok(row.paths.find(p=>p.operation==="App.save").steps.some(e=>e.graph==="data"));
});
