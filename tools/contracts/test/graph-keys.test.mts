import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DirectedGraph, MultiDirectedGraph } from "graphology";
import { graphMetrics, importGraph, runValidation, simulate } from "../src/index.mjs";
import { contractGraph, prepareGraph } from "../src/contract-graph.mjs";
import { readPrepared } from "../src/prepared-cache.mjs";
import type { ScenarioGraph } from "../src/scenario-model.mjs";

const names = [...new Set(["constructor", "__proto__", "hasOwnProperty", "toString",
  ...Object.getOwnPropertyNames(Object.prototype)])];

test("Имена свойств Object.prototype на обоих концах дуг, петля и параллельные рёбра", () => {
  const original = new MultiDirectedGraph();
  const descriptors = Object.getOwnPropertyDescriptors(Object.prototype);
  const graph = contractGraph();
  for (const [i, key] of names.entries()) {
    const target = names[(i + 1) % names.length];
    graph.mergeDirectedEdgeWithKey(key, key, target);
    graph.mergeDirectedEdgeWithKey(key, key, target);
  }
  graph.mergeDirectedEdgeWithKey("parallel", names[0], names[1]);
  graph.mergeDirectedEdgeWithKey("loop", "toString", "toString");
  const expected = graph.export(), json = JSON.parse(JSON.stringify(expected));
  assert.deepEqual(expected.edges.map(edge => edge.key), [...names, "parallel", "loop"]);
  for (const g of [graph, graph.copy(), importGraph(json), contractGraph().import(json)]) {
    assert.deepEqual(g.export(), expected);
    assert.deepEqual(graphMetrics(g), {
      nodes: names.length, edges: names.length + 2, components: 1, scc: 1,
      cyclic: 1, branches: 2, fanIn: 2, fanOut: 2, rank: 3,
    });
    for (const [i, key] of names.entries()) {
      const target = names[(i + 1) % names.length];
      assert.ok(g.hasEdge(key) && g.hasDirectedEdge(key));
      assert.ok(g.hasEdge(key, target) && g.hasDirectedEdge(key, target));
      assert.equal(g.hasEdge(target, key), false);
      assert.equal(g.hasDirectedEdge("missing", target), false);
      assert.ok(g.outNeighbors(key).includes(target));
      assert.ok(g.inNeighbors(target).includes(key));
    }
    g.dropEdge("parallel");
    assert.ok(g.hasEdge(names[0], names[1]));
    g.clearEdges();
    for (const key of names) {
      assert.deepEqual(g.neighbors(key), []);
      assert.equal(g.hasEdge(key, key), false);
      assert.equal(g.areOutNeighbors(key, key), false);
    }
    g.import({ edges: json.edges });
    assert.deepEqual(g.export(), expected);
    g.clear();
    assert.deepEqual(g.import(json).export(), expected);
  }
  assert.deepEqual(Object.getOwnPropertyDescriptors(Object.prototype), descriptors);
  for (const { value } of Object.values(descriptors)) {
    if (typeof value === "function") assert.equal(Object.hasOwn(value, "previous"), false);
  }
  assert.equal(new MultiDirectedGraph().hasEdge, original.hasEdge);
  assert.notEqual(graph.hasEdge, original.hasEdge);
});

test("Метрики читают внешний граф без изменения экземпляра и копируют только при коллизии", t => {
  const graph = new MultiDirectedGraph();
  const copy = t.mock.method(graph, "nullCopy");
  graph.mergeDirectedEdgeWithKey("a", "ordinary", "void");
  assert.equal(graphMetrics(graph).edges, 1);
  assert.equal(copy.mock.callCount(), 0);
  graph.mergeDirectedEdgeWithKey("b", "__proto__", "void");
  const original = graph.export(), method = graph.hasDirectedEdge;
  assert.deepEqual(graphMetrics(graph), { nodes: 3, edges: 2, components: 1, scc: 3,
    cyclic: 0, branches: 0, fanIn: 2, fanOut: 1, rank: 0 });
  assert.equal(copy.mock.callCount(), 1);
  assert.deepEqual(graph.export(), original);
  assert.equal(graph.hasDirectedEdge, method);
  const prepared = importGraph(original);
  const repeat = t.mock.method(prepared, "nullCopy");
  assert.equal(graphMetrics(prepared).edges, 2);
  assert.equal(repeat.mock.callCount(), 0);
});

test("simulate сохраняет входящие дуги внешнего графа, их порядок, атрибуты и слушателей", () => {
  const target: ScenarioGraph = new MultiDirectedGraph();
  target.addNode("target", { kind: "operation" });
  for (const [key, from] of [["orig", "__proto__"], ["later", "ordinary"], ["parallel", "__proto__"], ["loop", "target"]]) {
    target.mergeDirectedEdgeWithKey(key, from, "target", { kind: "test", rule: key });
  }
  const before = target.export(), attrs = target.getAttributes();
  const node = target.getNodeAttributes("target"), edge = target.getEdgeAttributes("orig");
  const events: string[] = [];
  target.on("nodeAdded", entry => events.push(entry.key));
  target.on("edgeAdded", entry => events.push(entry.key));
  target.on("edgeDropped", entry => events.push(entry.key));
  target.on("edgesCleared", () => events.push("edgesCleared"));
  target.on("cleared", () => events.push("cleared"));
  const ir = { operations: [], operationAliases: {}, types: [], rules: [], formalizationExceptions: [], diagnostics: [] };
  const { graph } = simulate(ir, { id: "scenario", steps: [] }, target);
  assert.equal(graph, target);
  assert.deepEqual(events, ["scenario"]);
  assert.equal(graph.getAttributes(), attrs);
  assert.equal(graph.getNodeAttributes("target"), node);
  assert.equal(graph.getEdgeAttributes("orig"), edge);
  assert.deepEqual(graph.export().nodes.slice(0, -1), before.nodes);
  assert.deepEqual(graph.export().edges, before.edges);
  assert.deepEqual(graph.inNeighbors("target"), ["__proto__", "ordinary", "target"]);
  assert.deepEqual(graph.inEdges("target"), ["parallel", "orig", "later", "loop"]);
  assert.deepEqual(graphMetrics(graph), { nodes: 4, edges: 4, components: 2, scc: 4,
    cyclic: 1, branches: 1, fanIn: 4, fanOut: 2, rank: 2 });
  graph.dropNode("target");
  assert.deepEqual(events, ["scenario", "loop", "parallel", "orig", "later"]);
  assert.deepEqual(graph.edges(), []);
  assert.equal(graph.outDegree("__proto__"), 0);
  assert.equal(graph.selfLoopCount, 0);
});

test("Обычные имена дают прежний экспорт, простой граф сохраняет уникальность дуг", t => {
  const original = new MultiDirectedGraph(), graph = contractGraph();
  for (const g of [original, graph]) {
    g.setAttribute("name", "example");
    g.mergeDirectedEdgeWithKey("key", "step.1", "op/step", { kind: "call" });
    g.mergeDirectedEdgeWithKey("copy", "step.1", "op/step");
    g.mergeDirectedEdgeWithKey("cycle", "op/step", "step.1");
    g.mergeNode("1", { kind: "call" });
  }
  assert.equal(JSON.stringify(graph), JSON.stringify(original));
  assert.deepEqual(graphMetrics(graph), graphMetrics(original));
  const copy = t.mock.method(original, "nullCopy");
  assert.equal(prepareGraph(original), original);
  assert.equal(copy.mock.callCount(), 0);
  assert.deepEqual(original.export(), graph.export());

  const simple = prepareGraph(new DirectedGraph());
  simple.mergeDirectedEdge("constructor", "__proto__");
  simple.mergeDirectedEdge("constructor", "__proto__");
  assert.equal(simple.size, 1);
  const mixed = simple.copy({ type: "mixed" });
  mixed.mergeUndirectedEdge("toString", "hasOwnProperty");
  assert.ok(mixed.hasEdge("hasOwnProperty", "toString"));
  assert.ok(mixed.hasUndirectedEdge("toString", "hasOwnProperty"));
  assert.equal(mixed.hasDirectedEdge("toString", "hasOwnProperty"), false);
});

test("TypeSpec, сценарии, JSON и кеш сохраняют особые имена и метрики всех графов", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "contracts-graph-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "model.cache");
  await writeFile(join(root, "main.tsp"), `import "@spec-validation/contracts";
enum Step { inner, after }
model hasOwnProperty { value: string; }
op constructor(): void;
op toString(): void;
@Spec.call(Step.inner, constructor)
@Spec.call(Step.after, toString, {after: Step.inner})
op __proto__(): void;
op valueOf(input:hasOwnProperty):hasOwnProperty;`);
  await writeFile(join(root, "scenarios.feature"), `# language: ru
Функция: Проверка имён
  Сценарий: Вложенные вызовы
    Когда вызываю __proto__() как job
    И вызываю constructor() как nested на job.Step.inner
    Тогда nested имеет тип void
    Когда вызываю toString() как additional на job.Step.after
    Тогда additional имеет тип void
    И job имеет тип void
`);
  const options = { root, stage: "all", graphs: true };
  const report = await runValidation(options);
  assert.deepEqual(report.diagnostics, []);
  assert.equal(report.ok, true);
  assert.equal(report.scenarios[0].status, "passed");
  assert.ok(report.complexity && "articulations" in report.complexity);
  assert.deepEqual(report.complexity.articulations, ["__proto__"]);
  assert.deepEqual(report.graphs?.structural?.edges.filter(e => e.source === "__proto__").map(e => e.key),
    ['["__proto__","returnType","void"]', '["__proto__","returns","void"]']);
  for (const key of ["structural", "data", "behavior", "scenarios"] as const) {
    const saved = JSON.parse(JSON.stringify(report.graphs?.[key]));
    const restored = importGraph(saved);
    assert.deepEqual(restored.export(), saved);
    assert.deepEqual(graphMetrics(restored), report.metrics[key]);
  }
  assert.equal((await runValidation({ root, prepare: file })).cache?.status, "created");
  const { cache, ...reused } = await runValidation({ ...options, prepared: file });
  assert.equal(cache?.status, "reused");
  assert.deepEqual(reused, report);
  const { ir, analysis } = await readPrepared(file, { root, entries: ["main.tsp"] });
  for (const key of ["structural", "data", "behavior"] as const) {
    const graph = key === "structural" ? ir.structural : analysis[key];
    assert.ok(graph);
    assert.deepEqual(graphMetrics(graph), report.metrics[key]);
  }
  const target: ScenarioGraph = new MultiDirectedGraph();
  target.addNode("__proto__", { kind: "operation" });
  const { graph } = simulate(ir, report.scenarios[0], target);
  assert.equal(graph, target);
  assert.deepEqual(graphMetrics(graph), report.metrics.scenarios);
  graph.clearEdges();
  graph.mergeDirectedEdgeWithKey("again", "constructor", "__proto__", { kind: "test" });
  assert.deepEqual(graph.inNeighbors("__proto__"), ["constructor"]);
});

test("Длинный цикл с параллельными рёбрами и повторное заполнение звезды", t => {
  global.gc?.();
  const start = performance.now(), before = process.memoryUsage().heapUsed;
  const n = 20000, id = (i: number) => names[i] ?? "op" + i;
  const graph = contractGraph();
  for (let i = 0; i < n; i++) {
    const from = id(i), to = id((i + 1) % n);
    graph.mergeDirectedEdgeWithKey("e" + i, from, to);
    if (i % 100 === 0) graph.mergeDirectedEdgeWithKey("p" + i, from, to);
  }
  assert.deepEqual(graphMetrics(graph), { nodes: n, edges: n + n / 100, components: 1, scc: 1,
    cyclic: 1, branches: n / 100, fanIn: 2, fanOut: 2, rank: 1 + n / 100 });
  graph.clearEdges();
  for (const key of graph.nodes()) graph.addDirectedEdgeWithKey(key, key, "__proto__");
  assert.deepEqual(graphMetrics(graph), { nodes: n, edges: n, components: 1, scc: n,
    cyclic: 1, branches: 0, fanIn: n, fanOut: 1, rank: 1 });
  t.diagnostic(n + " узлов — " + Math.round(performance.now() - start) + " мс, изменение кучи " +
    Math.round((process.memoryUsage().heapUsed - before) / 1048576) + " МиБ");
});
