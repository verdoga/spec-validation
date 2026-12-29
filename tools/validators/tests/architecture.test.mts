import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { entries, files, localFile, matches, readLines } from "../spec_validation/checks/files.mjs";
import { check as links } from "../spec_validation/checks/links.mjs";
import { check as structurizr, inspect, sources, type StructurizrOptions } from "../spec_validation/checks/structurizr.mjs";
import { TimedOut } from "../spec_validation/process.mjs";
import { runIsolated } from "../spec_validation/runner.mjs";
import { PROJECT, structurizrWar } from "../spec_validation/runtime.mjs";

function project(t: TestContext): string {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "architecture-")));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = join(temp, "тест проекта");
  mkdirSync(root);
  return root;
}

function cli(root: string, check: "links" | "structurizr", status: number, ...extra: string[]): string {
  const args = [join(PROJECT, "validate.mjs"), "--root", basename(root), "--format", "json", "--check", check];
  if (check === "structurizr") args.push("--suite", "suite.json");
  const result = childProcess.spawnSync(process.execPath, [...args, ...extra], {
    cwd: dirname(root), encoding: "utf8", timeout: 90_000,
  });
  assert.equal(result.status, status, result.stdout + result.stderr);
  const output: { ok: boolean; results: { id: string; message: string }[] } = JSON.parse(result.stdout);
  assert.equal(output.ok, status === 0);
  assert.equal(output.results[0].id, check);
  return output.results[0].message;
}

function model(cycle = false) {
  const components = [
    { id: "1", properties: { "structurizr.dsl.identifier": "a" }, group: "Front",
      relationships: [{ destinationId: "2", technology: "RPC" }] },
    { id: "2", properties: { "structurizr.dsl.identifier": "b" },
      relationships: cycle ? [{ destinationId: "1" }] : [] },
  ];
  return { containers: [{ id: "3", components }] };
}

test("правила графа различают каждое контролируемое нарушение", () => {
  assert.equal(inspect(model(), {
    containerCount: 1, components: ["a", "b"], acyclic: true,
    nodes: { a: { only: ["b"], group: "Front", technology: "RPC" }, b: { only: [] } },
  }), 1);
  const cases: [StructurizrOptions, RegExp][] = [
    [{ components: ["a"] }, /Расхождение компонентов — b/],
    [{ containerCount: 2 }, /Контейнеров 1, ожидается 2/],
    [{ nodes: { c: { only: [] } } }, /В модели нет узлов — c/],
    [{ nodes: { a: { forbid: ["b"] } } }, /a — запрещённые связи \['b'\]/],
    [{ nodes: { a: { only: [] } } }, /a — ожидается \[\], получено \['b'\]/],
    [{ nodes: { a: { group: "Back" } } }, /a вне группы Back/],
    [{ nodes: { a: { technology: "SQL" } } }, /a -> b — требуется SQL/],
  ];
  for (const [rules, error] of cases) assert.throws(() => inspect(model(), rules), error);
});

test("циклы запрещены только явным правилом, повторные цели считаются один раз", () => {
  assert.equal(inspect(model(true), {}), 2);
  assert.throws(() => inspect(model(true), { acyclic: true }), /Цикл — a -> b -> a/);
  const loop = { people: [{ id: "x", relationships: [{ destinationId: "x" }, { destinationId: "x" }] }] };
  assert.equal(inspect(loop, { acyclic: false }), 1);
  assert.throws(() => inspect(loop, { acyclic: true }), /Цикл — x -> x/);
  assert.equal(inspect({}, { containerCount: 0, components: [], acyclic: true }), 0);
  const duplicate = { components: [{ id: "1" }, { id: "2", properties: { "structurizr.dsl.identifier": "1" } }] };
  assert.equal(inspect(duplicate, {}), 0);
  assert.throws(() => inspect(duplicate, { acyclic: false }), /уникальные идентификаторы DSL/);
});

test("модель и цикл глубиной 5000 обрабатываются без рекурсии", () => {
  type Element = { id?: string; containers?: Element[]; relationships?: { destinationId: string }[] };
  const tree: Element = {};
  let leaf = tree;
  for (let i = 0; i < 5000; i++) {
    const id = String(i);
    leaf.containers = [{ id }];
    if (i) leaf.relationships = [{ destinationId: id }];
    leaf = leaf.containers[0];
  }
  const rules = { acyclic: true, containerCount: 5000 };
  assert.equal(inspect(tree, rules), 4999);
  leaf.relationships = [{ destinationId: "0" }];
  assert.throws(() => inspect(tree, rules), /Цикл/);
});

test("вложенные DSL, связи, локальные каталоги и повторные подключения", t => {
  const root = project(t);
  const entry = join(root, "entry.dsl"), graph = join(root, "graph.dsl");
  writeFileSync(entry, '\ufeff!include "graph.dsl"\nname "a -> b" // ->\n# a -> b\n');
  writeFileSync(graph, 'a -> b "Call"\n');
  assert.deepEqual(sources(root, entry, "graph.dsl"), new Set([entry, graph]));
  assert.throws(() => sources(root, entry, "entry.dsl"), /graph\.dsl:1 — связи разрешены только в entry\.dsl/);
  writeFileSync(graph, "!include ../external.dsl");
  assert.throws(() => sources(root, entry), /Внешнее подключение/);
  writeFileSync(graph, "!include entry.dsl");
  assert.throws(() => sources(root, entry), /Повторное подключение/);
  const parts = join(root, "части модели");
  mkdirSync(parts);
  for (const name of ["b.dsl", "a.dsl", "extra.md"]) writeFileSync(join(parts, name), "");
  writeFileSync(graph, '!include "части модели"');
  assert.deepEqual([...sources(root, entry)], [entry, graph, join(parts, "a.dsl"), join(parts, "b.dsl")]);
});

test("цепочка из 1500 подключений сохраняет порядок ошибок", t => {
  const root = project(t), main = join(root, "0.dsl"), last = join(root, "1499.dsl");
  for (let i = 0; i < 1499; i++) writeFileSync(join(root, `${i}.dsl`), `!include ${i + 1}.dsl\n`);
  writeFileSync(last, "");
  assert.equal(sources(root, main).size, 1500);
  writeFileSync(last, "!include 0.dsl\na -> b\n");
  assert.throws(() => sources(root, main, "0.dsl"), /Повторное подключение/);
});

test("маски, служебные каталоги, выбор main.tsp и глубокие пути", t => {
  const root = project(t);
  const paths = ["src/lib/a1.tsp", "src/lib/b.tsp", "src/main.tsp"].map(name => join(root, name));
  for (const path of [...paths, ...[".git", ".hg", ".svn", ".venv", "__pycache__", "node_modules", ".tools"]
    .map(name => join(root, "src", name, "ignored.tsp"))]) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "");
  }
  assert.deepEqual(files(root, ".tsp"), paths);
  assert.deepEqual(entries(root, ".tsp"), [paths[2]]);
  assert.deepEqual(entries(root, ".tsp", ["src/main.tsp", "src/**/a[1].t?p"]), [paths[0], paths[2]]);
  assert.deepEqual(entries(root, ".tsp", ["**/*.tsp", "src/**/main.tsp"]), paths);
  assert.throws(() => entries(root, ".tsp", ["src/*.tsp", "**/ignored.tsp"]), /Не найдено точек/);
  assert.throws(() => entries(root, ".tsp", ["src/../main.tsp"]), /относительный путь/);
  assert.throws(() => entries(root, ".tsp", ["src/**name.tsp"]), /целый сегмент/);
  assert.throws(() => entries(root, ".tsp", ["src/main.tsp/"]), /Не найдено точек/);
  const parts = Array<string>(10_000).fill("dir").concat("a.tsp");
  assert.equal(matches(parts, ["**", "dir", "**", "*.tsp"]), true);
  assert.equal(matches(parts, ["**", "*.dsl"]), false);
  assert.equal(matches([".скрытый", "😀1.tsp"], ["*", "?[0-9].tsp"]), true);
  assert.equal(matches(["a.tsp"], ["[!a-z].tsp"]), false);
});

test("автоматический выбор workspace учитывает BOM и границы слова", t => {
  const root = project(t), path = join(root, "модель.dsl");
  writeFileSync(path, "workspaceМодель {}");
  assert.throws(() => entries(root, ".dsl"), /Не найдено объявление workspace/);
  writeFileSync(path, "\ufeff  workspace {}\n");
  assert.deepEqual(entries(root, ".dsl"), [path]);
  assert.equal(localFile(root, "модель.dsl"), path);
  assert.throws(() => localFile(root, "unknown.dsl"), /Файл не найден/);
});

test("обход пропускает симлинки, явно заданные пути не выходят за корень", { skip: process.platform === "win32" }, async t => {
  const root = project(t), page = join(root, "doc.md");
  mkdirSync(join(dirname(root), "outside"));
  writeFileSync(join(dirname(root), "hidden.md"), "");
  symlinkSync(join(dirname(root), "outside"), join(root, "dir"));
  symlinkSync(join(dirname(root), "hidden.md"), join(root, "redirect.md"));
  symlinkSync(root, join(root, "loop"));
  writeFileSync(page, "[](dir/../hidden.md)\n");
  assert.deepEqual(files(root, ".md"), [page]);
  assert.throws(() => localFile(root, "redirect.md"), /за пределами проекта/);
  await assert.rejects(links(root), /DOC-004 .*doc.md:1 — dir\/\.\.\/hidden.md/);
});

test("чтение UTF-8 при разрыве символа и CRLF между блоками", t => {
  const path = join(project(t), "test.md");
  const first = "a".repeat(65535), second = "б".repeat(32766) + "c";
  writeFileSync(path, first + "\r\n" + second + "😀\nтри\rчетыре");
  assert.deepEqual([...readLines(path)], [first, second + "😀", "три", "четыре"]);
});

test("повторные заголовки не конфликтуют с явным суффиксом", async t => {
  const root = project(t), page = join(root, "doc.md");
  writeFileSync(page, "# Repeat-1\n" + "# Repeat\n".repeat(5000) + "[](#repeat-5000)\n");
  assert.equal(await links(root), "1 ссылок");
  appendFileSync(page, "[](#repeat-5001)\n");
  await assert.rejects(links(root), /DOC-005 .*doc.md:5003 — #repeat-5001/);
});

test("URL-кодирование, Unicode, изображения и блоки кода", async t => {
  const root = project(t), page = join(root, "doc.md");
  writeFileSync(join(root, "моя страница.md"), "# Пример № 42!\n");
  writeFileSync(page, [
    "![вид](моя%20страница.md?lang=ru#%D0%BFример--42)", "[](https://example.invalid)", "[](//example.invalid)",
    "   ~~~~ html", "~~~", "[](lost)", "~~~~~", "    [](lost)", "\t[](missing)", "# Раз-два", "[](#раз-два)",
  ].join("\r\n"));
  assert.equal(await links(root), "2 ссылок");
  appendFileSync(page, "\r\n[](%2e%2e/outside.md)");
  await assert.rejects(links(root), /DOC-004 .*doc.md:12/);
  writeFileSync(page, "[](absent.md)");
  await assert.rejects(links(root), /DOC-005 .*doc.md:1/);
});

test("CLI проверяет ссылки без требований к оформлению", t => {
  const root = project(t), page = join(root, "doc.md");
  writeFileSync(page, "[A](#пример) `[](lost)`\n### Пример\n~~~\n[](missing)\n~~~\n");
  writeFileSync(join(root, "page.md"), "[B](doc.md#пример)\n");
  assert.equal(cli(root, "links", 0), "2 ссылок");
  writeFileSync(page, "[](../elsewhere)\n");
  assert.match(cli(root, "links", 1), /DOC-004/);
  writeFileSync(page, "[неверный якорь](page.md#none)\n");
  assert.match(cli(root, "links", 1), /DOC-005/);
});

test("сегмент пути через обычный файл означает отсутствие цели", async t => {
  const root = project(t);
  writeFileSync(join(root, "x.txt"), "");
  writeFileSync(join(root, "doc.md"), "[](x.txt/child)");
  assert.throws(() => localFile(root, "x.txt/child"), /Файл не найден/);
  await assert.rejects(links(root), /DOC-005 .*doc\.md:1 — x\.txt\/child/);
});

test("пустой сетевой адрес, IPv6 с зоной и IPvFuture в ссылках", async t => {
  const root = project(t), page = join(root, "doc.md");
  writeFileSync(page, "# Здесь\n[](//) [](//?x) [](//#здесь) [](//[::1])\n" +
    "[](//[fe80::1%25eth0]) [](//[v1.host]) [](https://[::1]:bad) [](https://user@[fe80::1%en_1]) [](//[]@v1.a)");
  assert.equal(await links(root), "3 ссылок");
  for (const [url, message] of [
    ["https://[a", "Invalid IPv6 URL"],
    ["//[::1]@host", "'host' does not appear to be an IPv4 or IPv6 address"],
    ["//[xyz]", "'xyz' does not appear to be an IPv4 or IPv6 address"],
    ["//[1.2.3.4]", "An IPv4 address cannot be in brackets"],
    ["//[v1.]", "IPvFuture address is invalid"],
    ["//[fe80::1%]", "'fe80::1%' does not appear to be an IPv4 or IPv6 address"],
  ]) {
    writeFileSync(page, `[](${url})`);
    await assert.rejects(links(root), { message });
  }
});

test("нормализация NFKC не должна добавлять разделители во внешний адрес", async t => {
  const root = project(t), page = join(root, "doc.md");
  writeFileSync(page, "[](https://µ:λ@пример.рф:80/имя：путь) [](//ｔｅｓｔ.example/)");
  assert.equal(await links(root), "0 ссылок");
  for (const authority of ["test：name", "test／name", "[::1%test：name]", "user＠host", "a℀b"]) {
    writeFileSync(page, `[](//${authority}/)`);
    await assert.rejects(links(root), {
      message: `netloc '${authority}' contains invalid characters under NFKC normalization`,
    });
  }
});

test("ограничение времени останавливает проверку ссылок и сохраняет ошибки документа", async t => {
  const root = project(t), page = join(root, "doc.md");
  writeFileSync(page, "# Пример\n[здесь](#пример)");
  await assert.rejects(runIsolated(root, ["links", true], 0.000001), new TimedOut("links", 0.000001));
  writeFileSync(page, "[](lost)");
  for (const seconds of [0, 5]) {
    assert.match(cli(root, "links", 1, "--timeout", "links=" + seconds), /DOC-005 .*doc\.md:1 — lost/);
  }
});

test("Structurizr делит общий лимит между командами и моделями и удаляет временные файлы", async t => {
  const root = project(t);
  for (const name of ["a.dsl", "b.dsl"]) writeFileSync(join(root, name), "workspace {}\n");
  const previous = process.env.STRUCTURIZR_WAR;
  t.after(() => {
    if (previous === undefined) delete process.env.STRUCTURIZR_WAR;
    else process.env.STRUCTURIZR_WAR = previous;
  });
  process.env.STRUCTURIZR_WAR = join(root, "stub.war");
  writeFileSync(process.env.STRUCTURIZR_WAR, "");
  let now = 5000, interrupt = false;
  const limits: number[] = [], dirs: string[] = [];
  t.mock.method(performance, "now", () => now);
  t.mock.method(childProcess, "execFile", (name: string, args: string[], options: { timeout: number },
    done: (error: Error | null, stdout: string, stderr: string) => void) => {
    assert.equal(name, "java");
    limits.push(options.timeout);
    now += 1000;
    if (args.includes("export")) {
      const dir = args[args.indexOf("-o") + 1];
      dirs.push(dir);
      writeFileSync(join(dir, "out.json"), '{"model":{}}');
      if (interrupt) return done(Object.assign(new Error(), { killed: true }), "", "");
    }
    done(null, "", "");
  });
  const cases: [number | undefined, number[]][] = [
    [undefined, [120, 120, 120, 120]], [0, [0, 0, 0, 0]], [10, [10, 9, 8, 7]], [3, [3, 2, 1]],
  ];
  for (const [seconds, expected] of cases) {
    limits.length = 0;
    const run = structurizr(root, { allSources: true }, seconds);
    if (seconds === 3) await assert.rejects(run, new TimedOut("structurizr", 3));
    else assert.equal(await run, "моделей 2, связей 0, DSL-файлов 2");
    assert.deepEqual(limits, expected.map(n => 1000 * n));
    assert.ok(dirs.every(dir => !existsSync(dir)));
  }
  writeFileSync(join(root, "orphan.dsl"), "");
  await assert.rejects(structurizr(root, { allSources: true }), /Не подключён .*orphan\.dsl/);
  interrupt = true;
  await assert.rejects(structurizr(root), new TimedOut("structurizr", 120));
  assert.ok(dirs.every(dir => !existsSync(dir)));
});

test("CLI проверяет граф реального экспорта Structurizr", t => {
  try {
    structurizrWar();
  } catch (error) {
    if (error instanceof Error && error.message.includes("Задайте STRUCTURIZR_WAR")) return t.skip(error.message);
    throw error;
  }
  const root = project(t), path = join(root, "store.dsl");
  cpSync(join(PROJECT, "examples", "inventory"), root, { recursive: true });
  assert.equal(cli(root, "structurizr", 0), "моделей 1, связей 1");
  const valid = readFileSync(path, "utf8");
  assert.match(valid, /"HTTPS"/);
  writeFileSync(path, valid.replace('"HTTPS"', '"HTTP"'));
  assert.match(cli(root, "structurizr", 1), /требуется HTTPS/);
});
