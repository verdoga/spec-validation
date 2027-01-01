import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MultiDirectedGraph } from "graphology";
import { analyzeSpec } from "../src/analysis.mjs";
import { compileSpec } from "../src/compiler.mjs";
import { normalizeLimits, withComputeLimits } from "../src/compute-limits.mjs";
import { InputError } from "../src/pipeline-options.mjs";
import { assertAvailable, clearPrepared, discardTemporary, fingerprint, readPrepared, readPreparedModel, writePrepared }
  from "../src/prepared-cache.mjs";

const entries = ["main.tsp"];

async function project(t: TestContext, text = "op run():void;") {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "spec-contracts-cache-")));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const root = join(dir, "project"), file = join(dir, "contracts.cache");
  await mkdir(root);
  await writeFile(join(root, entries[0]), text);
  return {dir, root, file, entries};
}

async function compile({root, file}: {root: string; file: string}) {
  const key = await fingerprint(root, entries);
  const ir = await compileSpec({root, entries, prepare:file});
  assert.deepEqual(ir.diagnostics, []);
  return {root, entries, fingerprint:key, ir, analysis:analyzeSpec(ir)};
}

const stale = (error: unknown) => error instanceof InputError && /устарел/.test(error.message);

test("Кеш сохраняет IR и упорядоченные мультиграфы всех примеров без потери полей", async t => {
  const {file} = await project(t);
  for (const name of ["approval", "bulletin", "counters", "dispatch"]) {
    const root = await realpath(fileURLToPath(new URL("../examples/" + name, import.meta.url)));
    const prepared = await compile({root, file});
    const {structural, ...ir} = await compileSpec({root, entries});
    const {data, behavior, ...analysis} = analyzeSpec({...ir, structural});
    await writePrepared(file, prepared);
    assert.equal((await lstat(file)).mode & 0o777, 0o600);
    const loaded = await readPrepared(file, {root, entries});
    assert.ok("analysis" in loaded);
    assert.deepEqual(loaded.ir, {...ir, structural:loaded.ir.structural});
    assert.deepEqual(loaded.analysis, {...analysis, data:loaded.analysis.data, behavior:loaded.analysis.behavior});
    for (const [key, graph] of Object.entries({structural, data, behavior})) {
      const saved = loaded.ir[key] ?? loaded.analysis[key];
      assert.ok(saved instanceof MultiDirectedGraph);
      assert.deepEqual(saved.export(), graph.export());
    }
    await clearPrepared(file, {root});
    await assert.rejects(lstat(file), {code:"ENOENT"});
  }
});

test("Кеш сохраняет тип получателя вне сигнатуры операции", async t => {
  const opts = await project(t, `import "@spec-validation/contracts";
using Spec;
scalar Slot extends string;
@receiver(Slot) op read(): void;
`);
  const prepared = await compile(opts);
  await writePrepared(opts.file, prepared);
  const loaded = await readPrepared(opts.file, opts);
  assert.ok("analysis" in loaded);
  assert.equal(loaded.analysis.behavior.getNodeAttribute("read", "receiverType"), "Slot");
  assert.deepEqual(loaded.ir.operations.find(op => op.id === "read").parameters, []);
  assert.deepEqual(loaded.ir.rules.find(rule => rule.owner === "read" && rule.kind === "receiver").args, ["Slot"]);
});

test("Кеш компиляции восстанавливает полный структурный граф для нового анализа", async t => {
  const {root, file} = await project(t, "model Item {value: string;} op load(): Item;");
  const ir = await compileSpec({root, entries, prepare:file});
  await writePrepared(file, {root, entries, fingerprint:await fingerprint(root, entries), ir});
  const body = await readFile(file, "utf8");
  for (const name of ["usage", "analysis", "protocols", "data", "behavior"]) {
    assert.ok(!body.includes('["' + name + '"'));
  }
  const limits = normalizeLimits({"condition-work":20});
  const loaded = await readPrepared(file, {root, entries, graphs:[], limits});
  assert.ok(!("analysis" in loaded));
  assert.deepEqual(loaded.ir.structural.export(), ir.structural.export());
  assert.deepEqual(loaded.ir, {...ir, structural:loaded.ir.structural});
  assert.deepEqual(withComputeLimits(limits, () => analyzeSpec(loaded.ir).metrics),
    withComputeLimits(limits, () => analyzeSpec(ir).metrics));
  await clearPrepared(file, {root});
});

test("Полный кеш переиспользует статический анализ при совпадении лимитов и отдаёт IR при повторной проверке", async t => {
  const opts = await project(t, `import "@spec-validation/contracts";
@Spec.requires(#{gt: #[#{path: "arg.value"}, 0]})
op run(value: int32): void;
`);
  const prepared = await compile(opts), {ir} = prepared;
  const limits = normalizeLimits({"condition-work":1000});
  const analysis = withComputeLimits(limits, () => analyzeSpec(ir));
  assert.ok(analysis.usage?.["condition-work"].total);
  await assert.rejects(writePrepared(opts.file, {...prepared, analysis, limits:{"condition-work":1}}),
    /Лимиты кеша отличаются/);
  await assert.rejects(lstat(opts.file), {code:"ENOENT"});
  await writePrepared(opts.file, {...prepared, analysis});
  const selected = await readPrepared(opts.file, {...opts, graphs:["behavior"], limits});
  assert.ok("analysis" in selected);
  assert.deepEqual(selected.analysis.usage, analysis.usage);
  assert.deepEqual(selected.analysis.behavior?.export(), analysis.behavior.export());
  assert.equal(selected.analysis.data, undefined);
  assert.equal(selected.ir.structural, undefined);

  for (const request of [{limits, recheck:true}, {limits:{"condition-work":1}}, {}]) {
    const loaded = await readPrepared(opts.file, {...opts, graphs:[], ...request});
    assert.ok(!("analysis" in loaded));
    assert.deepEqual(loaded.ir.structural.export(), ir.structural.export());
    assert.deepEqual(loaded.ir, {...ir, structural:loaded.ir.structural});
  }
  const bytes = await readFile(opts.file);
  const offset = bytes.indexOf('["usage",');
  assert.ok(offset > 0);
  bytes[offset + 2] ^= 1;
  await writeFile(opts.file, bytes);
  await assert.rejects(readPrepared(opts.file, {...opts, recheck:true}), InputError);
  await assert.rejects(readPreparedModel(opts.file, opts), InputError);
});

test("Чтение IR для фокуса не материализует графы обоих форматов кеша", async t => {
  const opts = await project(t, "model Item {value: string;} op load(): Item;");
  const prepared = await compile(opts), {structural, ...expected} = prepared.ir;
  assert.ok(structural.order);
  for (const analysis of [undefined, prepared.analysis]) {
    await writePrepared(opts.file, {...prepared, analysis});
    const mock = t.mock.method(MultiDirectedGraph.prototype, "addNode", () => assert.fail("граф не нужен"));
    try {
      const ir = await readPreparedModel(opts.file, opts);
      assert.deepEqual(ir, expected);
    } finally {
      mock.mock.restore();
    }
    await clearPrepared(opts.file, opts);
  }
});

test("Ошибочная компиляция и анализ с фокусом не сохраняются", async t => {
  const opts = await project(t, "op run(): UnknownType;");
  const ir = await compileSpec({root:opts.root, entries, prepare:opts.file});
  assert.ok(ir.diagnostics.some(item => item.severity === "error"));
  await assert.rejects(writePrepared(opts.file, {...opts, fingerprint:await fingerprint(opts.root, entries), ir}), InputError);
  await writeFile(join(opts.root, entries[0]), "op run(): void;");
  const prepared = await compile(opts), analysis = analyzeSpec(prepared.ir, {operation:"run"});
  assert.ok(analysis.focus?.partial);
  await assert.rejects(writePrepared(opts.file, {...prepared, analysis}), InputError);
  assert.deepEqual(await readdir(opts.dir), ["project"]);
});

test("Кеш предыдущей версии можно удалить после проверки владельца и суммы", async t => {
  const opts = await project(t);
  const hash = (text: string) => createHash("sha256").update(text).digest("hex");
  const header = "@spec-validation/contracts/prepared " + hash(opts.root) + " 0003 " + hash("") + "\n";
  const section = "[]\n";
  const index = Array.from({length:4}, (_, i) => String(header.length + (i + 1) * section.length).padStart(16, "0")).join("");
  const payload = header + section.repeat(4) + index + "\n";
  await writeFile(opts.file, payload + hash(payload) + "\n");
  await assert.rejects(readPrepared(opts.file, opts), stale);
  await clearPrepared(opts.file, opts);
  await assert.rejects(lstat(opts.file), {code:"ENOENT"});
});

test("Точки входа и все .tsp учитываются по содержимому, сценарии остаются независимыми", async t => {
  const source = "// private TypeSpec comment\nop read():int32;";
  const opts = await project(t, source);
  const {root, file} = opts, extra = join(root, "unused.tsp"), feature = join(root, "edit.feature");
  await writeFile(extra, "model A {}");
  await writeFile(feature, "Feature: private feature text");
  await writePrepared(file, await compile(opts));
  const body = await readFile(file);
  for (const text of ["private TypeSpec comment", "private feature text", "op read():int32;"]) {
    assert.equal(body.includes(text), false);
  }
  await writeFile(feature, "Feature: updated");
  await readPrepared(file, opts);
  await assert.rejects(readPrepared(file, {...opts, entries:[...entries, "unused.tsp"]}), stale);
  const {atime, mtime} = await lstat(extra);
  await writeFile(extra, "model B {}");
  await utimes(extra, atime, mtime);
  await assert.rejects(readPrepared(file, opts), stale);
  await writeFile(extra, "model A {}");
  await readPrepared(file, opts);
  const added = join(root, "added.tsp");
  await writeFile(added, "model C {}");
  await assert.rejects(readPrepared(file, opts), stale);
  await unlink(added);
  await unlink(extra);
  await assert.rejects(readPrepared(file, opts), stale);
  await clearPrepared(file, opts);
  assert.equal(await readFile(feature, "utf8"), "Feature: updated");
});

test("Изменение внешнего импорта, JS, манифеста и пакета вне обхода проекта делает кеш устаревшим", async t => {
  const opts = await project(t, 'import "../common.tsp"; import "./hook.mjs"; import "library"; op use(a:A):B;');
  const {dir, root, file} = opts, library = join(root, "node_modules", "library");
  await mkdir(library, {recursive:true});
  const imports = [
    [join(dir, "common.tsp"), "\uFEFFmodel A {}"],
    [join(root, "hook.mjs"), "export const $decorators = {};"],
    [join(library, "package.json"), JSON.stringify({name:"library", version:"1.0.0", tspMain:"main.tsp"})],
    [join(library, "main.tsp"), "model B {}"],
  ];
  for (const [path, source] of imports) await writeFile(path, source);
  await writePrepared(file, await compile(opts));
  await readPrepared(file, opts);
  for (const [path, source] of imports) {
    await writeFile(path, source + " ");
    await assert.rejects(readPrepared(file, opts), stale);
    await writeFile(path, source);
  }
  await writeFile(join(root, "package.json"), "{}");
  await assert.rejects(readPrepared(file, opts), stale);
  await clearPrepared(file, opts);
});

test("Отказ при изменении входов или занятии пути во время записи не оставляет временных файлов", async t => {
  const opts = await project(t);
  const {dir, root, file} = opts, prepared = await compile(opts);
  await writeFile(join(root, "main.tsp"), "op run():string;");
  await assert.rejects(writePrepared(file, prepared), stale);
  assert.deepEqual(await readdir(dir), ["project"]);
  await writeFile(join(root, "main.tsp"), "op run():void;");
  await assert.rejects(writePrepared(file, {...prepared, onTemporary() {
    writeFileSync(file, "сохранить", {flag:"wx"});
  }}), InputError);
  assert.equal(await readFile(file, "utf8"), "сохранить");
  assert.deepEqual((await readdir(dir)).sort(), ["contracts.cache", "project"]);
});

test("Повреждённый, подменённый или чужой файл не используется и не удаляется", async t => {
  const opts = await project(t);
  const {dir, file} = opts;
  await writePrepared(file, await compile(opts));
  const original = await readFile(file);
  await assert.rejects(readPrepared(file, {...opts,root:dir}), InputError);
  await assert.rejects(clearPrepared(file, {root:dir}), InputError);
  assert.deepEqual(await readFile(file), original);
  const changed = Buffer.from(original);
  changed[changed.length - 70] ^= 1;
  for (const content of [Buffer.from("чужой файл"), original.subarray(0, 50), changed, Buffer.concat([original, original])]) {
    await writeFile(file, content);
    await assert.rejects(readPrepared(file, opts), InputError);
    await assert.rejects(clearPrepared(file, opts), InputError);
    assert.deepEqual(await readFile(file), content);
  }
  // Даже с совпадающей суммой файл с неверной структурой недопустим.
  const payload = Buffer.from(original.subarray(0, -65));
  const index = payload.indexOf('["inputs",');
  assert.ok(index > 0);
  payload[index + 2] = "z".charCodeAt(0);
  const hash = createHash("sha256").update(payload).digest("hex");
  await writeFile(file, Buffer.concat([payload, Buffer.from(hash + "\n")]));
  await assert.rejects(readPrepared(file, opts), InputError);
});

test("Занятый путь, каталог и симлинки запрещены для записи и очистки", async t => {
  const opts = await project(t);
  const {root, dir, file} = opts, prepared = await compile(opts);
  await writePrepared(file, prepared);
  const saved = await readFile(file), alias = join(dir, "alias"), missing = join(dir, "missing");
  await symlink(file, alias);
  await symlink(join(dir, "absent"), missing);
  for (const path of [file, root, alias, missing, join(root, "new.tsp"), join(root, "new.feature")]) {
    await assert.rejects(assertAvailable(path), InputError);
    await assert.rejects(writePrepared(path, prepared), InputError);
    if (path !== file) {
      await assert.rejects(readPrepared(path, opts), InputError);
      await assert.rejects(clearPrepared(path, opts), InputError);
    }
  }
  const {dev, ino} = await lstat(file, {bigint:true});
  await discardTemporary({file, dev, ino}, file);
  assert.deepEqual(await readFile(file), saved);
  assert.ok((await lstat(alias)).isSymbolicLink());
  assert.ok((await lstat(missing)).isSymbolicLink());
});

test("Чтение пропускает незапрошенные графы и всё равно проверяет сумму их байтов", async t => {
  const fields = Array.from({length:2500}, (_, i) => "поле" + i + ":string;");
  const opts = await project(t, "model Строка {" + fields.join("") + "} op get(x:Строка):Строка;");
  const prepared = await compile(opts);
  await writePrepared(opts.file, prepared);
  const bytes = await readFile(opts.file);
  assert.ok(bytes.length > 512 * 1024);
  const mock = t.mock.method(MultiDirectedGraph.prototype, "addNode", () => assert.fail("граф не нужен"));
  const onlyModel = await readPrepared(opts.file, {...opts, graphs:[]});
  mock.mock.restore();
  assert.ok("analysis" in onlyModel);
  assert.deepEqual(onlyModel.ir.types, prepared.ir.types);
  assert.deepEqual(onlyModel.analysis, {metrics:prepared.analysis.metrics, diagnostics:[], usage:prepared.analysis.usage});
  assert.equal(onlyModel.ir.structural, undefined);
  assert.equal(JSON.stringify(onlyModel.analysis.metrics), JSON.stringify(prepared.analysis.metrics));
  const selected = await readPrepared(opts.file, {...opts, graphs:["data"]});
  assert.ok("analysis" in selected);
  assert.equal(selected.ir.structural, undefined);
  assert.equal(selected.analysis.behavior, undefined);
  assert.deepEqual(selected.analysis.data.export(), prepared.analysis.data.export());
  const loaded = await readPrepared(opts.file, opts);
  assert.deepEqual(loaded.ir.structural.export(), prepared.ir.structural.export());
  const offset = bytes.indexOf('["structural"]');
  assert.ok(offset > 0);
  bytes[offset + 2] ^= 1;
  await writeFile(opts.file, bytes);
  await assert.rejects(readPrepared(opts.file, {...opts, graphs:[]}), InputError);
});

test("Отмена перед публикацией или очисткой сохраняет исходное состояние пути", async t => {
  const opts = await project(t), prepared = await compile(opts);
  const beforeCommit = async () => { throw new InputError("отмена"); };
  await assert.rejects(writePrepared(opts.file, {...prepared, beforeCommit}), /отмена/);
  assert.deepEqual(await readdir(opts.dir), ["project"]);
  await writePrepared(opts.file, prepared);
  const saved = await readFile(opts.file);
  await assert.rejects(clearPrepared(opts.file, {...opts, beforeCommit}), /отмена/);
  assert.deepEqual(await readFile(opts.file), saved);
  await assert.rejects(clearPrepared(opts.file, {...opts, async beforeCommit() {
    await unlink(opts.file);
    await writeFile(opts.file, "новый файл");
  }}), InputError);
  assert.equal(await readFile(opts.file, "utf8"), "новый файл");
});
