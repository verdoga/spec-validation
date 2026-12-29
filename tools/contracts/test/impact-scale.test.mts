import test from "node:test";
import assert from "node:assert/strict";
import {fileURLToPath} from "node:url";
import {MultiDirectedGraph} from "graphology";
import {analyzeImpact, analyzeSpec, compileSpec, expandImpact, runScenarios} from "@spec-validation/contracts";

const source = {file:"main.tsp", line:1, column:1};

// Общий тип, 16 609 полей, 792 операции и 3 798 параметров.
function model(fields = 16609, depth = 0) {
  const structural = new MultiDirectedGraph();
  const common = {id:"App.Common", kind:"Model", properties:[], source};
  const ir = {types:[common,{id:"string",kind:"Scalar"}], operations:[], rules:[], structural};
  structural.addNode(common.id, common);
  structural.addNode("string", {kind:"Scalar"});
  for (let i=0; i<fields; i++) {
    const name = "tag"+i, id = common.id+"."+name;
    const field = {name,type:"string",optional:false};
    common.properties.push(field);
    structural.addNode(id, {kind:"Property", ...field, source});
    structural.addDirectedEdge(common.id, id, {kind:"hasProperty"});
    structural.addDirectedEdge(id, "string", {kind:"hasType"});
  }
  let endpoint = common.id;
  for (let i=0; i<depth; i++) {
    const derived = {id:"App.Chain"+i, kind:"Model", properties:[], source, base:endpoint};
    ir.types.push(derived);
    structural.addNode(derived.id, derived);
    structural.addDirectedEdge(derived.id, endpoint, {kind:"extends"});
    endpoint = derived.id;
  }
  for (let i=0; i<792; i++) {
    const id = "App.run"+i, op = {id, source, parameters:[], returns:["void"]};
    ir.operations.push(op);
    structural.addNode(id, {kind:"Operation", ...op});
    for (let j=0; j<(i<630 ? 5 : 4); j++) {
      const name = "arg"+j, pid = id+"::parameters."+name, param = {name, type:endpoint};
      op.parameters.push(param);
      structural.addNode(pid, {kind:"Parameter", source, ...param});
      structural.addDirectedEdge(id, pid, {kind:"hasParameter"});
      structural.addDirectedEdge(pid, endpoint, {kind:"hasType"});
    }
  }
  const analysis = analyzeSpec(ir);
  assert.deepEqual(analysis.diagnostics, []);
  return {ir, graphs:{structural, ...analysis}};
}

test("все 21 200 целей обработаны, последняя строка согласована и восстанавливается после JSON", () => {
  const {ir, graphs} = model();
  const result = analyzeImpact(ir, {graphs});
  assert.equal(result.status, "evaluated");
  assert.equal(result.truncated, false);
  assert.equal(result.mode, "compact");
  assert.equal(result.processed, 21200);
  assert.equal(result.total, result.processed);
  assert.equal(result.results.length, result.total);
  assert.equal(result.operations.length, 792);
  assert.equal(new Set(result.results.map(r => r.target)).size, result.total);
  for (const {target, counts} of result.results) {
    const n = target.startsWith("App.Common") ? 792 : 1;
    assert.equal(counts.operations, n);
    assert.equal(counts.direct, n);
    assert.equal(counts.indirect, 0);
    assert.equal(counts.paths, n);
  }
  assert.equal(result.results.at(-1).target, "App.run791::parameters.arg3");
  const raw = JSON.stringify(result);
  assert.ok(raw.length < 16 * 1024 * 1024);
  const saved = JSON.parse(raw);
  for (const target of ["App.Common.tag216", "App.Common.tag16608", saved.results.at(-1).target]) {
    const detailed = analyzeImpact(ir, {graphs, targets:[target]});
    assert.equal(detailed.mode, "detailed");
    assert.deepEqual(expandImpact(saved, target), detailed.results[0]);
    assert.deepEqual(expandImpact(detailed, target), detailed.results[0]);
  }
  assert.throws(() => expandImpact(saved, "Absent"), RangeError);
});

test("неизвестное имя после миллиона посещений не скрыто, известные цели представлены целиком", () => {
  const {ir, graphs} = model(250);
  const targets = Array.from({length:250}, (_,i) => "App.Common.tag"+i);
  const result = analyzeImpact(ir, {graphs, targets:[...targets, "App.missing", "App.run790"]});
  assert.equal(result.status, "partial");
  assert.equal(result.reason, "unknown-target");
  assert.equal(result.total, 252);
  assert.equal(result.processed, 251);
  assert.equal(result.truncated, false);
  assert.deepEqual(result.diagnostics.map(d => d.code), ["impact.unknown"]);
  assert.equal(expandImpact(result,targets.at(-1)).paths.length, 792);
  assert.deepEqual(expandImpact(result, "App.run790").direct, ["App.run790"]);
});

test("одна цель сохраняет все объяснения при 152 064 шагах и при смене представления", () => {
  for (const [depth, mode] of [[190,"detailed"], [1000,"compact"]]) {
    const {ir, graphs} = model(0, depth);
    const target = "App.Common", result = analyzeImpact(ir, {graphs, targets:[target]});
    assert.equal(result.mode, mode);
    assert.equal(result.status, "evaluated");
    assert.equal(result.truncated, false);
    const row = expandImpact(result, target);
    assert.equal(row.paths.length, 792);
    for (const {operation, steps} of row.paths) {
      assert.equal(steps.length, depth+2);
      assert.equal(steps[0].source, target);
      assert.equal(steps.at(-1).target, operation);
    }
  }
});

test("компактный отчёт сохраняет правила, косвенные вызовы, поток, псевдоним и реальные наблюдения", async () => {
  const root = fileURLToPath(new URL("../examples/dispatch/", import.meta.url));
  const ir = await compileSpec({root, entries:["main.tsp"]});
  const {scenarios} = await runScenarios(ir, {root, features:["dispatch.feature","rejection.feature"]});
  const graphs = {structural:ir.structural, ...analyzeSpec(ir)};
  for (let i=0; i<7000; i++) {
    const name = "Parcel.Label.extra"+i;
    ir.structural.addNode(name, {kind:"Property", source});
    ir.structural.addDirectedEdge("Parcel.Label", name, {kind:"hasProperty"});
  }
  ir.operationAliases["Parcel.compat"] = "Parcel.send";
  ir.structural.addNode("Parcel.compat", {kind:"Operation", source});
  const result = analyzeImpact(ir, {graphs, scenarios});
  assert.equal(result.mode, "compact");
  const saved = JSON.parse(JSON.stringify(result));
  const targets = ["Parcel.Label.id", "Parcel.Phase.Rejected", "Parcel.compat", result.flows[0].rule];
  const detailed = analyzeImpact(ir, {graphs, targets, scenarios});
  for (const row of detailed.results) {
    const actual = expandImpact(saved, row.target);
    assert.deepEqual(actual, row);
    const {counts} = saved.results.find(r => r.target === row.target);
    for (const [key, count] of Object.entries(counts)) assert.equal(row[key].length, count, key);
  }
  assert.equal(expandImpact(saved, "Parcel.Label.id").chains[0].observations.length, 2);
});

test("изменение состояния не затрагивает переходы соседей через общий тип enum", () => {
  const {ir} = model(350);
  const {structural} = ir;
  const protocol = "App.P", open = protocol+".Open", accepted = protocol+".Accepted", denied = protocol+".Denied";
  const accept = "App.accept", deny = "App.deny", display = "App.display";
  const type = {id:protocol, kind:"Enum", source, members:[open,accepted,denied]};
  ir.types.push(type);
  structural.addNode(protocol, type);
  for (const member of type.members) {
    structural.addNode(member, {kind:"EnumMember"});
    structural.addDirectedEdge(protocol, member, {kind:"hasMember"});
  }
  for (const id of [accept,deny,display]) {
    const parameters = id === display ? [{name:"phase",type:protocol}] : [];
    ir.operations.push({id, source, parameters, returns:["void"]});
    structural.addNode(id, {kind:"Operation", source});
  }
  const param = display+"::parameters.phase";
  structural.addNode(param, {kind:"Parameter", source});
  structural.addDirectedEdge(display, param, {kind:"hasParameter"});
  structural.addDirectedEdge(param, protocol, {kind:"hasType"});
  const rule = (owner: string, kind: string, ...args: unknown[]) => ({id:owner+"@"+kind, kind, owner, args, source});
  ir.rules.push(rule(protocol,"protocol",open,"string",{terminal:[accepted,denied]}),
    rule(accept,"transition",open,accepted,"void"), rule(deny,"transition",open,denied,"void"));
  const graphs = {structural,...analyzeSpec(ir)};
  assert.deepEqual(graphs.diagnostics, []);
  const [member,whole] = analyzeImpact(ir, {graphs, targets:[denied, protocol]}).results;
  assert.deepEqual(member.direct, [display]);
  assert.deepEqual(member.indirect, [deny]);
  assert.deepEqual(member.transitions, [deny+"@transition"]);
  assert.deepEqual(new Set(whole.operations), new Set([accept,deny,display]));
  const large = analyzeImpact(ir, {graphs});
  const filtered = analyzeImpact(ir, {graphs, targets:[denied,...Array.from({length:350},(_,i) => "App.Common.tag"+i)]});
  for (const report of [large, filtered]) {
    assert.equal(report.mode, "compact");
    assert.deepEqual(expandImpact(JSON.parse(JSON.stringify(report)), denied), member);
  }
  assert.deepEqual(expandImpact(large, protocol), whole);
});
