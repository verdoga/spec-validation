import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { check } from "../spec_validation/checks/typespec.mjs";
import { temporaryDirectory } from "../spec_validation/process.mjs";
import type { TypeSpecOptions } from "../spec_validation/typespec-options.mjs";

function project(t: TestContext) {
  const root = temporaryDirectory();
  t.after(root.close);
  async function validate(source: string, options: TypeSpecOptions, error?: RegExp) {
    writeFileSync(join(root.path, "main.tsp"), source);
    const [compilation, result] = await check(root.path, options);
    assert.ok(compilation.ok, compilation.message);
    assert.equal(result.id, options.patterns ? "patterns" : "models", result.message);
    assert.equal(result.ok, !error, result.message);
    if (error) assert.match(result.message, error);
  }
  return { root: root.path, validate };
}

const key = '@pattern("^X+$") scalar Key extends string;\n';
const patterns = { coverAll: true, scalars: { Key: { accept: ["X"], reject: ["bad"] } } };

test("Унаследованный @pattern действует через промежуточный скаляр, coverAll ограничен проектом", async t => {
  const { root, validate } = project(t);
  const library = join(root, "node_modules", "shared");
  mkdirSync(library, { recursive: true });
  writeFileSync(join(library, "package.json"), JSON.stringify({ name: "shared", version: "1.0.0", tspMain: "main.tsp" }));
  writeFileSync(join(library, "main.tsp"), 'namespace Shared; @pattern("^X") scalar Prefix extends string;');
  const source = 'import "shared"; scalar Base extends Shared.Prefix; @pattern("^[A-Z][0-9]$") scalar Key extends Base;';
  const examples = (value: string) => ({ patterns: { coverAll: true, scalars: { Key: { accept: [value] } } } });
  await validate(source, examples("X1"));
  await validate(source, examples("Y1"), /Key — отклонено "Y1"/);
  await validate(source, examples("XY"), /Key — отклонено "XY"/);
  await validate(source + '\nconst item: Base = "Y1";', examples("X1"), /main\.tsp:2 — недопустимое значение Base/);
  await validate(source + '\n@pattern("^X") scalar Other extends string;', examples("X1"), /Нет примеров @pattern для Other/);
});

test("Длина @pattern и forbid проверяется до сопоставления, включая отрицательные примеры", async t => {
  const { validate } = project(t);
  const limit = "z".repeat(16_384);
  const options = (forbid: string[]) => ({ patterns: { scalars: { Key: { reject: ["bad"], forbid } } } });
  await validate(key, options([limit]));
  await validate(key, options([limit + "z"]), /Key — превышен лимит проверки forbid\[0\]/);
  const base = '@pattern("' + limit + 'z") scalar Base extends string;\n';
  await validate(base + '@pattern("^X") scalar Key extends Base;', options(["z"]), /Base — превышен лимит проверки @pattern/);
});

test("Правило field охватывает литералы и значения по умолчанию полей и параметров", async t => {
  const { validate } = project(t);
  const options = { patterns: { scalars: { Key: { accept: ["X"], field: "key" } } } };
  await validate(key + 'model Item { key?: Key = "X"; text?: string = "bad"; } op read(key?: Key = "XX"): void;', options);
  for (const source of [
    'model Item { key?: Key = "bad"; }',
    'op read(key?: string = "bad"): void;',
    'model Item { key: "bad"; }',
    'const item = #{ key: "bad" };',
  ]) {
    await validate(key + source, options, /main\.tsp:2 — недопустимое значение Key/);
  }
});

test("Типизированные const передают ограничения полям моделей и элементам массивов", async t => {
  const { validate } = project(t);
  const source = key + "model Base { code: Key; } model Item extends Base { next?: Item[]; }\n";
  await validate(source + 'const item: Item = #{code:"X", next: #[#{code:"XX"}]};', { patterns });
  for (const expression of [
    'const item: Item = #{code:\n"bad"};',
    'const list: Key[] = #["X",\n"bad"];',
    'const item: Item = #{code:"X", next: #[#{code:\n"bad"}]};',
    'const pair: [string, Key] = #["bad",\n"bad"];',
    'const map: Record<Key> = #{first:\n"bad"};',
  ]) {
    await validate(source + expression, { patterns }, /main\.tsp:4 — недопустимое значение Key/);
  }
});

test("Проверка const не выбирает ветвь объединения и не разворачивает ссылки", async t => {
  const { validate } = project(t);
  await validate(key + [
    'const text = "bad";',
    'const ref: Key = text;',
    'const pair: [string, Key] = #["bad", "X"];',
    'const choices: (Key | string)[] = #["bad"];',
    'const item: { code: Key | string } = #{code: "bad"};',
  ].join("\n"), { patterns });
});

test("fields принимает короткое и полное имена встроенного скаляра и псевдоним, сохраняя проверку типа", async t => {
  const { validate } = project(t);
  const source = "alias Text = string; model Box { value: string; count: int32; }";
  const rule = (value: string) => ({ select: { name: "Box" }, fields: { value, count: "int32" } });
  await validate(source, { models: ["string", "TypeSpec.string", "Text"].map(rule) });
  await validate(source, { models: [rule("int32")] }, /Box — требуется поле value типа int32/);
  await validate(source, { models: [rule("TypeSpec.int32")] }, /Box — требуется поле value типа TypeSpec\.int32/);
});
