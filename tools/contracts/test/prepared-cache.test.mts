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
import { InputError } from "../src/pipeline-options.mjs";
import { assertAvailable, clearPrepared, discardTemporary, fingerprint, readPrepared, writePrepared } from "../src/prepared-cache.mjs";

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
  assert.deepEqual(onlyModel.ir.types, prepared.ir.types);
  assert.deepEqual(onlyModel.analysis, {metrics:prepared.analysis.metrics, diagnostics:[]});
  assert.equal(onlyModel.ir.structural, undefined);
  assert.equal(JSON.stringify(onlyModel.analysis.metrics), JSON.stringify(prepared.analysis.metrics));
  const selected = await readPrepared(opts.file, {...opts, graphs:["data"]});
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
