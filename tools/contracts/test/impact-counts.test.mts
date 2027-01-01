import type { ImpactDetail } from '../src/index.mjs';
import test from "node:test";
import assert from "node:assert/strict";
import {impactWalker} from "../src/impact-walk.mjs";
import {expandImpact} from "../src/impact.mjs";

const lists = ["operations", "direct", "indirect", "paths", "rules", "conditions",
  "transitions", "flows", "chains", "scenarios", "directScenarios"];
const lengths = (row: ImpactDetail) => Object.fromEntries(lists.map(key => [key, row[key].length]));

function model() {
  const operations = ["display", "log", "allow", "deny", "hidden"];
  const invocations = Object.fromEntries(operations.map(id => [id,
    [{scenario:id}, {scenario:"shared"}, {scenario:"shared"}]]));
  const rules = [
    {id:"onDeny", kind:"transition", owner:"deny", condition:false},
    {id:"onAllow", kind:"transition", owner:"allow"},
    {id:"transfer", owner:"hidden"},
    {id:"context", owner:"display", condition:true},
    {id:"isolated", owner:"hidden", condition:false},
  ];
  const flows = [{rule:"transfer", observations:[{scenario:"shared"}]}];
  const dependencies = [];
  function link(source: string, target: string, graph: string, kind: string, rule?: string) {
    dependencies.push({source, target, graph, kind, ...(rule && {rule})});
  }
  for (const [member, rule, op] of [["P.No", "onDeny", "deny"], ["P.Yes", "onAllow", "allow"]]) {
    link(member, "P", "structural", "hasMember");
    link("P", member, "behavior", "state");
    link(member, rule, "behavior", "transition", rule);
    link(rule, op, "behavior", "owner", rule);
  }
  link("P", "display", "structural", "hasType");
  link("display", "log", "structural", "declares");
  link("log", "display", "data", "flow", "transfer");
  link("transfer", "hidden", "behavior", "owner", "transfer");
  link("proxy", "onDeny", "structural", "declares");
  link("single", "leaf", "structural", "field", "transfer");
  link("left", "P.No", "structural", "hasType");
  link("right", "P.No", "structural", "hasType");
  link("both", "left", "structural", "hasType");
  link("both", "right", "structural", "hasType");
  return {operations, invocations, rules, flows, dependencies};
}

// Для сравнения строим каждую строку полным обходом в ширину со всеми путями.
// Состав отчёта сравниваем до раскрытия, которое само изменяет метки обхода.
function compare(keys: string[], warm: string[] = [], data = model()) {
  const bfs = impactWalker(data), index = impactWalker(data);
  for (const key of warm) assert.deepEqual(index.walk(key).counts, lengths(bfs.details(key)));
  const actual = index.batch(keys);
  const expected = keys.map(key => bfs.details(key));
  assert.deepEqual(actual, expected.map(lengths));
  assert.deepEqual(index.used, bfs.used);
  const dependencies = data.dependencies.filter(index.visited);
  assert.deepEqual(dependencies, data.dependencies.filter(bfs.visited));
  const saved = JSON.parse(JSON.stringify({mode:"compact", ...index.used, dependencies,
    invocations:data.invocations, results:expected.map(({target}) => ({target})),
    rules:data.rules.filter(r => index.used.rules.includes(r.id)),
    flows:data.flows.filter(f => index.used.rules.includes(f.rule))}));
  for (const row of expected) assert.deepEqual(expandImpact(saved, row.target), row);
  return {expected, saved};
}

test("пакет сохраняет порядок первого посещения, контекст и переходы только выбранного состояния", () => {
  const {expected:[member, rule, proxy], saved} = compare(
    ["P.No", "onDeny", "proxy", "both", "display", "isolated", "P.No"], ["single"]);
  assert.deepEqual(member.direct, ["display"]);
  assert.deepEqual(member.indirect, ["deny", "log"]);
  assert.deepEqual(member.transitions, ["onDeny"]);
  assert.deepEqual(member.flows, ["transfer"]);
  assert.deepEqual(member.conditions, ["onDeny", "context"]);
  assert.deepEqual(member.directScenarios, ["display", "shared"]);
  assert.deepEqual(rule.direct, ["deny"]);
  assert.deepEqual(proxy.direct, []);
  assert.deepEqual(proxy.indirect, ["deny"]);
  assert.ok(!saved.dependencies.some(edge => edge.kind === "state"));
  assert.ok(!saved.operations.includes("hidden"));
  assert.ok(!saved.scenarios.includes("hidden"));
  const {expected:[whole]} = compare(["P", "P.No", "P.Yes", "transfer"], ["both", "onDeny"]);
  assert.deepEqual(new Set(whole.transitions), new Set(["onAllow", "onDeny"]));
});

test("правило на ребре и изолированное правило учитываются без перехода к владельцу", () => {
  const {expected:[edge, root], saved} = compare(["single", "isolated"]);
  assert.deepEqual(edge.rules, ["transfer"]);
  assert.deepEqual(edge.chains[0].observations, ["shared"]);
  assert.equal(edge.chains[0].variants, undefined);
  assert.deepEqual(root.conditions, ["isolated"]);
  assert.deepEqual(saved.operations, []);
  assert.deepEqual(saved.scenarios, []);
});

test("пакет считает одну цепочку на правило и сохраняет наблюдения вариантов при раскрытии JSON", () => {
  const data = model();
  const route = { rule: "transfer", fromSite: "hidden#read", toSite: "hidden#write",
    producer: "log", owner: "hidden", consumer: "display", target: "display::parameters.value" };
  const rules = data.rules.map(rule => rule.id === route.rule ? {...rule, kind: "flow", resultGroup: "Failed"} : rule);
  const flows = [
    { ...route, origin: "log::result:Busy", result: "Busy", observations: [{ scenario: "shared" }] },
    { ...route, origin: "log::result:Denied", result: "Denied", observations: [{ scenario: "shared" }] },
  ];
  const {expected:[edge], saved} = compare(["single", "P.No", "both"], [], {...data, rules, flows});
  assert.deepEqual(edge.rules, [route.rule]);
  assert.deepEqual(edge.flows, [route.rule]);
  assert.deepEqual(edge.chains, [{ rule: route.rule, producer: route.producer, caller: route.owner,
    consumer: route.consumer, sites: [route.fromSite, route.toSite], parameter: route.target, via: undefined,
    origin: "log::result:Failed", observations: ["shared"],
    variants: [
      { origin: "log::result:Busy", result: "Busy", observations: ["shared"] },
      { origin: "log::result:Denied", result: "Denied", observations: ["shared"] },
    ],
  }]);
  assert.equal(saved.rules.length, new Set(saved.rules.map(rule => rule.id)).size);
  assert.equal(saved.flows.length, 2);
});

test("поля общего типа используют готовую сводку, незнакомая цепочка с циклом завершается", t => {
  const fields = Array.from({length:16609}, (_, i) => "field" + i);
  const operations = Array.from({length:792}, (_, i) => "op" + i);
  const cycle = Array.from({length:8000}, (_, i) => "loop" + i);
  const edge = (source: string, target: string, kind: string) => ({source, target, kind, graph:"structural"});
  const dependencies = [
    ...fields.map(id => edge(id, "Shared", "hasProperty")),
    ...operations.map(id => edge("Shared", id, "returns")),
    ...cycle.map((id, i) => edge(id, cycle[i+1] ?? cycle.at(-2), "extends")),
  ];
  const index = impactWalker({operations, dependencies, invocations:{}, rules:[], flows:[]});
  const ready = index.walk("Shared");
  const start = performance.now();
  const counts = index.batch([...fields, "Shared", ...operations]);
  t.diagnostic(fields.length + " полей, " + operations.length + " операций за " +
    Math.round(performance.now() - start) + " мс");
  assert.equal(ready.counts.operations, operations.length);
  for (let i = 0; i <= fields.length; i++) assert.deepEqual(counts[i], ready.counts);
  assert.equal(counts.at(-1).direct, 1);
  assert.notEqual(counts[0], counts[1]);
  const mixed = index.batch([fields[0], ...cycle, "Shared"]);
  assert.deepEqual(mixed[0], ready.counts);
  assert.deepEqual(mixed.at(-1), ready.counts);
  assert.ok(mixed.slice(1, -1).every(row => row.operations === 0));
  assert.deepEqual(index.walk(cycle[0]).counts, mixed[1]);
  assert.deepEqual(index.used.operations, operations);
  assert.equal(dependencies.filter(index.visited).length, dependencies.length);
});

test("общий цикл, несколько блоков и неполное последнее слово дают точные счётчики", t => {
  const operations = Array.from({length:768}, (_, i) => "op" + i);
  const rules = Array.from({length:16401}, (_, i) => ({id:"rule" + i, owner:operations[i % operations.length],
    kind:i % 4 ? "requires" : "transition", condition:i % 3 ? false : undefined}));
  const invocations = Object.fromEntries(operations.map((id, i) => [id,
    [{scenario:"all"}, {scenario:"s" + i % 97}]]));
  const flows = rules.filter((_, i) => i % 5 === 0).map(({id}) => ({rule:id, observations:[{scenario:"all"}]}));
  const dependencies = rules.map(({id, owner}) => ({source:id, target:owner, kind:"owner", graph:"behavior", rule:id}));
  for (const [i, source] of operations.entries()) dependencies.push({source, target:operations[(i+1) % operations.length],
    kind:"call", graph:"behavior"});
  for (const {id} of rules) dependencies.push({source:"field" + id, target:id, kind:"field", graph:"structural"});
  const data = {operations, rules, flows, invocations, dependencies};
  const keys = [...rules.map(r => r.id), ...rules.map(r => "field" + r.id)];
  const start = performance.now();
  const counts = impactWalker(data).batch(keys);
  t.diagnostic(keys.length + " целей за " + Math.round(performance.now() - start) + " мс");
  const bfs = impactWalker(data);
  const rule = lengths(bfs.details(keys[0])), field = lengths(bfs.details(keys.at(-1)));
  assert.equal(rule.rules, rules.length);
  assert.equal(rule.direct, 1);
  assert.equal(field.direct, 0);
  assert.equal(field.scenarios, 98);
  for (let i = 0; i < keys.length; i++) assert.deepEqual(counts[i], i < rules.length ? rule : field);
});
