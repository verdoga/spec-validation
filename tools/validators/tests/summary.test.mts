import assert from "node:assert/strict";
import { fstatSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Writable } from "node:stream";
import { test, type TestContext } from "node:test";
import { runValidation, type ValidationReport } from "@spec-validation/contracts";
import { check } from "../spec_validation/checks/contract-runner.mjs";
import { summary, type ContractReport } from "../spec_validation/checks/summary.mjs";
import { writeResults, type Result } from "../spec_validation/cli.mjs";
import type { ContractOptions, Timeouts } from "../spec_validation/plan.mjs";
import { runNode, temporaryDirectory, TimedOut } from "../spec_validation/process.mjs";

const cli = join(import.meta.dirname, "../validate.mjs");
const examples = join(import.meta.dirname, "../../contracts/examples");
const success = { code: 0, stdout: "", stderr: "" };

function directory(t: TestContext): string {
  const temp = temporaryDirectory();
  t.after(temp.close);
  return temp.path;
}

async function render(result: Result, path: string): Promise<string> {
  const chunks: Buffer[] = [];
  const output = new Writable({
    write(chunk: Buffer, _encoding, done) { chunks.push(chunk); done(); },
  });
  await writeResults(result.ok, [result], path, output);
  return Buffer.concat(chunks).toString();
}

async function compareFormats(t: TestContext, root: string, options: ContractOptions) {
  const full = await check(root, options);
  const compact = await check(root, options, true);
  assert.equal(compact.ok, full.ok);
  assert.equal(compact.message, full.message);
  const path = join(directory(t), "contracts.json");
  const streamed = await check(root, options, false, {}, path);
  assert.ok(streamed.reportOffset, streamed.message);
  assert.equal(streamed.report, undefined);
  assert.deepEqual(JSON.parse(await render(streamed, path)), { ok: full.ok, results: [full] });
  return { full, compact };
}

test("Диагностики специализаций объединяются только при совпадении причины и координат", () => {
  function owner(name: string, line: number, count: number) {
    return {
      owner: name, severity: "error", code: "rule.owner",
      source: { file: "service.tsp", line, column: 7 },
      message: name + " — Неизвестная операция",
      uncheckedPaths: Array(count).fill({ path: "arg.id", status: "unchecked" }),
    };
  }
  const items = [owner("save<A>", 3, 2), owner("save<B>", 3, 1), owner("save<A>", 9, 0)];
  const other = { severity: "error", code: "condition.type", message: "Нужен массив" };
  const full = summary({ ok: false, diagnostics: [...items, other] });
  assert.equal(full, [
    "Покрытие не оценивалось",
    "error rule.owner service.tsp:3:7 Неизвестная операция. Специализаций 2, пример — save<A>. Непроверенных путей 3",
    "error rule.owner service.tsp:9:7 save<A> — Неизвестная операция",
    "error condition.type Нужен массив",
  ].join("\n"));
  const compact = items.map(({ uncheckedPaths, ...item }) => ({ ...item, uncheckedCount: uncheckedPaths.length }));
  assert.equal(summary({ ok: false, diagnostics: [...compact, other] }), full);
});

test("Проценты округляются до чётной сотой только на точной двоичной середине", () => {
  const fraction = (covered: number) => ({
    covered, total: 4000, percent: 100 * covered / 4000, missing: [], exempt: [],
  });
  const text = summary({
    ok: true,
    formalization: { status: "evaluated", operations: fraction(1), models: fraction(5), properties: fraction(25) },
    mutations: {
      status: "evaluated", detected: 15, total: 4000, percent: 100 * 15 / 4000,
      survived: 3985, untested: 0, skipped: 0, replays: 4000, budget: 4000, truncated: false,
      byKind: {}, results: [],
    },
  });
  assert.deepEqual(text.match(/\d+\.\d+%/g), ["0.03%", "0.12%", "0.62%", "0.38%"]);
});

test("Три формата показывают одно определение и оба применения, JSON сохраняет исходные ошибки", async t => {
  const root = directory(t);
  writeFileSync(join(root, "main.tsp"), `import "@spec-validation/contracts";
const Bad = #{add: #[1, 2, 3]};
const Compare = #{eq: #[Bad, 6]};
@Spec.ensures(Compare) op first(): void;
@Spec.ensures(#{and: #[true, Compare]}) op second(): void;
@Spec.ensures(#{eq: #[#{add: #[1, 2]}, 3]}) op fixed(): void;`);
  const { full, compact } = await compareFormats(t, root, { stage: "check" });
  assert.equal(full.ok, false);
  const diagnostics = full.report?.diagnostics;
  assert.ok(Array.isArray(diagnostics));
  assert.equal(diagnostics.length, 2);
  const groups = [{ definition: { file: "main.tsp", line: 2, column: 13 }, diagnosticIndices: [0, 1] }];
  assert.deepEqual(full.report?.conditionGroups, groups);
  assert.deepEqual(compact.report?.conditionGroups, groups);
  assert.equal(full.message.match(/condition\.arity/g)?.length, 1);
  assert.match(full.message, /condition\.arity main\.tsp:2:13 Неверное количество операндов add\. Сообщений 2/);
  assert.match(full.message, /Применение main\.tsp:4:1 .*first, ссылки main\.tsp:4:\d+/);
  assert.match(full.message, /Применение main\.tsp:5:1 .*second, ссылки main\.tsp:5:\d+/);
  assert.match(full.message, /Общая часть цепочек ссылок — main\.tsp:3:\d+/);
});

test("Точечная сводка обоих CLI сохраняет исход, основания и измеренный расход", async t => {
  const root = directory(t);
  writeFileSync(join(root, "main.tsp"), `import "@spec-validation/contracts";
using Spec;
namespace Example;
@protocol(Phase.Pending) enum Phase { Pending }
@requires(#{and: #[true, true]})
@transition(Phase.Pending, Phase.Pending, 0)
@outcome(Phase.Pending, 0, "allowed")
op advance(): 0 | 1;
@requires(false) op rejected(): void;`);
  const focus = {operation:"Example.advance", state:"Example.Phase.Pending", outcome:"0"};
  const limits = {"outcome-work":60000};
  const contractsCli = join(import.meta.dirname, "../../contracts/src/cli.mjs");
  const report = await runValidation({root, ...focus, limits});
  const row = report.transitionOutcomes?.[0];
  assert.ok(row?.transition && row.rules.length === 1);
  assert.equal(report.ok, true);
  for (const [options, args] of [
    [focus, ["--operation=Example.advance", "--state=Example.Phase.Pending", "--outcome=0"]],
    [{rule:row.transition}, ["--rule=" + row.transition]],
  ] as const) {
    const {full, compact} = await compareFormats(t, root, {...options, limits});
    assert.equal(full.ok, true, full.message);
    const fullReport = full.report as ContractReport;
    const scope = fullReport.summary?.scope;
    assert.equal(scope?.status, "partial");
    assert.deepEqual(scope?.outcome, {status:"allowed", reason:"declared-allowed", rules:row.rules, transition:row.transition});
    const spent = fullReport.usage?.["outcome-work"];
    assert.ok(spent?.expensive.length);
    assert.equal(compact.report?.usage, undefined);
    const standalone = await runNode([contractsCli, "--root", root, "--limit=outcome-work=60000", ...args], {phase:"cli"});
    assert.equal(standalone.code, 0, standalone.stderr);
    assert.match(standalone.stdout, /^OK check/m);
    for (const message of [standalone.stdout, compact.message]) {
      assert.match(message, /Частичная проверка — операция Example\.advance, состояние Example\.Phase\.Pending, исход 0/);
      assert.match(message, /Выбрано правил \d+, зависимостей \d+ .*правил контекста с ошибками 0/);
      assert.ok(message.includes(`Анализ исхода — allowed, причина declared-allowed, переход ${row.transition}, правила ${row.rules[0]}`));
      assert.ok(message.includes(`outcome-work — порог 60000, максимум ${spent.max}, суммарно ${spent.total}, проверок исходов с отсечкой ${spent.hits}`));
      assert.equal(message.match(/Расход вычислений статической проверки/g)?.length, 1);
    }
  }
});

test("Точечная проверка операции показывает идентификаторы выбранных правил и остаток", async t => {
  const root = directory(t);
  const names = Array.from({length:7}, (_, index) => "flag" + index);
  const conditions = names.map(name => `@Spec.requires(#{path:"arg.${name}"})`).join("\n");
  const parameters = names.map(name => name + ": boolean").join(", ");
  writeFileSync(join(root, "main.tsp"), `import "@spec-validation/contracts";
${conditions}
op inspect(${parameters}): void;`);
  const {full, compact} = await compareFormats(t, root, {operation:"inspect"});
  assert.ok(full.ok, full.message);
  const selected = (full.report?.focus as ValidationReport["focus"])?.selectedRules;
  assert.ok(selected?.length === 7);
  const scope = (compact.report as ContractReport | undefined)?.summary?.scope;
  assert.ok(scope?.status === "partial");
  assert.equal(scope.selectedRules, 7);
  assert.deepEqual(scope.selectedRuleExamples, selected.slice(0, 5));
  assert.equal(scope.outcome, undefined);

  const contractsCli = join(import.meta.dirname, "../../contracts/src/cli.mjs");
  const standalone = await runNode([contractsCli, "--root", root, "--operation=inspect"], {phase:"cli"});
  assert.equal(standalone.code, 0, standalone.stderr);
  const line = `  Выбранные правила — ${selected.slice(0, 5).join(", ")}, ещё правил 2, полный список — --format json`;
  for (const message of [standalone.stdout, compact.message]) {
    assert.match(message, /^Частичная проверка — операция inspect$/m);
    assert.ok(message.split("\n").includes(line), message);
  }
});

test("Частичная полнота сохраняет причину и полный счётчик при сокращении примеров", async t => {
  const root = directory(t);
  const sites = Array.from({ length: 101 }, (_, i) => "s" + i);
  const params = Array.from({ length: 100 }, (_, i) => "p" + i + ":string");
  writeFileSync(join(root, "main.tsp"), `import "@spec-validation/contracts";
using Spec;
enum S { ${sites.join(",")} }
@requires(#{path:"arg.missing"}) op consume(${params.join(",")}): void;
${sites.map(site => "@call(S." + site + ",consume)").join("\n")}
op run():void;`);
  const { full, compact } = await compareFormats(t, root, { stage: "completeness" });
  assert.equal(full.ok, false);
  assert.match(full.message, /condition\.path main\.tsp:4:\d+ Неизвестный путь arg\.missing/);
  assert.match(full.message, /Применение main\.tsp:4:1/);
  assert.match(full.message, /completeness — partial, check-error, .*gapCount=10101, примеры сокращены/);
  assert.match(full.message, /Покрытие сценариями — not-evaluated, check-error/);
  assert.deepEqual(compact.report?.summary, full.report?.summary);
  assert.match(full.message, /Ещё пропусков 10081/);
  const section = compact.report?.completeness;
  assert.ok(section && typeof section === "object" && "gaps" in section && Array.isArray(section.gaps) && "gapCount" in section);
  assert.equal(section.gaps.length, 20);
  assert.equal(section.gapCount, 10101);
});

test("При лимите поиска общая сводка отделяет необследованные исходы", () => {
  const text = summary({
    ok: false,
    dataflow: {
      status: "partial", reason: "limit", mode: "compact",
      inputs: { total: 2, linked: 1, missing: 1, percent: 50 },
      results: { total: 22, linked: 2, missing: 20, percent: null },
      transfers: { total: 0, linked: 0, missing: 0, percent: null },
    },
    completeness: {
      status: "partial", reason: "limit", gapCount: 1,
      data: { status: "partial", reason: "limit", checked: 3, total: 24, unchecked: 20, percent: null,
        categories: { transfers: { status: "not-evaluated", total: 0, checked: 0, percent: null } } },
    },
  });
  assert.match(text, /dataflow — partial, limit, .*пропусков в контракте 1, передач без правила 0, не проверено 20/);
  assert.match(text, /completeness — partial, limit, .*не проверено 20, .*gapCount=1/);
});

test("Широкая модель даёт одинаковые строки о входах и границах во всех форматах", async t => {
  const root = directory(t);
  const fields = Array.from({length:8}, (_, i) => "@minValue(1) field" + i + ": int32;");
  writeFileSync(join(root, "main.tsp"), `import "@spec-validation/contracts";
model Request { ${fields.join(" ")} }
@Spec.requires(#{gt: #[#{path: "arg.body.field0"}, 0]})
op save(body: Request): void;`);
  const {full, compact} = await compareFormats(t, root, {stage:"all", specOnly:true});
  assert.ok(full.ok, full.message);
  const report = full.report as ContractReport;
  const brief = compact.report as ContractReport;
  assert.equal(report.boundaries?.status, "not-evaluated");
  assert.equal(report.boundaries?.reason, "no-scenarios");
  assert.equal(report.boundaries?.growth?.sourceCount, 1);
  assert.ok(brief.boundaries?.lines?.some(line => line.includes("Рост путей границ")));
  assert.equal(brief.complexity?.inputWidth?.wideOperations, 1);
  assert.ok(brief.complexity?.inputWidth && !("byOperation" in brief.complexity.inputWidth));
  assert.ok(report.complexity?.inputWidth && "byOperation" in report.complexity.inputWidth);
  assert.equal(full.message.match(/^Входные контракты /gm)?.length, 1);
  assert.equal(full.message.match(/^Рост путей границ /gm)?.length, 1);
  assert.match(full.message, /Широкий вход save arg\.body — 8 полей/);
  assert.match(full.message, /Кандидат на упрощение save arg\.body — 7 из 8/);
  assert.match(full.message, /save arg\.body \(Model Request\) main\.tsp:4:\d+ — ветвей 8, пройдено 8/);

  const impact = await compareFormats(t, root, {stage:"impact", specOnly:true, targets:["save"]});
  assert.ok(impact.full.ok, impact.full.message);
  assert.equal(impact.full.message.match(/^  save → /gm)?.length, 1);
});

test("Частичный отчёт обоих CLI сохраняет охват, причины и отдельное покрытие", async t => {
  const root = directory(t);
  writeFileSync(join(root, "main.tsp"), `import "@spec-validation/contracts";
@Spec.requires(#{path:"arg.missing"}) op blocked(flag:boolean):void;
op run():void;`);
  writeFileSync(join(root, "run.feature"), `Feature: Evidence
  Scenario: Blocked
    When I call blocked(flag=true) as result
    Then result is void
  Scenario: Executed
    When I call run() as result
    Then result is void
`);
  const options = {stage:"all", targets:["blocked", "run"], thresholds:{operations:100}};
  const {full, compact} = await compareFormats(t, root, options);
  assert.equal(full.ok, false);
  const report = full.report as unknown as ValidationReport;
  const compactReport = compact.report as ContractReport;
  const summary = report.summary!;
  assert.deepEqual(compactReport.summary, summary);
  assert.deepEqual(compactReport.partialAnalysis, summary.partialAnalysis);
  assert.deepEqual(report.partialAnalysis?.operations, ["run"]);
  assert.deepEqual(summary.scenarioCoverage, {status:"not-evaluated", reason:"check-error"});
  assert.deepEqual(summary.partialAnalysis?.coverage?.metrics.operations, {total:1, covered:1, percent:100});
  assert.deepEqual(summary.verification.checks.scenarios, {status:"partial", reason:"partial-analysis", scope:"connected"});
  assert.deepEqual(summary.verification.checks.impact, {status:"partial", reason:"partial-analysis", scope:"connected"});
  const cause = report.diagnostics.findIndex(item => item.code === "condition.path");
  assert.ok(cause >= 0);
  assert.deepEqual(summary.partialAnalysis?.blockedScenarios?.examples[0].diagnosticIndices, [cause]);
  assert.deepEqual(summary.partialAnalysis?.blockedImpactTargets?.examples[0].diagnosticIndices, [cause]);
  assert.deepEqual(summary.partialAnalysis?.blockedImpactTargets?.examples[0].id, "blocked");
  assert.ok(summary.verification.unknown.some(item => item.check === "scenarios" && item.reason === "blocked-dependencies"));
  assert.ok(summary.omissions?.some(item => item.kind === "global-gate" && item.sections.includes("coverage")));
  assert.ok(!report.diagnostics.some(item => item.code === "COVERAGE_LOW"));
  for (const [name, value] of [["feasibility", compactReport.feasibility], ["changes", compactReport.changes]] as const) {
    assert.ok(value && !Object.hasOwn(value, "results"), name);
  }
  assert.ok(compactReport.priorities && "causeCount" in compactReport.priorities);
  assert.ok(compactReport.priorities.causes.some(item => item.diagnosticIndices.includes(cause) && item.unlockedChecks > 0));
  const contractCli = join(import.meta.dirname, "../../contracts/src/cli.mjs");
  const standalone = await runNode([contractCli, "--root", root, "--stage", "all", "--target", "blocked", "--target", "run",
    "--threshold", "operations=100"], {phase:"cli"});
  assert.equal(standalone.code, 1, standalone.stderr);
  for (const text of [full.message, compact.message, standalone.stdout]) {
    assert.match(text, /Связанная область после ошибок — операций 1\/2/);
    assert.match(text, /Локальная область после ошибок — операций 1\/2/);
    assert.match(text, /Покрытие сценариями — not-evaluated, check-error, весь проект/);
    assert.match(text, /Покрытие сценариями в связанной области — operations 1\/1/);
    assert.match(text, /Заблокировано целей impact 1.*blocked.*condition\.path/);
    assert.match(text, /Блокировка сценариев — статические зависимости\n  Blocked \(run\.feature:3:5\), blocked as result.*condition\.path/);
    assert.match(text, /Диагностический повтор сценариев вне зачёта\n  Blocked \(run\.feature:2:3\) — заблокирован — SCENARIO_REPLAY_BLOCKED/);
    assert.match(text, /План исправлений \(priorities, evaluated\).*причин [1-9]/);
    assert.match(text, /Выполнимость исходов \(feasibility,.*локальная область\).*исходов 1/);
  }
});

test("Изменения полей сохраняют неизвестность и свидетельства в компактной сводке", async t => {
  const root = directory(t);
  writeFileSync(join(root, "main.tsp"), `import "@spec-validation/contracts";
using Spec;
model Frame { kept: boolean; other: boolean; }
@snapshot(Frame) @ensures(#{unchanged:"data.kept"}) op save():void;`);
  const {full, compact} = await compareFormats(t, root, {stage:"changes"});
  assert.ok(full.ok, full.message);
  const report = full.report as unknown as ValidationReport;
  const brief = (compact.report as ContractReport).changes;
  assert.ok(brief && "examples" in brief && brief.examples?.length === 2);
  assert.ok(report.changes && "results" in report.changes);
  assert.deepEqual(brief.totals, report.changes.totals);
  assert.ok(!Object.hasOwn(brief, "results"));
  assert.match(full.message, /Поля снимков \(changes, evaluated, snapshot-conditions\).*сохранность доказана 1.*неизвестно 1/);
  assert.match(full.message, /new\.data\.kept — preserved \(equality\), правило /);
  assert.match(full.message, /new\.data\.other — unknown \(no-preservation-proof\)/);
  const finding = report.summary?.verification.unknown.find(item => item.check === "changes");
  assert.equal(finding?.count, 1);
  assert.deepEqual(finding?.diagnosticIndices?.map(index => report.diagnostics[index].code), ["changes.unknown"]);
});

test("Обычная проверка сохраняет ошибку и диагностическую ссылку при нарушении порога", async t => {
  const root = directory(t);
  writeFileSync(join(root, "main.tsp"), "op run():void; op missing():void;");
  writeFileSync(join(root, "run.feature"), `Feature: Evidence
  Scenario: Executed
    When I call run() as result
    Then result is void
`);
  const report = await runValidation({root, stage:"all", thresholds:{operations:100}});
  assert.equal(report.ok, false);
  const finding = report.summary?.verification.violations.find(item => item.check === "quality");
  assert.equal(finding?.count, 1);
  assert.deepEqual(finding?.diagnosticIndices?.map(index => report.diagnostics[index].code), ["COVERAGE_LOW"]);
  assert.match(report.diagnostics[finding!.diagnosticIndices![0]].message, /operations 1\/2 меньше 100%/);
});

test("В strong сводка опускает точки границ, полный отчёт сохраняет их и изменения набора", async t => {
  const { full, compact } = await compareFormats(t, join(examples, "approval"), {
    stage: "strong", strong: true, skip: ["require-formalization"], overrides: ["stage"],
  });
  assert.ok(full.ok, full.message);
  const points = full.report?.boundaries;
  const counts = compact.report?.boundaries;
  assert.ok(points && typeof points === "object" && "points" in points && Array.isArray(points.points) && points.points.length);
  assert.ok(counts && typeof counts === "object" && !("points" in counts));
  assert.match(full.message, /Изменены настройки набора — stage/);
  assert.match(full.message, /Мутации \(evaluated\) — обнаружено 12\/12 \(100\.00%\)/);
  assert.match(full.message, /verified=True, kept=3/);
  assert.match(full.message, /dataflow — evaluated, inputs=\d+\/\d+, results=\d+\/\d+, transfers=\d+\/\d+/);
  assert.match(full.message, /resources — not-evaluated, no-resource-rules/);
  assert.match(full.message, /system — evaluated, protocols=1, scenarios=4, resourceEvents=included, changes=\d+/);
  assert.match(full.message, /completeness — evaluated, structural=.*data=.*transfers=.*behavior=/);
  assert.match(full.message, /Наличие правил — evaluated\n  Формализация, операции — 2\/5 \(40\.00%\)/);
  assert.match(full.message, /Фактические проверки\n  compile — evaluated\n  check — evaluated/);
  assert.match(full.message, /Покрытие сценариями — evaluated\n  operations — 5\/5 \(100\.00%\)/);
  assert.deepEqual(compact.report?.summary, full.report?.summary);
  for (const [name, field] of [["dataflow", "findings"], ["resources", "events"], ["system", "scenarios"], ["completeness", "gaps"]]) {
    const fullSection = full.report?.[name], compactSection = compact.report?.[name];
    assert.ok(fullSection && typeof fullSection === "object" && Object.hasOwn(fullSection, field));
    assert.ok(compactSection && typeof compactSection === "object" && !Object.hasOwn(compactSection, field));
  }
});

test("Этап formalization показывает матрицу в полной, компактной и потоковой сводках", async t => {
  const { full, compact } = await compareFormats(t, join(examples, "approval"), { stage: "formalization" });
  const complete = full.report as ContractReport | undefined, abbreviated = compact.report as ContractReport | undefined;
  assert.ok(full.ok, full.message);
  assert.match(full.message, /Свидетельства по операциям — 5/);
  assert.equal(complete?.formalization?.status === "evaluated" && complete.formalization.matrix?.length, 5);
  assert.equal(abbreviated?.formalizationMatrix?.length, 7);
  assert.ok(abbreviated?.formalization?.status === "evaluated" && !abbreviated.formalization.matrix);
});

test("Формализация ограничивает примеры пятью, оставляя полные счётчики и диагностики", async t => {
  const root = directory(t);
  const source = ['import "@spec-validation/contracts";', "using Spec;", "namespace Example;"];
  for (let i = 0; i < 7; i++) {
    source.push(`op read${i}(): void;`, `@formalizationException("Причина ${i}") op external${i}(): void;`);
  }
  writeFileSync(join(root, "main.tsp"), source.join("\n"));
  const { compact } = await compareFormats(t, root, { requireFormalization: true, specOnly: true });
  assert.equal(compact.ok, false);
  assert.match(compact.message, /пропущено 7, исключено 7/);
  assert.equal(compact.message.match(/^error formalization\.missing\b/gm)?.length, 7);
  assert.equal(compact.message.match(/Исключение /g)?.length, 5);
  assert.equal(compact.message.match(/Нет правила /g)?.length, 5);
  assert.match(compact.message, /Все записи — --format json/);
});

test("Общая сводка различает предел, отклонённое правило и отсутствие", async t => {
  const root = directory(t);
  const limited = '#{not: '.repeat(65) + 'true' + '}'.repeat(65);
  writeFileSync(join(root, "main.tsp"), `import "@spec-validation/contracts";
using Spec;
namespace Example;
@requires(${limited}) op unchecked():void;
@requires(#{path:"arg.unknown"}) op rejected():void;
@requires(true) op inapplicable():void;
op absent():void;`);
  const { compact } = await compareFormats(t, root, { stage: "formalization", requireFormalization: true });
  assert.equal(compact.ok, false);
  assert.match(compact.message, /пропущено 3, исключено 0, не проверено 1/);
  assert.match(compact.message, /Не проверено Example\.unchecked — предел анализа правила/);
  assert.match(compact.message, /condition\.limit.*порог 64, обнаружено 65, фрагмент \$\.not/);
  assert.match(compact.message, /Пределы анализа — Условия, анализ которых достиг предела \(1\)/);
  assert.match(compact.message, /Другие ошибки статической проверки \(1\)/);
  assert.match(compact.message, /Правила отклонены у Example\.rejected/);
  assert.match(compact.message, /Нет применимого правила у Example\.inapplicable/);
  assert.match(compact.message, /Нет правила у Example\.absent/);
  assert.doesNotMatch(compact.message, /formalization\.missing.*Example\.unchecked/);
});

test("Заключение показывает обе ветви пересечения и сохраняется в форматах отчёта и кеше", async t => {
  const root = directory(t);
  const source = `import "@spec-validation/contracts";
using Spec;
namespace Workshop;
@protocol(Phase.Pending, string, {terminal: [Phase.Done]}) enum Phase {Pending, Done}
model Sample { stay: boolean; proceed: boolean; }
@error model Refused { message: string; }
@snapshot(Sample)
@transition(Phase.Pending, Phase.Pending, void, {}, #{path: "old.data.stay"})
@transition(Phase.Pending, Phase.Done, void, {}, #{path: "old.data.proceed"})
@outcome(Phase.Pending, Refused, "forbidden")
op advance(): void | Refused;`;
  const file = join(root, "main.tsp");
  const cache = join(root, "prepared.cache");
  writeFileSync(file, source);
  const prepared = await runValidation({root, prepare:cache});
  assert.ok(prepared.ok, JSON.stringify(prepared.diagnostics));
  const reused = await runValidation({root, stage:"check", prepared:cache});
  assert.deepEqual(reused.diagnostics, prepared.diagnostics);
  assert.deepEqual(reused.summary, prepared.summary);

  writeFileSync(file, source + '\n@requires(#{path:"arg.unknown"}) op invalid(): void;');
  const { full, compact } = await compareFormats(t, root, {stage:"all"});
  assert.equal(full.ok, false);
  const fullReport = full.report as ContractReport;
  const compactReport = compact.report as ContractReport;
  const verification = fullReport.summary?.verification;
  assert.deepEqual(verification?.checks.termination, {status:"partial", reason:"partial-analysis", scope:"connected"});
  assert.ok(verification?.confirmed.some(item => item.label === "Исключённые исходы переходов" && item.count === 1));
  assert.ok(verification?.confirmed.every(item => item.check !== "termination"));
  assert.ok(verification?.violations.every(item => item.reason !== "common-input"));
  const indices = verification?.unknown.find(item => item.reason === "enumeration-unavailable")?.diagnosticIndices;
  assert.equal(indices?.length, 1);
  const index = indices![0];
  const pair = fullReport.diagnostics?.[index].transitionOverlap;
  assert.equal(pair?.status, "unknown");
  assert.equal(pair?.from, "Workshop.Phase.Pending");
  assert.equal(pair?.outcome, "void");
  assert.deepEqual(pair?.branches.map(branch => [branch.target, branch.source?.line]), [
    ["Workshop.Phase.Pending", 8], ["Workshop.Phase.Done", 9],
  ]);
  assert.deepEqual(compactReport.summary, fullReport.summary);
  assert.deepEqual(compactReport.diagnostics?.[index].transitionOverlap, pair);

  const contractCli = join(import.meta.dirname, "../../contracts/src/cli.mjs");
  const text = await runNode([contractCli, "--root", root, "--stage", "all"], {phase:"cli"});
  assert.equal(text.code, 1, text.stderr);
  for (const message of [full.message, text.stdout]) {
    const firstLines = message.split("\n").slice(0, 10).join("\n");
    assert.match(firstLines, /Заключение о рисках/);
    assert.match(firstLines, /Открытые вопросы.*Возможные пересечения охран/);
    assert.match(firstLines, /Workshop\.Phase\.Pending \(main\.tsp:8:\d+\) или Workshop\.Phase\.Done \(main\.tsp:9:\d+\) — перебор недоступен/);
  }
});

test("Большая сводка UTF-8 задаёт байтовое смещение перед глубоко вложенным JSON", async t => {
  const root = directory(t);
  const path = join(root, "report.json");
  const message = "Ошибка 🎯".repeat(12_000);
  const diagnostics = [{ severity: "warning", code: "large", message }];
  const header = JSON.stringify({ summary: { ok: true, diagnostics } }) + "\n";
  const body = '{"ok":true,"nested":' + "[".repeat(10_000) + "0" + "]".repeat(10_000) + "}\n";
  let fd = -1;
  const result = await check(root, {}, false, {}, path, async (_args, options) => {
    assert.ok(options.stdout !== undefined);
    fd = options.stdout;
    writeFileSync(fd, header + body);
    return success;
  });
  assert.throws(() => fstatSync(fd), { code: "EBADF" });
  assert.equal(result.reportOffset, Buffer.byteLength(header));
  assert.ok(result.message.endsWith(message));
  assert.ok((await render(result, path)).includes(body));
});

test("Оборванная сводка, обрыв тела и неверный код возврата исключают выдачу JSON", async t => {
  const root = directory(t);
  const header = '{"summary":{"ok":true}}\n';
  const bodies: [string, number][] = [
    [header.slice(0, 9), 0], [header, 0], [header + '{"ok":', 0], [header + '{"ok":true}\n', 1],
  ];
  for (const [index, [body, code]] of bodies.entries()) {
    let fd = -1;
    await assert.rejects(check(root, {}, false, {}, join(root, String(index)), async (_args, options) => {
      assert.ok(options.stdout !== undefined);
      fd = options.stdout;
      writeFileSync(fd, body);
      return { ...success, code };
    }), /Не получен полный отчёт контрактов/);
    assert.throws(() => fstatSync(fd), { code: "EBADF" });
  }
});

test("Ошибки создания и записи отчёта не теряют причину, открытый файл закрывается", async t => {
  const root = directory(t);
  const missing = join(root, "нет каталога", "out.json");
  await assert.rejects(check(root, {}, false, {}, missing), /Не удалось сформировать отчёт контрактов — ENOENT/);
  let fd = -1;
  await assert.rejects(check(root, {}, false, {}, join(root, "out.json"), async (_args, options) => {
    assert.ok(options.stdout !== undefined);
    fd = options.stdout;
    writeFileSync(fd, '{"summary":{"ok":true}}\n{"ok":');
    throw Object.assign(new Error("No space left on device"), { errno: -28, code: "ENOSPC" });
  }), /Не удалось сформировать отчёт контрактов — No space left on device/);
  assert.throws(() => fstatSync(fd), { code: "EBADF" });
  await assert.rejects(check(root, {}, false, {}, join(root, "empty.json"), async () => ({
    ...success, code: 1, stderr: "SPEC_VALIDATION_PHASE=report\nОшибка вывода\n",
  })), { message: "Ошибка вывода" });
});

test("Ошибка параметров приходит без второй строки с кодом 2 и диагностикой INPUT", async () => {
  const output = await runNode([cli, "--root", examples, "--stage", "missing", "--format", "json"], { phase: "cli" });
  assert.equal(output.code, 2, output.stderr);
  const { ok, results: [item] } = JSON.parse(output.stdout);
  assert.equal(ok, false);
  assert.equal(item.inputError, true);
  assert.equal(item.report.diagnostics[0].code, "INPUT");
  assert.equal(item.message, "error INPUT Неизвестный этап missing");
});

test("Любая настройка фазы снимает стандартный лимит, приоритет у явного общего времени", async () => {
  const cases: [Timeouts, number | undefined, string[]][] = [
    [{}, 300, []], [{ links: 1 }, 300, []], [{ compile: 0 }, undefined, ["compile=0"]],
    [{ contracts: 0 }, 0, []], [{ coverage: 301 }, undefined, ["coverage=301"]],
    [{ contracts: 25, coverage: 30, check: 0 }, 25, ["coverage=30", "check=0"]],
  ];
  for (const [limits, timeout, phases] of cases) {
    const result = await check(examples, { stage: "compile" }, false, limits, undefined, async (args, options) => {
      assert.equal(options.timeout, timeout);
      assert.deepEqual(args.filter((_, i) => args[i - 1] === "--timeout"), phases);
      assert.equal(options.env?.SPEC_VALIDATION_PHASE_PROGRESS, "1");
      return { ...success, stdout: '{"ok":true}' };
    });
    assert.ok(result.ok);
  }
});

test("Общий таймаут сохраняет только последнюю известную фазу, прерванный файл закрыт", async t => {
  const root = directory(t);
  for (const phase of [undefined, "cache", "report"]) {
    let fd = -1;
    const result = await check(root, {}, false, {}, join(root, String(phase)), async (_args, options) => {
      assert.ok(options.stdout !== undefined);
      fd = options.stdout;
      writeFileSync(fd, '{"summary":{"ok":true}}\n{"ok":');
      const progress = phase ? `SPEC_VALIDATION_PHASE=input\nSPEC_VALIDATION_PHASE=${phase}\n` : "";
      throw new TimedOut("contracts", 300, progress + "SPEC_VALIDATION_PHASE=unknown\n�");
    });
    assert.throws(() => fstatSync(fd), { code: "EBADF" });
    const failure = new TimedOut("contracts", 300).result();
    assert.deepEqual(result, phase
      ? { ...failure, activePhase: phase, message: failure.message + ", текущая фаза — " + phase }
      : failure);
  }
});

test("После остановки записи по времени общий CLI удаляет файл и проверяет ссылки", async t => {
  const root = directory(t);
  const temp = directory(t);
  const src = join(root, "tools/contracts/src");
  mkdirSync(src, { recursive: true });
  writeFileSync(join(root, "page.md"), "[текст](page.md)");
  writeFileSync(join(src, "cli.mjs"), `
    process.stderr.write("SPEC_VALIDATION_PHASE=report\\n");
    process.stdout.write('{"summary":{"ok":true}}\\n{"ok":');
    setTimeout(() => {}, 10000);
  `);
  const args = [cli, "--root", root, "--check", "contracts", "--check", "links", "--format", "json",
    "--timeout", "contracts=1", "--timeout", "check=10"];
  const env = { SPEC_VALIDATION_HOME: root, TMPDIR: temp, TEMP: temp, TMP: temp };
  const output = await runNode(args, { phase: "cli", env });
  assert.equal(output.code, 1, output.stderr);
  const { results: [failure, links] } = JSON.parse(output.stdout);
  assert.equal(failure.activePhase, "report");
  assert.equal(failure.code, "TIMEOUT");
  assert.equal(failure.timeoutSeconds, 1);
  assert.equal(failure.phase, "contracts");
  assert.ok(!("report" in failure));
  assert.deepEqual(links, { id: "links", ok: true, message: "1 ссылок" });
  assert.deepEqual(readdirSync(temp), []);
});

test("При аварии процесса общий CLI сохраняет последнюю целую отметку и продолжает проверки", async t => {
  const root = directory(t);
  const temp = directory(t);
  const src = join(root, "tools/contracts/src");
  const progress = {phase:"boundaries", group:"проверка границ", operation:"Library.reserve",
    path:"arg.items[]", unit:"операций", completed:2, total:7, items:40};
  mkdirSync(src, {recursive:true});
  writeFileSync(join(root, "page.md"), "[текст](page.md)");
  writeFileSync(join(src, "cli.mjs"), `
    import { writeSync } from "node:fs";
    writeSync(2, ${JSON.stringify(`SPEC_VALIDATION_CHECKPOINT=${JSON.stringify(progress)}\n`)});
    writeSync(2, ${JSON.stringify('SPEC_VALIDATION_CHECKPOINT={"phase":\n')} );
    writeSync(2, ${JSON.stringify('FATAL ERROR: JavaScript heap out of memory\n')} );
    writeSync(1, ${JSON.stringify('{"summary":{"ok":true}}\n{"ok":')} );
    process.exit(9);
  `);
  const env = {SPEC_VALIDATION_HOME:root, TMPDIR:temp, TEMP:temp, TMP:temp};
  const args = [cli, "--root", root, "--check", "contracts", "--check", "links", "--format", "json"];
  const output = await runNode(args, {phase:"cli", env});
  assert.equal(output.code, 1, output.stderr);
  const {results:[failure, links]} = JSON.parse(output.stdout);
  assert.equal(failure.code, "FAILURE");
  assert.equal(failure.activePhase, "boundaries");
  assert.deepEqual(failure.progress, progress);
  assert.match(failure.message, /heap out of memory/);
  assert.match(failure.message, /Library\.reserve.*операций 2\/7/);
  assert.doesNotMatch(failure.message, /SPEC_VALIDATION_CHECKPOINT/);
  assert.ok(!("report" in failure));
  assert.equal(links.ok, true);
  assert.deepEqual(readdirSync(temp), []);
});

test("Таймаут фазы strong виден в JSON и текстовом выводе, проверка ссылок продолжается", async t => {
  const root = directory(t);
  writeFileSync(join(root, "doc.md"), "# Пример\n[здесь](#пример)");
  writeFileSync(join(root, "suite.json"), JSON.stringify({
    version: 1, links: true, contracts: { stage: "check" }, timeouts: { compile: 10, contracts: 60 },
  }));
  writeFileSync(join(root, "main.tsp"), 'import "./delay.mjs"; op ping():void;');
  writeFileSync(join(root, "delay.mjs"), "await new Promise(resolve => setTimeout(resolve, 3000));");
  const args = [cli, "--root", root, "--strong", "--require-formalization", "--suite", "suite.json", "--timeout", "compile=1"];
  const json = await runNode([...args, "--format", "json"], { phase: "cli" });
  assert.equal(json.code, 1, json.stderr);
  const { results: [failure, links] } = JSON.parse(json.stdout);
  assert.equal(failure.id, "contracts");
  assert.equal(failure.report.stage, "strong");
  for (const item of [failure, failure.report.diagnostics[0]]) {
    assert.equal(item.code, "TIMEOUT");
    assert.equal(item.phase, "compile");
    assert.equal(item.timeoutSeconds, 1);
  }
  assert.equal(failure.message, failure.report.diagnostics[0].message);
  assert.deepEqual(failure.progress, {phase:"compile"});
  assert.deepEqual(failure.report.progress, {phase:"compile"});
  assert.ok(links.ok);
  const text = await runNode(args, { phase: "cli" });
  assert.equal(text.code, 1);
  assert.ok(text.stderr.includes(failure.message));
  assert.match(text.stdout, /OK   links/);
});
