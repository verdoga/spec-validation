import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { maxLimits } from "@spec-validation/contracts/src/compute-limits.mjs";
import {
  CHECKS, CliSyntaxError, formatOf, help, list, listSkips, parse, plan, type Config,
} from "../spec_validation/plan.mjs";
import {
  CONTRACT_PHASES, MAX_SECONDS, NAMES, isContractPhase, parseTimeouts, validateTimeouts,
} from "../spec_validation/timeout-options.mjs";
import schema from "../spec_validation/schemas/suite.schema.json" with { type: "json" };

function select(argv: string[], config: Config = {}) {
  return plan(parse(argv), join(import.meta.dirname, "../examples/inventory"), config).checks;
}

const suite = ["--suite", "suite.json"];
const strong = { stage: "strong", strong: true, requireFormalization: true };

test("Справка, списки и словарь доступны без корня", () => {
  assert.ok(parse(["-h"]).help);
  assert.ok(parse(["--help"]).help);
  assert.match(help(), /--timeout NAME=SECONDS/);
  assert.match(help(), /--exploration-budget N/);
  assert.match(help(), /--operation NAME/);
  assert.match(help(), /--limit NAME=INTEGER/);
  assert.deepEqual(JSON.parse(list("json")), CHECKS);
  assert.equal(list("text").split("\n").length, 4);
  assert.ok(parse(["--list"]).list);
  assert.ok(parse(["--list-stages", "--format=json"]).listStages);
  assert.ok(parse(["--list-skips", "--format=json"]).listSkips);
  assert.match(listSkips("text"), /require-formalization/);
  assert.match(help(), /--skip NAME/);
  assert.ok(parse(["--vocabulary"]).vocabulary);
  assert.equal(formatOf(["--format=json", "--format", "text"]), "text");
  assert.equal(formatOf(["--format", "json"]), "json");
  assert.equal(formatOf([]), "text");
  for (const args of [["--list", "--root", "."], ["--list-stages", "--vocabulary"], ["--list", "--timeout=x=2"],
    ["--list-skips", "--skip=links"]]) {
    assert.throws(() => parse(args), /только --format/);
  }
  for (const args of [["--for", "json"], ["--format=csv"], ["--check", "link"], ["--stage"], ["x"]]) {
    assert.throws(() => parse(args), CliSyntaxError);
  }
});

test("Таймеры принимают только целые секунды без знака и повторов", () => {
  assert.deepEqual(parseTimeouts([]), {});
  assert.deepEqual(parseTimeouts(["compile=000", "check=2147483"]), { compile: 0, check: MAX_SECONDS });
  assert.deepEqual(parse(["--timeout=links=0", "--timeout", "schema=15"]).timeouts, { links: 0, schema: 15 });
  for (const value of ["", "0", "=1", "compile", "unsafe=0", "compile=", "links=-1", "links=+1", "links=1.5",
    "links=1e3", "links=２", "links=1 ", "links=2=3", "links=2147484", "__proto__=1", "links=" + "1".repeat(5000)]) {
    assert.throws(() => parseTimeouts([value]), /timeout/);
  }
  assert.throws(() => parseTimeouts(["links=1", "links=0"]), /Повтор --timeout/);
  for (const value of [null, [], {}, 3, { typo: 0 }, { schema: true }, { schema: null },
    { links: 0.5 }, { compile: -1 }, { contracts: "60" }, { schema: MAX_SECONDS + 1 }]) {
    assert.throws(() => validateTimeouts(value), /timeouts/);
  }
});

test("Имена и границы таймеров совпадают со схемой и фазами ядра", async () => {
  assert.deepEqual(NAMES, schema.properties.timeouts.propertyNames.enum);
  assert.equal(MAX_SECONDS, schema.properties.timeouts.additionalProperties.maximum);
  assert.ok(!isContractPhase("contracts") && isContractPhase("check"));
  const moduleName = "@spec-validation/contracts/src/timeouts.mjs";
  const core: unknown = await import(moduleName);
  assert.ok(core && typeof core === "object" && "phaseLimits" in core && typeof core.phaseLimits === "function");
  assert.ok("timeoutPhases" in core && Array.isArray(core.timeoutPhases));
  const timeouts = Object.fromEntries(CONTRACT_PHASES.map(name => [name, 1]));
  const limits = core.phaseLimits({ timeouts, stage: "all" });
  assert.deepEqual(Object.keys(limits), core.timeoutPhases);
});

test("Кеш и одиночные параметры проверяются до выбора файлов", () => {
  const roots = ["--root", "a", "--root", "b"];
  assert.equal(parse(roots).root, "b");
  assert.throws(() => parse([...roots, "--prepared=x"]), /--root/);
  assert.throws(() => parse(["--prepare=x", "--prepared=y"]), /только один из/);
  for (const key of ["stage", "prepare", "prepared", "clear-cache", "operation", "state", "outcome", "rule",
    "depth", "exploration-budget", "mutation-budget"]) {
    assert.throws(() => parse([`--${key}=1`, `--${key}=2`]), /только один раз/);
  }
  for (const key of ["--list", "--check=links", "--suite=x", "--graphs", "--entry=x", "--stage=check"]) {
    assert.throws(() => parse(["--clear-cache=x", key]), /--clear-cache/);
  }
  assert.deepEqual(select(["--clear-cache=x", "--timeout=cache=0"]), [["contracts", { clearCache: "x" }]]);
  assert.throws(() => parse(["--prepare=x", "--stage=all"]), /--prepare/);
  assert.throws(() => parse(["--prepare=x", "--stage=compile", "--require-formalization"]), /--require-formalization/);
  assert.throws(() => parse(["--strong", "--stage=check"]), /--strong/);
  assert.throws(() => parse(["--stage=all", "--check=links"]), /--check contracts/);
  assert.throws(() => parse([...suite, "--entry=x.tsp"]), /--entry/);
  assert.throws(() => select(["--stage=strong", "--spec-only"]), /--spec-only/);
  assert.throws(() => select([...suite, "--strong", "--feature=x"], { contracts: {} }), /--feature/);
});

test("Точечная проверка изолирует контракты и сохраняет точки входа и лимиты набора", () => {
  const config: Config = {
    links: true, typespec: { entries: ["serv*.tsp"] },
    contracts: {
      stage: "all", requireFormalization: true, graphs: true, targets: ["Before"],
      features: ["*.feature"], limits: { "condition-depth": 50, "outcome-work": 90 },
    },
  };
  const before = structuredClone(config);
  assert.deepEqual(select([...suite, "--prepared=cache", "--operation=Service.send", "--state=Service.Phase.Start",
    "--outcome=void", "--limit=condition-depth=80", "--limit", "condition-work=200000"], config), [["contracts", {
    stage: "check", prepared: "cache", entries: ["serv*.tsp"],
    operation: "Service.send", state: "Service.Phase.Start", outcome: "void",
    limits: { "condition-depth": 80, "outcome-work": 90, "condition-work": 200000 },
    overrides: ["stage", "requireFormalization", "graphs", "targets", "features", "limits.condition-depth"],
  }]]);
  assert.deepEqual(select(["--operation=Service.send", "--rule=rule-id"]), [["contracts", {
    stage: "check", operation: "Service.send", rule: "rule-id",
  }]]);
  assert.deepEqual(select(["--rule=rule-id"]), [["contracts", { stage: "check", rule: "rule-id" }]]);
  assert.deepEqual(config, before);
  for (const conflict of ["--strong", "--stage=all", "--require-formalization", "--graphs", "--prepare=x",
    "--check=links", "--skip=strong"]) {
    assert.throws(() => parse(["--operation=Service.send", conflict]), /--stage|--check|--skip|check/);
  }
});

test("Границы вычислительных лимитов CLI и схемы совпадают с ядром", () => {
  const limits = schema.properties.contracts.properties.limits;
  assert.deepEqual(Object.fromEntries(Object.entries(limits.properties).map(([name, entry]) => [name, entry.maximum])), maxLimits);
  assert.ok(Object.values(limits.properties).every(entry => entry.minimum === 1 && entry.type === "integer"));
  for (const [name, value] of Object.entries(maxLimits)) {
    assert.deepEqual(parse([`--limit=${name}=${value}`]).limits, { [name]: value });
    assert.throws(() => parse([`--limit=${name}=${value + 1}`]));
  }
  for (const raw of ["unknown=1", "condition-depth", "condition-depth=0", "condition-depth=-1", "condition-depth=1.5",
    "condition-work=1e3", "outcome-work=+1", "outcome-work=1 ", "outcome-work=1\n", "__proto__=1"]) {
    assert.throws(() => parse(["--limit", raw]), /лимит|--limit/i);
  }
  assert.throws(() => parse(["--limit=condition-depth=1", "--limit=condition-depth=2"]), /повтор/i);
  assert.throws(() => select(["--check=links", "--limit=condition-depth=4"]), /contracts/);
});

test("Подготовка на compile снимает унаследованные параметры статической проверки", () => {
  const config: Config = { contracts: {
    stage: "strong", strong: true, requireFormalization: true, entries: ["main.tsp"],
    graphs: true, limits: { "condition-depth": 80 },
  } };
  assert.deepEqual(select([...suite, "--stage=compile", "--prepare=x"], config), [["contracts", {
    stage: "compile", entries: ["main.tsp"], prepare: "x",
    overrides: ["stage", "strong", "requireFormalization", "graphs", "limits.condition-depth"],
  }]]);
  assert.deepEqual(select([...suite, "--stage=compile", "--prepare=x", "--graphs", "--limit=condition-nodes=4096"], config),
    [["contracts", {
      stage: "compile", entries: ["main.tsp"], prepare: "x", graphs: true, limits: { "condition-nodes": 4096 },
      overrides: ["stage", "strong", "requireFormalization", "limits.condition-depth"],
    }]]);
  assert.deepEqual(select([...suite, "--prepare=x"], config), [["contracts", {
    stage: "check", entries: ["main.tsp"], prepare: "x", requireFormalization: true, graphs: true,
    limits: { "condition-depth": 80 }, overrides: ["stage", "strong"],
  }]]);
});

test("Порядок явных проверок, маски и смешанные точки входа", () => {
  assert.deepEqual(select(["--check=links", "--check=contracts", "--check=structurizr", "--entry=x.tsp", "--entry=y.dsl"]),
    [["links", true], ["contracts", { ...strong, entries: ["x.tsp"] }], ["structurizr", { entries: ["y.dsl"] }]]);
  assert.deepEqual(select(["--check=contracts", "--entry=main.*"]), [["contracts", { ...strong, entries: ["main.*"] }]]);
  assert.deepEqual(select(["--entry=a.dsl", "--entry=b.tsp"]), [
    ["typespec", { entries: ["b.tsp"] }], ["contracts", { ...strong, entries: ["b.tsp"] }],
    ["structurizr", { entries: ["a.dsl"] }],
  ]);
  assert.throws(() => select(["--entry=main.*", "--check=typespec", "--check=contracts"]), /расширение/);
  assert.throws(() => select(["--stage=impact", "--entry=x.dsl"]), /\.dsl/);
  assert.throws(() => select(["--prepared=x", "--entry=x.dsl"]), /\.dsl/);
  assert.throws(() => select(["--check=typespec", "--entry=x.dsl"]), /structurizr/);
  assert.throws(() => select(["--check=links", "--entry=x.tsp"]), /typespec/);
  assert.throws(() => select([...suite, "--check=links"], { contracts: {} }), /отсутствуют проверки — links/);
});

test("Набор, полный strong и изолированные этапы используют разные правила выбора", () => {
  const config: Config = { version: 1, links: true, typespec: { entries: ["serv*.tsp"] } };
  assert.deepEqual(select(suite, config).map(([name]) => name), ["typespec", "contracts", "links"]);
  assert.deepEqual(select([...suite, "--strong", "--check=contracts"], config).map(([name]) => name), ["contracts"]);
  assert.deepEqual(select([...suite, "--stage=strong"], config), [
    ["contracts", { ...strong, entries: ["serv*.tsp"] }],
  ]);
  assert.deepEqual(select([...suite, "--prepare=x"], config), [
    ["contracts", { entries: ["serv*.tsp"], prepare: "x", stage: "check" }],
  ]);
  assert.deepEqual(select([...suite, "--stage=check"], { ...config, contracts: {} }),
    [["contracts", { stage: "check", entries: ["serv*.tsp"] }]]);
  const strict: Config = { ...config, contracts: { strong: true } };
  assert.deepEqual(select([...suite, "--check=links"], strict), [["links", true]]);
  assert.deepEqual(select([...suite, "--prepared=x"], strict), [
    ["contracts", { ...strong, entries: ["serv*.tsp"], prepared: "x" }],
  ]);
  assert.deepEqual(select([...suite, "--prepare=x"], strict), [
    ["contracts", { entries: ["serv*.tsp"], prepare: "x", stage: "check", overrides: ["strong"] }],
  ]);
  assert.throws(() => select([...suite, "--check=structurizr"], strict), /structurizr/);
});

test("Списки заменяются целиком, пороги по ключам, входной набор остаётся неизменным", () => {
  const config: Config = { contracts: {
    stage: "all", entries: ["a.tsp"], features: ["*.feature"], mutationKinds: ["removeCall"],
    mutationBudget: 0, thresholds: { branches: 100, boundaries: 90, sensitivity: 80 },
  } };
  const before = structuredClone(config);
  const args = [...suite, "--stage=mutations", "--entry=a.tsp", "--feature=x", "--feature=y",
    "--mutation-kind=reverseOrder", "--mutation-budget=10", "--threshold=sensitivity=0", "--threshold=mutations=100"];
  assert.deepEqual(select(args, config), [["contracts", {
    stage: "mutations", entries: ["a.tsp"], features: ["x", "y"], mutationKinds: ["reverseOrder"],
    mutationBudget: "10", thresholds: { branches: 100, sensitivity: "0", mutations: "100" },
    overrides: ["stage", "features", "mutationKinds", "mutationBudget", "thresholds.boundaries", "thresholds.sensitivity"],
  }]]);
  assert.deepEqual(select([...suite, "--strong"], config), [["contracts", {
    ...strong, entries: ["a.tsp"], features: ["*.feature"],
    thresholds: { branches: 100, boundaries: 100, sensitivity: 100 },
    overrides: ["stage", "mutationKinds", "mutationBudget", "thresholds.boundaries", "thresholds.sensitivity"],
  }]]);
  assert.deepEqual(config, before);
  assert.throws(() => select(["--threshold=ops=1", "--threshold=ops=2"]), /повторный порог/);
});

test("Фильтрация этапа затрагивает только унаследованные параметры", () => {
  const config: Config = { contracts: { entries: ["a.tsp"], requireFormalization: true, features: ["x"], depth: 2 } };
  assert.deepEqual(select([...suite, "--stage=gherkin", "--entry=b.tsp"], config), [["contracts", {
    stage: "gherkin", entries: ["b.tsp"], features: ["x"], overrides: ["entries", "requireFormalization", "depth"],
  }]]);
  assert.deepEqual(select([...suite, "--stage=impact", "--spec-only", "--target=op", "--graphs"], config),
    [["contracts", { stage: "impact", specOnly: true, targets: ["op"], graphs: true, entries: ["a.tsp"],
      requireFormalization: true, overrides: ["features", "depth"] }]]);
  assert.deepEqual(select(["--stage=check", "--depth", "-1", "--exploration-budget=0", "--require-formalization"]),
    [["contracts", { stage: "check", depth: "-1", explorationBudget: "0", requireFormalization: true }]]);
});

test("Автопоиск не включает проверку по одному таймеру", t => {
  const root = mkdtempSync(join(tmpdir(), "plan-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const args = parse(["--timeout=links=1"]);
  assert.throws(() => plan(args, root, {}), /Не найдены/);
  writeFileSync(join(root, "x.dsl"), "");
  writeFileSync(join(root, "a.tsp"), "");
  assert.deepEqual(plan(args, root, {}).checks, [["typespec", {}], ["contracts", strong], ["structurizr", {}]]);
});

test("Пустая выборка, опечатки, повторные имена и противоречивые пропуски отклоняются", () => {
  for (const argv of [
    ["--skip=linx"], ["--skip="], ["--skip=links", "--skip", "links"], ["--skip=impact", "--skip=impact"],
    ["--check=links", "--skip=links"], ["--stage=check", "--skip=coverage"],
    ["--stage=impact", "--skip=typespec"], ["--stage=strong", "--skip=strong"], ["--strong", "--skip=strong"],
    ["--skip=contracts", "--skip=mutations"], ["--require-formalization", "--skip=formalization"],
  ]) assert.throws(() => select(argv), /--skip/, argv.join(" "));
  assert.throws(() => select(["--skip=contracts", "--target=op"]), /contracts/);
  assert.throws(() => select(["--check=links", "--skip=mutations"]), /contracts/);
  assert.throws(() => select([...suite, "--skip=strong"], { contracts: { stage: "check" } }), /--skip/);
  assert.throws(() => select([...suite, "--skip=links"], { links: true }), /не осталось проверок/);
  assert.deepEqual(select(suite, { links: true }), [["links", true]]);
  assert.deepEqual(select(suite, { structurizr: {} }), [["structurizr", {}]]);
});

test("Флаг strong усиливает выбранные контракты и не расширяет выбор проверок", () => {
  assert.deepEqual(select(["--strong", "--check=typespec"]), [["typespec", {}]]);
  assert.deepEqual(select(["--strong", "--check=links"]), [["links", true]]);
  assert.deepEqual(select(["--strong", "--skip=contracts"]), [["typespec", {}], ["structurizr", {}]]);
  assert.deepEqual(select([...suite, "--strong", "--skip=contracts"], { contracts: {}, links: true }), [["links", true]]);
  assert.throws(() => select(["--strong", "--skip=contracts", "--feature=x"]), /contracts/);
  assert.throws(() => select(["--strong", "--check=links", "--require-formalization"]), /contracts/);
});

test("Явные настройки набора сохраняются, CLI отменяет только выбранные значения", () => {
  assert.deepEqual(select(suite, { contracts: {} }), [["contracts", strong]]);
  assert.deepEqual(select(suite, { contracts: { stage: "check" } }), [["contracts", { stage: "check" }]]);
  assert.deepEqual(select(suite, { contracts: { strong: false } }), [["contracts", { stage: "all", strong: false }]]);
  assert.deepEqual(select(suite, { contracts: { requireFormalization: false } }), [["contracts", {
    stage: "strong", strong: true, requireFormalization: false, skip: ["require-formalization"],
  }]]);
  assert.deepEqual(select([...suite, "--require-formalization"], { contracts: { requireFormalization: false } }),
    [["contracts", { ...strong, overrides: ["requireFormalization"] }]]);
  assert.deepEqual(select([...suite, "--skip=strong"], { contracts: { strong: true } }),
    [["contracts", { stage: "all", skip: ["strong"], overrides: ["strong"] }]]);
  assert.deepEqual(select([...suite, "--skip=require-formalization"], { contracts: { requireFormalization: true } }),
    [["contracts", { stage: "strong", strong: true, skip: ["require-formalization"], overrides: ["requireFormalization"] }]]);
});

test("Пропуски снимают унаследованные параметры зависимых проверок, явные проверяет CLI контрактов", () => {
  const config: Config = { contracts: {
    stage: "all", features: ["no.feature"], mutationKinds: ["removeCall"], mutationBudget: 0,
    targets: ["x"], depth: 1, explorationBudget: 1, thresholds: { operations: 90, boundaries: 90 },
  } };
  const before = structuredClone(config);
  const skip = ["--skip=gherkin", "--skip=boundaries", "--skip=impact"];
  const result = select([...suite, ...skip], config);
  assert.deepEqual(result, [["contracts", {
    stage: "all", skip: ["gherkin", "boundaries", "impact"],
    overrides: ["features", "mutationKinds", "mutationBudget", "targets", "depth", "explorationBudget",
      "thresholds.operations", "thresholds.boundaries"],
  }]]);
  assert.deepEqual(config, before);
  assert.deepEqual(select(["--stage=all", "--skip=mutations", "--mutation-budget=0"]),
    [["contracts", { stage: "all", skip: ["mutations"], mutationBudget: "0" }]]);
});

test("--spec-only снимает настройки сценариев набора и сохраняет явные требования CLI", () => {
  const config: Config = { contracts: {
    stage: "all", features: ["input.feature"], mutationKinds: ["removeCall"], mutationBudget: 10,
    targets: ["Order"], depth: 2, thresholds: { operations: 80, boundaries: 90, sensitivity: 50, mutations: 60 },
  } };
  const args = [...suite, "--spec-only"];
  const only = {
    stage: "all", specOnly: true, targets: ["Order"], depth: 2,
    overrides: ["features", "mutationKinds", "mutationBudget", "thresholds.operations", "thresholds.boundaries",
      "thresholds.sensitivity", "thresholds.mutations"],
  };
  assert.deepEqual(select(args, config), [["contracts", only]]);
  assert.deepEqual(select([...args, "--mutation-kind=reverseOrder", "--mutation-budget=3",
    "--threshold=operations=100", "--threshold=boundaries=100"], config), [["contracts", {
    ...only, mutationKinds: ["reverseOrder"], mutationBudget: "3", thresholds: { operations: "100", boundaries: "100" },
  }]]);
});
