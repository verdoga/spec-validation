import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { entries } from "../spec_validation/checks/files.mjs";
import { check as links } from "../spec_validation/checks/links.mjs";
import { check as structurizr, inspect, sources } from "../spec_validation/checks/structurizr.mjs";
import { structurizrWar } from "../spec_validation/runtime.mjs";

function project(t: TestContext): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "source-checks-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("комментарии DSL скрывают workspace, подключения и связи, но сохраняют номера строк", t => {
  const root = project(t), main = join(root, "main.dsl"), part = join(root, "part.dsl");
  writeFileSync(part, "  /* пример\nWORKSPACE {\n}\n  */\n");
  writeFileSync(main, [
    "\ufeff  WoRkSpAcE {", "/* пример", "!include absent.dsl", 'a -> b "ignored"', "конец */",
    "/* a -> b */", "# ->", "// ->", 'name "/* -> */ https://example.invalid/path/*"', '!include "part.dsl"',
  ].join("\r\n"));
  assert.deepEqual(entries(root, ".dsl"), [main]);
  assert.deepEqual(sources(root, main, "part.dsl"), new Set([main, part]));
  appendFileSync(main, '\na -> b "https://example.invalid/*"\n');
  assert.throws(() => sources(root, main, "part.dsl"), /main\.dsl:11 — связи разрешены только в part\.dsl/);
});

test("WAR игнорирует закомментированный !include, allSources обнаруживает пропущенный файл", async t => {
  try {
    structurizrWar();
  } catch (error) {
    if (error instanceof Error && error.message.includes("Задайте STRUCTURIZR_WAR")) return t.skip(error.message);
    throw error;
  }
  const root = project(t);
  writeFileSync(join(root, "main.dsl"), "WORKSPACE {\n  model {\n    /*\n    !include part.dsl\n    */\n  }\n}\n");
  writeFileSync(join(root, "part.dsl"), "broken ???");
  await assert.rejects(structurizr(root, { allSources: true }), /Не подключён .*part\.dsl/);
});

test("правила графа охватывают вложенные узлы развёртывания и пользовательские элементы", () => {
  for (const deployment of [true, false]) {
    const back: { destinationId: string }[] = [];
    const pair = [
      { id: "1", properties: { "structurizr.dsl.identifier": "web" }, relationships: [{ destinationId: "2" }] },
      { id: "2", properties: { "structurizr.dsl.identifier": "db" }, relationships: back },
    ];
    const model = deployment
      ? { deploymentNodes: [{ id: "rack", children: [{ id: "server", children: pair }] }] }
      : { customElements: pair };
    assert.equal(inspect(model, { nodes: { web: { only: ["db"] }, db: { only: [] } }, acyclic: true }), 1);
    assert.throws(() => inspect(model, { nodes: { web: { forbid: ["db"] } } }), /web — запрещённые связи \['db'\]/);
    back.push({ destinationId: "1" });
    assert.equal(inspect(model, {}), 2);
    assert.throws(() => inspect(model, { acyclic: true }), /Цикл — web -> db -> web/);
  }
});

test("якоря учитывают BOM, отступ, завершающие решётки и пробелы заголовка", async t => {
  const root = project(t), page = join(root, "doc.md");
  writeFileSync(page, [
    "\ufeff## Intro", "   ## Intro ##   ", "  ## Intro   ", "##\tIntro\t###", "    ## Intro",
    "[](#intro) [](#intro-1) [](#intro-2) [](#intro-3)",
  ].join("\n"));
  assert.equal(await links(root), "4 ссылок");
  appendFileSync(page, "\n[](#intro-4)");
  await assert.rejects(links(root), /DOC-005 .*doc\.md:7 — #intro-4/);
});

test("отступ кода отсчитывается от содержимого текущего пункта списка", async t => {
  const root = project(t), page = join(root, "doc.md");
  writeFileSync(page, "1. First\n    - [bad](absent.md)");
  await assert.rejects(links(root), /DOC-005 .*doc\.md:2 — absent\.md/);
  writeFileSync(page, [
    "    - [](ignored)", "1. First", "    - [ok](doc.md)", "      продолжение [](doc.md)", "",
    "          [](ignored)", "    - ~~~", "      [](ignored)", "      ~~~", "2. Second", "",
    "       - [](ignored)", "Вне списка", "", "    - [](ignored)", "\t- [](ignored)",
  ].join("\n"));
  assert.equal(await links(root), "2 ссылок");
});

test("ссылки с пробелами, каталоги и однострочный код с разным числом обратных кавычек", async t => {
  const root = project(t), page = join(root, "doc.md");
  writeFileSync(join(root, "Other Page.md"), "## Intro ##");
  mkdirSync(join(root, "folder"));
  writeFileSync(page, [
    "``[bad](absent.md)``", "`` ` [](ignored) `` [](folder/)", '[a](<Other Page.md#intro> "Title")',
    "`[](ignored)` [b](<Other Page.md>)", "` непарная кавычка [](doc.md)",
  ].join("\n"));
  assert.equal(await links(root), "4 ссылок");
  appendFileSync(page, "\n[]( <Other Name.md> )");
  await assert.rejects(links(root), /DOC-005 .*doc\.md:6 — Other Name\.md/);
  writeFileSync(page, "[](<../Other Page.md>)");
  await assert.rejects(links(root), /DOC-004 .*doc\.md:1 — \.\.\/Other Page\.md/);
});

test("в цитате проверяются ссылки вне блока кода, в том числе внутри списка", async t => {
  const root = project(t), page = join(root, "doc.md");
  writeFileSync(page, [
    "> ~~~", "> [bad](absent.md)", "> ~~~", "> [ok](doc.md)",
    "- > ```text", "  > [bad](absent.md)", "  > ```", "  > [ok](doc.md)",
    "~~~", "> ~~~", "[](ignored)", "~~~", "> ~~~", "[ok](doc.md)",
  ].join("\n"));
  assert.equal(await links(root), "3 ссылок");
  appendFileSync(page, "\n> [bad](absent.md)");
  await assert.rejects(links(root), /DOC-005 .*doc\.md:15 — absent\.md/);
});

test("экранирование скобок, вложенные изображения и перенос подписи ссылки", async t => {
  const root = project(t), page = join(root, "doc.md");
  writeFileSync(page, [
    "\\[text](ignored)", "text](ignored)", "[text\\](ignored)",
    "", "[![image](doc.md)](doc.md)", "[перенос", "строки](doc.md)", "\\\\[ok](doc.md)",
  ].join("\n"));
  assert.equal(await links(root), "4 ссылок");
  appendFileSync(page, "\n\\\\[bad](absent.md)");
  await assert.rejects(links(root), /DOC-005 .*doc\.md:9 — absent\.md/);
});

test("HTML-комментарии скрывают только своё содержимое, маркеры в коде и после экранирования остаются текстом", async t => {
  const root = project(t), page = join(root, "doc.md");
  writeFileSync(page, [
    "<!-- [copy](absent.md) -->", "[](doc.md) <!-- [](ignored) --> [](doc.md)", "<!--", "## Hidden",
    "[](ignored)", "--> [](doc.md)", "`<!--` [](doc.md) `-->`", "\\<!-- [](doc.md) -->", "~~~", "<!--", "~~~",
  ].join("\n"));
  assert.equal(await links(root), "5 ссылок");
  appendFileSync(page, "\n<!-- [](ignored) --> [](#hidden)");
  await assert.rejects(links(root), /DOC-005 .*doc\.md:12 — #hidden/);
});

test("якорь строится по подписи ссылки в заголовке, сама ссылка проверяется", async t => {
  const root = project(t), page = join(root, "doc.md");
  writeFileSync(join(root, "Page.md"), "");
  writeFileSync(page, "## [Intro](Page.md)\n[link](#intro)\n## [Intro](Page.md) ##\n[](#intro-1)");
  assert.equal(await links(root), "4 ссылок");
  appendFileSync(page, "\n[](#intropagemd)");
  await assert.rejects(links(root), /DOC-005 .*doc\.md:5 — #intropagemd/);
  writeFileSync(page, "## [Intro](absent.md)\n[link](#intro)");
  await assert.rejects(links(root), /DOC-005 .*doc\.md:1 — absent\.md/);
});
