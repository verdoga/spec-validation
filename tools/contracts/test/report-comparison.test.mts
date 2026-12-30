import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runValidation } from "@spec-validation/contracts";
import type { ChangesReport, ChangesResult } from "../src/changes.mjs";
import { collectChanges } from "../src/changes-report.mjs";
import type { Diagnostic, Rule, Spec } from "../src/model.mjs";
import { compareReports, comparisonLines, createComparisonIndex, type ComparisonContext } from "../src/report-comparison.mjs";
import type { ValidationReport } from "../src/validation-report.mjs";
import { summarizeValidation } from "../src/validation-summary.mjs";

const location = (line: number, file = "main.tsp") => ({file, line, column:1});
const rule = (owner: string, line: number, expression: unknown = {add:[1, 2, 3]}): Rule => ({
  id:`${owner}@ensures:main.tsp:${line}:1`, owner, kind:"ensures", args:[expression], source:location(line),
});
function arity(rule: Rule, definition = location(2, "shared.tsp"), expressionPath = "$.eq[0]"): Diagnostic {
  return {severity:"error", code:"condition.arity", owner:rule.owner, rule:rule.id, source:rule.source,
    message:`${rule.owner} — ${expressionPath} Неверное количество операндов add`,
    conditionOrigin:{definition, use:rule.source, expressionPath, references:[rule.source]}};
}

function snapshot(rules: Rule[], diagnostics: Diagnostic[], options: {
  stage?: string;
  statuses?: Record<string, "evaluated" | "partial" | "not-evaluated">;
  scope?: ValidationReport["focus"];
  context?: ComparisonContext;
  owners?: string[];
  entries?: string[];
  extras?: Partial<Pick<ValidationReport, "changes" | "feasibility" | "strong" | "scenarios">>;
} = {}) {
  const {stage = "check", scope, entries = ["main.tsp"], owners = rules.map(rule => rule.owner)} = options;
  const ir: Spec = {operations:[...new Set(owners)].map(id => ({id, parameters:[], returns:["void"]})),
    rules, types:[], operationAliases:{}, diagnostics:[], formalizationExceptions:[]};
  const section = {status:"not-evaluated"} as const;
  const report: ValidationReport = {ok:!diagnostics.some(d => d.severity === "error"), stage,
    strong:false, diagnostics, entries, features:[], scenarios:[], metrics:{}, coverage:section, sensitivity:section,
    mutations:section, ...(scope && {focus:scope}), ...options.extras};
  report.summary = summarizeValidation(report, {compiled:true, ...(stage !== "compile" && {staticDiagnostics:diagnostics})});
  for (const [check, status] of Object.entries(options.statuses ?? {})) {
    report.summary.verification.checks[check] = status === "not-evaluated" ? {status, reason:"stage"} : {status};
  }
  report.comparisonIndex = createComparisonIndex(ir, report, options.context);
  return report;
}

function json<T>(report: T): T { return JSON.parse(JSON.stringify(report)); }

test("сдвиг исходников и правка общей формулы дают одну группу на два применения", async t => {
  const root = await mkdtemp(join(tmpdir(), "contracts-compare-"));
  t.after(() => rm(root, {recursive:true, force:true}));
  const source = `import "@spec-validation/contracts";
    const Sum = #{add: #[1, 2, 3]};
    const Formula = #{eq: #[Sum, 3]};
    @Spec.ensures(Formula) op decode(): void;
    @Spec.ensures(Formula) op encode(): void;`;
  const file = join(root, "main.tsp");
  await writeFile(file, source);
  const before = json(await runValidation({root, stage:"check"}));
  assert.equal(before.diagnostics.filter(d => d.code === "condition.arity").length, 2);
  assert.ok(before.comparisonIndex);
  await writeFile(file, "\n// Сдвинулось определение и оба применения.\n" + source);
  const shifted = json(await runValidation({root, stage:"check"}));
  const preserved = compareReports(before, shifted);
  assert.deepEqual(preserved.retained, [{before:0, after:0}, {before:1, after:1}]);
  assert.equal(preserved.groups.length, 1);
  assert.notEqual(preserved.groups[0].beforeDefinition?.line, preserved.groups[0].afterDefinition?.line);
  await writeFile(file, "\n\n\n" + source.replace("1, 2, 3", "1, 2"));
  const fixed = json(await runValidation({root, stage:"check"}));
  assert.equal(fixed.ok, true);
  assert.ok(fixed.comparisonIndex?.rules.length);
  const result = compareReports({ok:false, results:[{id:"contracts", ok:false, report:before}]}, fixed);
  assert.deepEqual(result.resolved, [{before:0}, {before:1}]);
  assert.equal(result.resolvedGroups, 1);
  assert.equal(result.groups[0].counts.resolved, 2);
  assert.match([...comparisonLines(result)].join("\n"), /Исправлено причин — 1, снято сообщений — 2/);
});

test("удаление правила, владельца и замена неподтверждённой проверки не дают исправления", () => {
  const prior = rule("decode", 10), corrected = rule("decode", 20, true);
  const before = snapshot([prior], [arity(prior)]);
  for (const [after, reason] of [
    [snapshot([], [], {owners:["decode"]}), "target-missing"],
    [snapshot([corrected], [], {owners:[]}), "target-missing"],
    [snapshot([corrected], [], {stage:"compile"}), "check-not-evaluated"],
    [snapshot([corrected], [], {statuses:{check:"not-evaluated"}}), "check-not-evaluated"],
    [snapshot([corrected], [], {statuses:{check:"partial"}}), "analysis-incomplete"],
    [snapshot([corrected], [], {entries:["other.tsp"]}), "scope-changed"],
    [snapshot([rule("decode", 20, undefined)], [], {statuses:{compile:"not-evaluated"}}), "target-blocked"],
    [snapshot([corrected], [], {scope:{partial:true, scope:{kind:"operation", operation:"decode"},
      selectedRules:[corrected.id], dependencies:{rules:[], operations:[], protocols:[]}, dependencyErrors:[]}}), "scope-changed"],
  ] as const) {
    const result = compareReports(before, after);
    assert.deepEqual(result.resolved, []);
    assert.deepEqual(result.notRechecked, [{before:0, reason}]);
  }
  const withSkip = snapshot([corrected], [], {statuses:{check:"not-evaluated"}});
  assert.equal(compareReports(before, withSkip).resolvedGroups, 0);
  const timeout = {ok:false, results:[{id:"contracts", ok:false, code:"TIMEOUT", phase:"contracts",
    activePhase:"check", message:"Превышено время проверки"}]};
  assert.ok(compareReports(before, timeout).notRechecked.some(item => item.before === 0 && item.reason === "timeout"));
});

test("частичный запуск подтверждает исправление в фактически проверенной цели", () => {
  const prior = rule("decode", 10), corrected = rule("decode", 20, true), blocked = rule("unrelated", 21);
  const before = snapshot([prior], [arity(prior)]);
  const after = snapshot([corrected, blocked], [arity(blocked)], {statuses:{check:"partial"},
    context:{evaluatedTargets:new Map([["check", new Set(["decode"])]])}});
  const result = compareReports(before, after);
  assert.deepEqual(result.resolved, [{before:0}]);
  assert.deepEqual(result.introduced, [{after:0}]);
});

test("контексты типов и позиции в правиле различаются, повторы и неизвестный контекст остаются неоднозначными", () => {
  const r = rule("decode", 10);
  function path(context: string | undefined, expressionPath = "$.and[0]"): Diagnostic {
    const base = arity(r, location(7), expressionPath);
    return {...base, code:"condition.path", message:"decode — Неизвестный путь result.rows.0.value",
      conditionPath:{path:"result.rows.0.value", selector:"result.rows.*.value", context}};
  }
  const before = snapshot([r], [path("A"), path("A", "$.and[1]"), path("B"), path(undefined)]);
  const after = snapshot([r], [path("A", "$.and[1]"), path("B"), path("C"), path(undefined)]);
  const diff = compareReports(before, after);
  assert.deepEqual(diff.retained, [{before:1, after:0}, {before:2, after:1}]);
  assert.deepEqual(diff.introduced, [{after:2}]);
  assert.deepEqual(diff.ambiguous, [{before:3, reason:"identity-unavailable"}, {after:3, reason:"identity-unavailable"}]);
  assert.equal(diff.resolved.length, 0);
  const duplicate = rule("decode", 11, r.args[0]);
  const repeated = snapshot([r, duplicate], [arity(r), arity(duplicate)]);
  const uncertain = compareReports(repeated, snapshot([r, duplicate], []));
  assert.equal(uncertain.resolved.length, 0);
  assert.equal(uncertain.ambiguous.length, 2);
});

test("старый отчёт показывает предварительное совпадение без доказательства исправления", () => {
  const r = rule("decode", 10), shifted = rule("decode", 30), repaired = rule("decode", 60, true);
  const {comparisonIndex: removed, ...before} = snapshot([r], [arity(r)]);
  const after = snapshot([shifted], [arity(shifted, location(6, "shared.tsp"))]);
  const comparison = compareReports(before, after);
  assert.deepEqual(comparison.retained, [{before:0, after:0}]);
  assert.deepEqual(comparison.limitations, ["legacy-report"]);
  assert.deepEqual(compareReports(before, snapshot([repaired], [])).notRechecked, [{before:0, reason:"legacy-report"}]);
});

test("старый strong учитывает только явно проведённые тогда этапы в той же области", () => {
  const r = rule("decode", 10);
  const options = {stage:"strong", extras:{strong:true}, statuses:{changes:"evaluated", feasibility:"evaluated"}} as const;
  const {comparisonIndex: removed, ...before} = snapshot([r], [], options);
  const diagnostics: Diagnostic[] = [
    {code:"changes.unknown", severity:"warning", operation:"decode", path:"new.field", message:"Поле не проверено"},
    {code:"feasibility.impossible", severity:"warning", operation:"decode", value:"Failure", message:"Исход исключён"},
  ];
  const after = snapshot([r], diagnostics, options);
  assert.deepEqual(compareReports(before, after).introduced, [{after:0}, {after:1}]);
  const notChecked = [{after:0, reason:"not-previously-checked"}, {after:1, reason:"not-previously-checked"}];
  assert.deepEqual(compareReports(before, {...after, entries:["other.tsp"]}).notRechecked, notChecked);
  delete before.summary!.verification.checks.changes;
  delete before.summary!.verification.checks.feasibility;
  const delta = compareReports(json(before), json(after));
  assert.deepEqual(delta.introduced, []);
  assert.deepEqual(delta.notRechecked, notChecked);
});

test("неполный отчёт, дублированная обёртка и неверный индекс отклоняются", () => {
  const r = rule("decode", 10), report = snapshot([r], [arity(r)]);
  assert.throws(() => compareReports({ok:true, diagnostics:[]}, report), /Исходный отчёт/);
  const contract = {id:"contracts", ok:false, report};
  assert.throws(() => compareReports(report, {ok:false, results:[contract, contract]}), /несколько результатов contracts/);
  assert.throws(() => compareReports(report, {...report, comparisonIndex:{...report.comparisonIndex, version:2}}), /comparisonIndex.version/);
  const damaged = {...report, comparisonIndex:{...report.comparisonIndex, diagnosticChecks:[[100, "check"]]}};
  assert.throws(() => compareReports(report, damaged), /comparisonIndex.diagnosticChecks/);
  let read = false;
  const accessor = {...report, get diagnostics() { read = true; return []; }};
  assert.throws(() => compareReports(report, accessor), /diagnostics/);
  assert.equal(read, false);
});

test("в точечном отчёте индекс ограничен выбранными правилами и проверенным контекстом", () => {
  const selected = rule("decode", 10), dependency = rule("shared", 11), other = rule("encode", 12);
  const scope = {partial:true, scope:{kind:"rule", operation:"decode", rule:selected.id}, selectedRules:[selected.id],
    dependencies:{rules:[dependency.id], operations:[dependency.owner], protocols:[]}, dependencyErrors:[]} as const;
  const report = snapshot([selected, dependency, other], [arity(selected)], {scope});
  assert.deepEqual(report.comparisonIndex?.rules.map(rule => rule[0]), [selected.id, dependency.id]);
  assert.equal(report.comparisonIndex?.targets.length, 2);
});

test("локальный предел не скрывает снятые или новые ошибки в другой операции", () => {
  const decode = rule("decode", 10), encode = rule("encode", 11), large = rule("large", 12);
  const limit = {...arity(large), code:"condition.limit", conditionLimit:{kind:"nodes" as const,
    path:"$", threshold:10, observed:10}};
  const before = snapshot([decode, encode, large], [limit, arity(decode)]);
  const after = snapshot([decode, encode, large], [limit, arity(encode)]);
  const delta = compareReports(json(before), json(after));
  assert.deepEqual(delta.retained, [{before:0, after:0}]);
  assert.deepEqual(delta.resolved, [{before:1}]);
  assert.deepEqual(delta.introduced, [{after:1}]);
  const nowChecked = snapshot([decode, encode, large], [arity(large)]);
  assert.deepEqual(compareReports(before, nowChecked).notRechecked.filter(row => row.after !== undefined),
    [{after:0, reason:"not-previously-checked"}]);
});

function changesSnapshot(rows: ChangesResult[], diagnostics: Diagnostic[], compact: boolean, baseFields = 1, aType = "First") {
  const collector = collectChanges(compact);
  const operations = Map.groupBy(rows, row => row.operation);
  const declarations: Rule[] = [];
  for (const [operation, entries] of operations) {
    declarations.push({...rule(operation, 1), id:operation + "@snapshot:main.tsp:1:1",
      kind:"snapshot", args:[operation === "A" ? aType : "Second"]});
    const publish = collector.operation(operation);
    for (const [branch, results] of Map.groupBy(entries, row => row.branch)) {
      publish(branch, results, baseFields);
    }
  }
  const changes: ChangesReport = {status:"evaluated", reason:"snapshot-conditions", diagnostics, ...collector.finish(),
    totals:{operations:operations.size, snapshots:operations.size, branches:rows.length, fields:rows.length,
      excludedBranches:0, limitedOperations:0, preserved:0, allowed:0, unknown:0}};
  return snapshot(declarations, diagnostics, {stage:"changes", owners:["A", "B"], extras:{changes}});
}

test("изменение снимка подтверждается для того же поля во всех прежних ветвях", () => {
  const issue: Diagnostic = {code:"changes.unknown", severity:"warning", operation:"A", path:"new.name", source:location(1),
    reason:"no-preservation-proof", message:"Не установлена сохранность поля new.name"};
  const unknown: ChangesResult = {operation:"A", oldPath:"old.name", newPath:"new.name", optional:false,
    branch:{outcome:"void", guards:[]}, status:"unknown", reason:"no-preservation-proof", basis:[]};
  const known = {...unknown, status:"preserved", reason:"equality"} as const;
  const other = {...known, operation:"B"};
  const run = changesSnapshot;
  const before = run([unknown, other], [issue], false);
  assert.deepEqual(compareReports(before, run([known, other], [], true)).resolved, [{before:0}]);
  assert.deepEqual(compareReports(before, run([known, other], [], true, 1, "Different")).notRechecked,
    [{before:0, reason:"analysis-incomplete"}]);
  for (const rows of [[other], [unknown, other], [{...known, branch:{outcome:"Error", guards:[]}}, other]]) {
    assert.deepEqual(compareReports(before, run(rows, [], true)).notRechecked, [{before:0, reason:"analysis-incomplete"}]);
  }
  assert.deepEqual(compareReports(run([unknown, other], [], true), before).notRechecked,
    [{after:0, reason:"not-previously-checked"}]);
});

test("дополнительное поле считается проверенным, когда доказано в каждом профиле", () => {
  const active = {outcome:"void", guards:[{path:"arg.enabled", value:true}]};
  const inactive = {outcome:"void", guards:[{path:"arg.enabled", value:false}]};
  const counter: ChangesResult = {operation:"A", oldPath:"old.data.counter", newPath:"new.data.counter", optional:false,
    branch:active, status:"allowed", reason:"explicit-write-or-exclusion", basis:[]};
  const entry: ChangesResult = {...counter, oldPath:"old.data.entry", newPath:"new.data.entry",
    status:"unknown", reason:"no-preservation-proof"};
  const fixed: ChangesResult = {...entry, status:"preserved", reason:"equality"};
  const otherCounter = {...counter, branch:inactive};
  const issue: Diagnostic = {code:"changes.unknown", severity:"warning", operation:"A", path:entry.newPath, source:location(1),
    reason:"no-preservation-proof", message:"Не установлена сохранность поля " + entry.newPath};
  const before = changesSnapshot([counter, entry, otherCounter], [issue], false);
  for (const rows of [[counter, fixed, otherCounter], [counter, fixed, otherCounter, {...fixed, branch:inactive, optional:true}],
    [counter, fixed, otherCounter, {...entry, branch:inactive}]]) {
    const detailed = changesSnapshot(rows, [], false), compact = changesSnapshot(rows, [], true);
    assert.deepEqual(detailed.comparisonIndex?.subgoals, compact.comparisonIndex?.subgoals);
    const count = rows.length === 4 && rows[3].status === "preserved" ? 1 : 0;
    assert.equal(compareReports(before, detailed).resolved.length, count);
    assert.equal(compareReports(before, compact).resolved.length, count);
  }
});

test("выполнимость перепроверяется для того же исхода, даже при неполной оценке других исходов", () => {
  const issue: Diagnostic = {code:"feasibility.impossible", severity:"warning", operation:"A", value:"Failed",
    source:location(1), message:"Постусловия A исключают Failed"};
  const run = (diagnostics: Diagnostic[], results: NonNullable<Extract<ValidationReport["feasibility"], {results: unknown}>>["results"]) =>
    snapshot([], diagnostics, {stage:"feasibility", owners:["A", "B"], extras:{feasibility:{status:"partial",
      reason:"unresolved-outcomes", total:results.length, possible:0, impossible:0, unknown:0, diagnostics, results}}});
  const b = {operation:"B", outcome:"void", error:false, status:"unknown", reason:"no-witness"} as const;
  const a = {operation:"A", outcome:"Failed", error:true, status:"possible", reason:"witness"} as const;
  const before = run([issue], [{...a, status:"impossible", reason:"postcondition-excludes-outcome"}, b]);
  assert.deepEqual(compareReports(before, run([], [a, b])).resolved, [{before:0}]);
  assert.deepEqual(compareReports(before, run([], [b])).notRechecked, [{before:0, reason:"analysis-incomplete"}]);
  assert.deepEqual(compareReports(run([], [b]), before).notRechecked, [{after:0, reason:"not-previously-checked"}]);
});

test("сдвиг строк не меняет нарушение сценария, замена вызова и ранний отказ не доказывают исправление", async t => {
  const root = await mkdtemp(join(tmpdir(), "contracts-compare-gherkin-"));
  t.after(() => rm(root, {recursive:true, force:true}));
  const tsp = join(root, "main.tsp"), feature = join(root, "example.feature");
  const spec = `import "@spec-validation/contracts";
    @Spec.requires(#{path: "arg.ok"}) op check(ok: boolean): void;
    op other(): void;`;
  const gherkin = (call: string, end = "item имеет тип void", prefix = "") => `# language: ru\n${prefix}Функция: Проверка
  Сценарий: Проверить вход
    Когда вызываю ${call} как item
    Тогда ${end}\n`;
  await writeFile(tsp, spec);
  await writeFile(feature, gherkin("check(ok=false)"));
  const run = async () => json(await runValidation({root, stage:"scenarios"}));
  const broken = await run();
  const diagnostic = broken.diagnostics.findIndex(item => item.code === "PRECONDITION_FAILED");
  assert.ok(diagnostic >= 0);
  await writeFile(tsp, "\n\n" + spec);
  await writeFile(feature, gherkin("check(ok=false)", undefined, "\n\n"));
  assert.ok(compareReports(broken, await run()).retained.some(item => item.before === diagnostic));
  for (const [call, end] of [["other()", "item имеет тип void"], ["check(ok=false)", "нарушение PRECONDITION_FAILED"]]) {
    await writeFile(feature, gherkin(call, end));
    assert.ok(compareReports(broken, await run()).notRechecked.some(item => item.before === diagnostic));
  }
  await writeFile(feature, gherkin("check(ok=true)"));
  assert.ok(compareReports(broken, await run()).resolved.some(item => item.before === diagnostic));

  const twoCalls = gherkin("check(ok=true)").replace(/\n$/, "\n    Когда вызываю check(ok=false) как second\n    Тогда second имеет тип void\n");
  await writeFile(feature, twoCalls);
  const both = await run();
  assert.equal(both.diagnostics.some(item => item.code === "PRECONDITION_FAILED"), true);
  await writeFile(feature, gherkin("check(ok=true)"));
  const removed = compareReports(both, await run());
  assert.equal(removed.resolved.length, 0);
  assert.ok(removed.notRechecked.some(item => item.before !== undefined && both.diagnostics[item.before].code === "PRECONDITION_FAILED"));
});

test("сдвиг координат анонимного возвращаемого типа не считается новой ошибкой пути", async t => {
  const root = await mkdtemp(join(tmpdir(), "contracts-compare-anonymous-"));
  t.after(() => rm(root, {recursive:true, force:true}));
  const source = `import "@spec-validation/contracts";
    @Spec.ensures(#{exists: #{path: "result.absent"}}) op read(): {id:string};`;
  const file = join(root, "main.tsp");
  await writeFile(file, source);
  const before = await runValidation({root, stage:"check"});
  assert.ok(before.diagnostics.some(item => item.code === "condition.path"));
  await writeFile(file, "\n" + source);
  const diff = compareReports(before, await runValidation({root, stage:"check"}));
  assert.equal(diff.introduced.length, 0);
  assert.equal(diff.resolved.length, 0);
  assert.ok(diff.ambiguous.length > 0);
});

test("ошибка предка скрывает вложенный фрагмент в обоих направлениях, оставляя соседние ветви проверенными", () => {
  const decode = rule("decode", 10), moved = rule("decode", 11, true);
  const before = snapshot([decode], [arity(decode, location(2), "$.and[0]")]);
  const after = snapshot([moved], [arity(moved, location(3), "$.and[0].eq[0]"), arity(moved, location(4), "$.and[1]")]);
  const opened = compareReports(before, after);
  assert.deepEqual(opened.resolved, [{before:0}]);
  assert.deepEqual(opened.notRechecked, [{after:0, reason:"not-previously-checked"}]);
  assert.deepEqual(opened.introduced, [{after:1}]);
  const closed = compareReports(after, before);
  assert.deepEqual(closed.notRechecked, [{before:0, reason:"analysis-incomplete"}]);
  assert.deepEqual(closed.resolved, [{before:1}]);
});

test("проверка типа оператора зависит от диагностики операнда, но не от соседнего поддерева", async t => {
  const root = await mkdtemp(join(tmpdir(), "contracts-compare-operands-"));
  t.after(() => rm(root, {recursive:true, force:true}));
  const file = join(root, "main.tsp");
  const source = `import "@spec-validation/contracts";
    @Spec.ensures(#{gt: #[#{add: #[1, 2]}, "x"]}) op compare(): void;`;
  await writeFile(file, source);
  const before = json(await runValidation({root, stage:"check"}));
  const typeError = before.diagnostics.findIndex(({code}) => code === "condition.type");
  assert.ok(typeError >= 0);
  await writeFile(file, source.replace("1, 2", "1, 2, 3"));
  const after = json(await runValidation({root, stage:"check"}));
  assert.ok(after.diagnostics.some(({code}) => code === "condition.arity"));
  const blocked = compareReports(before, after);
  assert.ok(blocked.notRechecked.some(item => item.before === typeError && item.reason === "analysis-incomplete"));
  const restored = compareReports(after, before);
  assert.ok(restored.notRechecked.some(item => item.after === typeError && item.reason === "not-previously-checked"));

  const r = rule("compare", 10);
  const type = {...arity(r, location(2), "$.and[0]"), code:"condition.type"};
  const sibling = arity(r, location(3), "$.and[1].gt[0]");
  assert.deepEqual(compareReports(snapshot([r], [type]), snapshot([r], [sibling])).resolved, [{before:0}]);
});

test("начальный снимок сопоставляется с тем же вызовом, даже если сохранён перед ним", () => {
  const file = "snapshot.feature", r = rule("edit", 10);
  const initial = {action:"snapshot", initial:true, alias:"call", value:{}, source:location(3, file)} as const;
  const call = {action:"call", alias:"call", op:"edit", parameters:[], source:location(4, file)} as const;
  const issue: Diagnostic = {code:"UNRELATED_SNAPSHOT", severity:"error", message:"Снимок не объявлен у edit",
    scenario:file + ":2", source:initial.source};
  const run = (broken: boolean, withSnapshot: boolean) => snapshot([r], broken ? [issue] : [], {
    stage:"scenarios", statuses:{scenarios:"evaluated"}, extras:{scenarios:[{id:file + ":2", name:"Наблюдение",
      source:location(2, file), status:broken ? "invalid" : "passed", steps:withSnapshot ? [initial, {...call, parameters:[]}] : [{...call, parameters:[]}],
      hits:{operations:broken ? [] : ["edit"], outcomes:[], transitions:[], states:[], calls:[], flows:[], conditions:[], branches:[]}}]},
  });
  const before = run(true, true);
  assert.deepEqual(compareReports(before, run(false, true)).resolved, [{before:0}]);
  assert.deepEqual(compareReports(before, run(false, false)).notRechecked, [{before:0, reason:"analysis-incomplete"}]);
});

test("явные пороги strong совпадают с теми же порогами по умолчанию", () => {
  const run = (thresholds: NonNullable<ComparisonContext["settings"]>["thresholds"]) => snapshot([], [],
    {stage:"strong", extras:{strong:true}, context:{settings:{thresholds, mutations:{}}}}).comparisonIndex?.settings;
  assert.deepEqual(run({operations:100, conditions:100, sensitivity:100, mutations:100}), run({}));
});
