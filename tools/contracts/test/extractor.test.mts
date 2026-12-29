import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MultiDirectedGraph } from "graphology";
import { compileSpec } from "../src/compiler.mjs";

test("Повтор связи пропускается, параллельные связи разных видов сохраняют порядок", async t => {
  const root = await mkdtemp(join(tmpdir(), "spec-extractor-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "main.tsp"), `import "@spec-validation/contracts";
@error model Failure {}
union Choice { first: Failure, ok: string, second: Failure }
@Spec.snapshot(Failure)
@Spec.snapshot(Failure)
op fail(): Failure;
op pair(): [Failure, string, Failure];`);

  // Повторный merge обновил бы атрибуты, хотя число рёбер осталось бы тем же.
  const merge = t.mock.method(MultiDirectedGraph.prototype, "mergeDirectedEdgeWithKey");
  const { structural, diagnostics, types, rules } = await compileSpec({ root, entries: ["main.tsp"] });
  assert.deepEqual(diagnostics, []);
  const tuple = "[Failure, string, Failure]";
  const expected = [
    ["Choice", "hasVariant", "Failure"],
    ["Choice", "hasVariant", "string"],
    ["fail", "returnType", "Failure"],
    ["fail", "returns", "Failure"],
    ["fail", "mayReturnError", "Failure"],
    [tuple, "element", "Failure"],
    [tuple, "element", "string"],
    ["pair", "returnType", tuple],
    ["pair", "returns", tuple],
    ["fail", "snapshot", "Failure"],
  ];
  const keys = expected.map(edge => JSON.stringify(edge));
  assert.deepEqual(merge.mock.calls.map(call => call.arguments[0]), keys);
  assert.deepEqual(structural.edges(), keys);
  assert.deepEqual([...structural.edgeEntries()].map(({source, attributes, target}) =>
    [source, attributes.kind, target]), expected);
  assert.deepEqual(types.find(t => t.id === "Choice")?.variants, ["Failure", "string", "Failure"]);
  assert.deepEqual(types.find(t => t.id === tuple)?.elements, ["Failure", "string", "Failure"]);
  assert.deepEqual(rules.map(rule => rule.source.line), [4, 5]);
});
