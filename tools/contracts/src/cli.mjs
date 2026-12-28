#!/usr/bin/env node
import { parseArgs } from "node:util";
import { InputError, runValidation, mutationKinds, vocabulary } from "./index.mjs";
import { writeJsonReport } from "./json-report.mjs";

import { analysisStages, graphStages } from "./stages.mjs";

const inputs = { none: "только TypeSpec", required: "TypeSpec и Gherkin", optional: "TypeSpec, Gherkin по наличию" };
const listing = analysisStages.map(row => row.id.padEnd(16) + row.description +
  " (" + (row.typespec ? inputs[row.features] : "только Gherkin") + ")" +
  "\n  " + row.example).join("\n");

const help = `spec-contracts --root DIR [--stage STAGE | --strong] [--entry PATTERN] [--feature PATTERN | --spec-only]
               [--require-formalization] [--target NAME] [--depth N] [--exploration-budget N]
               [--mutation-kind KIND] [--mutation-budget N]
               [--threshold METRIC=PERCENT] [--graphs] [--format text|json]
spec-contracts --vocabulary [--format text|json]  словарь шагов Gherkin

spec-contracts --list-stages [--format text|json]  список режимов с примерами
По умолчанию запускается all. В режиме strong предупреждения и пробелы блокируют проверку.
--target выбирает цель анализа влияния, можно повторять для разных имён.
Большой отчёт impact содержит общий граф зависимостей. Для подробностей укажите --target.
--spec-only отключает Gherkin на этапах с необязательными сценариями, кроме strong.
--require-formalization требует поведенческое правило или обоснованное исключение для каждой операции.
--depth и --exploration-budget задают глубину и число попыток поиска.
--entry, --feature и --threshold можно повторять. Маски задаются от корня проекта.
--mutation-kind можно повторять, по умолчанию проверяются все виды
${mutationKinds.join(", ")}.
--mutation-budget ограничивает число повторов для mutations (по умолчанию 1000).
--threshold mutations=90 требует обнаружения не менее 90% выбранных мутаций.
--graphs добавляет графы к отчёту JSON. Машинный вывод — --format json.
Коды выхода 0 — успех, 1 — нарушение, 2 — неверные аргументы или пути.\n\n${listing}`;

function parse() {
  const str = {type: "string"};
  const many = {...str, multiple: true};
  let values;
  try {
    ({values} = parseArgs({options: {
      root: str, stage: str, format: str, entry: many, feature: many, threshold: many,
      strong: {type:"boolean"}, "spec-only":{type:"boolean"}, "require-formalization":{type:"boolean"},
      target: many, depth: many, "exploration-budget": many,
      list: {type:"boolean"}, "list-stages": {type:"boolean"},
      "mutation-kind": many, "mutation-budget": many,
      graphs: {type: "boolean"}, vocabulary: {type: "boolean"}, help: {type: "boolean", short: "h"},
    }}));
  } catch (e) { throw new InputError(e.message); }
  if (values.help) return {help: true};
  const {root, stage, entry: entries, feature: features, graphs} = values;
  const format = values.format ?? (stage === "graphs" || graphStages.includes(stage) || graphs ? "json" : "text");
  if (!["text","json"].includes(format)) throw new InputError("Допустимы --format text и json");
  if (values.list || values["list-stages"]) {
    if (Object.keys(values).some(key => !["format","list","list-stages"].includes(key))) {
      throw new InputError("Со списком режимов можно указать только --format");
    }
    return {catalog:true, format};
  }
  if (values.vocabulary) {
    if (Object.keys(values).some(key => !["format","vocabulary"].includes(key))) {
      throw new InputError("Со словарём можно указать только --format");
    }
    return {dictionary: true, format};
  }
  const thresholds = Object.create(null);
  for (const entry of values.threshold ?? []) {
    const match = /^([a-zA-Z]+)=(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)$/.exec(entry);
    if (!match || Object.hasOwn(thresholds, match[1])) throw new InputError("Неверный или повторный порог " + entry);
    thresholds[match[1]] = Number(match[2]);
  }
  function integer(name) {
    const list = values[name];
    if (!list) return;
    if (list.length !== 1 || !/^\d+$/.test(list[0])) {
      throw new InputError("Задайте --"+name+" один раз целым неотрицательным числом");
    }
    return Number(list[0]);
  }
  return {format, options: {root, stage, entries, features, graphs, thresholds,
    requireFormalization:values["require-formalization"],
    strong:values.strong, specOnly:values["spec-only"], targets:values.target, depth:integer("depth"),
    explorationBudget:integer("exploration-budget"),
    mutationKinds:values["mutation-kind"], mutationBudget:integer("mutation-budget")}};
}

function mutationReport(report, details) {
  const rate = value => value.percent === null ? "без оценки" : value.percent.toFixed(2) + "%";
  const summary = value => value.detected + "/" + value.total + " (" + rate(value) + ")" +
    ", пропущено " + value.survived + ", без проверки " + value.untested + ", исключено " + value.skipped;
  console.log("Мутации (" + report.status + ") — обнаружено " + summary(report));
  const budget = report.budget === Number.MAX_SAFE_INTEGER ? ", без стандартной отсечки" : "/" + report.budget;
  console.log("  Повторов " + report.replays + budget + (report.truncated ? ", достигнут лимит" : ""));
  for (const [kind, value] of Object.entries(report.byKind)) {
    if (details || value.total || value.skipped) console.log("  " + kind + " — " + summary(value));
  }
  if (details) {
    for (const item of report.results) {
      if (item.status === "detected") continue;
      console.log("  " + [item.status, item.kind, item.rule, item.reason].filter(Boolean).join(" "));
    }
  }
}

function formalizationReport(report) {
  if (report.status !== "evaluated") return console.log("Формализация — " + report.reason);
  for (const [key, name] of [["operations", "операции"], ["models", "модели"], ["properties", "свойства"]]) {
    const { covered, total, percent, missing, exempt } = report[key];
    const rate = percent === null ? "нет требований" : percent.toFixed(2) + "%";
    console.log("Формализация, " + name + " — " + covered + "/" + total + " (" + rate +
      "), пропущено " + missing.length + ", исключено " + exempt.length);
    for (const { id, reason } of exempt.slice(0, 5)) console.log("  Исключение " + id + " — " + reason);
    for (const { id, source } of missing.slice(0, 5)) {
      const location = source ? [source.file, source.line, source.column].join(":") : "";
      console.log("  Нет правила " + id + " " + location);
    }
    if (missing.length > 5 || exempt.length > 5) console.log("  Все записи — --format json");
  }
}

function* diagnosticLines(diagnostics) {
  const groups = new Map();
  for (const [index, d] of diagnostics.entries()) {
    const {owner, source, message, severity, code} = d;
    const prefix = owner + " — ";
    const cause = owner && message.startsWith(prefix) ? message.slice(prefix.length) : undefined;
    const key = cause && source?.file && source.line && source.column
      ? JSON.stringify([severity, code, source.file, source.line, source.column, cause]) : index;
    if (!groups.has(key)) groups.set(key, {first:d, cause, owners:new Set(), unchecked:0});
    const group = groups.get(key);
    group.owners.add(owner);
    group.unchecked += d.uncheckedPaths?.length ?? 0;
  }
  for (const {first, cause, owners, unchecked} of groups.values()) {
    const {source, severity, code} = first;
    const place = source ? [source.file, source.line, source.column].filter(Boolean).join(":") : "";
    let message = owners.size > 1 ? cause + ". Специализаций " + owners.size + ", пример — " + first.owner : first.message;
    if (unchecked) message += ". Непроверенных путей " + unchecked;
    yield [severity, code, place, message].filter(Boolean).join(" ");
  }
}

function textReport(report) {
  const {ok, diagnostics, metrics, stage, coverage, scenarios, sensitivity} = report;
  console.log((ok ? "OK " : "FAIL ") + stage);
  if (metrics.operations !== undefined) {
    console.log("Операций " + metrics.operations + ", типов " + metrics.types + ", правил " + metrics.rules);
  }
  if (report.formalization) formalizationReport(report.formalization);
  const graphLine = (label, m) => console.log(label + " — узлов " + m.nodes + ", рёбер " + m.edges +
    ", ветвлений " + m.branches + ", циклических компонент " + m.cyclic + ", ранг " + m.rank);
  for (const kind of ["structural", "data", "behavior", "scenarios"]) {
    if (metrics[kind]) graphLine(kind, metrics[kind]);
  }
  for (const [name, m] of Object.entries(metrics.protocols ?? {})) graphLine("Протокол " + name, m);
  if (scenarios.length) console.log("Сценариев " + scenarios.length);
  for (const line of diagnosticLines(diagnostics)) console.error(line);
  if (coverage.status === "evaluated") {
    for (const [metric, value] of Object.entries(coverage)) {
      if (metric === "status") continue;
      const percent = value.percent === null ? "нет требований" : value.percent.toFixed(2) + "%";
      console.log(metric + " — " + value.covered + "/" + value.total + " (" + percent + ")");
      if (value.missing.length) console.log("  Пропущено — " + value.missing.join(", "));
    }
  } else console.log("Покрытие не оценивалось");
  if (sensitivity.status !== "not-evaluated") {
    console.log("Подмены состояний (" + sensitivity.status + ") — обнаружено " + sensitivity.detected + " из " + sensitivity.total +
      ", пропущено " + sensitivity.survived + ", без проверки " + sensitivity.untested);
  }
  if (report.mutations.results) mutationReport(report.mutations, stage === "mutations");
  for (const [name, summary] of Object.entries(designSummary)) {
    const data = report[name];
    if (!data) continue;
    const info = data.status === "not-evaluated" && !data.mode ? "" : " — " + summary(data);
    console.log(name + " (" + [data.status, data.reason].filter(Boolean).join(", ")+")"+info);
  }
  if (stage === "impact" && report.impact?.results) printImpact(report.impact);
  if (report.strong || ["boundaries","reachability","counterexamples"].includes(stage)) {
    printLimits("Ограничения анализа границ", report.boundaries?.unsupported);
    printLimits("Ограничения подбора значений", (report.reachability ?? report.counterexamples)?.sampleLimits);
  }
  const {lines, total} = detailLines(report, 20);
  for (const line of lines) console.log("  "+line);
  if (total > lines.length) console.log("  Ещё строк "+(total-lines.length)+", полный отчёт — --format json");
  if (report.strong || report.gherkin?.reason === "spec-only") {
    for (const key of ["gherkin","coverage","mutations","sensitivity"]) {
      if (report[key]?.reason) console.log(key+" — "+report[key].reason);
    }
  }
  if (report.graphs) console.log("Графы\n" + JSON.stringify(report.graphs));
}

function printImpact({results, mode}) {
  const limit = 20;
  let total = 0;
  for (const row of results) {
    if (total++ < limit) {
      if (row.counts) {
        console.log("  "+row.target+" → прямых операций "+row.counts.direct+
          ", косвенных "+row.counts.indirect+", сценариев "+row.counts.scenarios);
      } else {
        const ops = row.operations.slice(0, 10).join(", ") || "нет операций";
        const tail = row.operations.length > 10 ? ", ещё "+(row.operations.length-10) : "";
        console.log("  "+row.target+" → "+ops+tail);
      }
    }
    if (!row.chains) continue;
    for (let i=0; i<row.chains.length && total+i<limit; i++) {
      const c = row.chains[i];
      console.log("    "+c.caller+" — "+c.origin+" → "+c.parameter+" ("+c.observations.length+" наблюдений)");
    }
    total += row.chains.length;
  }
  if (total > limit) console.log("  Ещё строк "+(total-limit)+", полный отчёт — --format json");
  if (mode === "compact") console.log("  Общий граф доступен в JSON. Для отдельной цели используйте --target.");
}

function printLimits(title, items) {
  if (!items?.length) return;
  const max = 5;
  console.log("  "+title+" ("+items.length+")");
  for (const {operation,path,paths,rule,limit,reason,size,value} of items.slice(0,max)) {
    const details = [limit, reason];
    if (size !== undefined) details.push("размер "+size);
    if (value !== undefined) details.push("значение "+value);
    const focus = path ?? (paths?.length ? paths.slice(0,3).join(", ") : rule);
    console.log("    "+[operation,focus].filter(Boolean).join(" ")+" — "+details.filter(Boolean).join(", "));
  }
  if (items.length > max) console.log("    Ещё "+(items.length-max)+", полный отчёт — --format json");
}

function detailLines(report, limit) {
  const {stage, boundaries, termination, reachability, counterexamples, complexity, minimize} = report;
  const show = key => report.strong || key === stage;
  const lines = [];
  if (show("counterexamples")) for (const c of counterexamples?.results ?? []) {
    const path = c.steps.map(s => s.operation+"("+JSON.stringify(s.arguments)+")");
    lines.push(c.code+" — "+[c.initial,...path].join(" → "));
  }
  if (show("termination")) for (const p of Object.values(termination?.protocols ?? {})) {
    if (p.withoutExit.length) lines.push("Нет выхода — "+p.withoutExit.join(", "));
  }
  if (show("reachability")) for (const p of Object.values(reachability?.protocols ?? {})) {
    if (p.unknown.length) lines.push("Путь не подтверждён (unknown) — "+p.unknown.join(", "));
    if (p.unreachable.length) lines.push("Недостижимо — "+p.unreachable.join(", "));
  }
  if (show("complexity") && complexity?.articulations?.length) {
    lines.push("Точки сочленения — "+complexity.articulations.join(", "));
  }
  if (show("complexity")) for (const group of complexity?.cycles ?? []) {
    lines.push("Циклическая компонента — "+group.join(", "));
  }
  if (show("minimize") && minimize?.verified) {
    lines.push("Сохранить — "+minimize.kept.join(", "));
    if (minimize.removed.length) lines.push("Кандидаты на исключение — "+minimize.removed.join(", "));
  }
  const missing = show("boundaries") ? boundaries?.missing?.length ?? 0 : 0;
  const total = lines.length + missing;
  if (missing) for (const p of boundaries.points) {
    if (lines.length >= limit) break;
    if (!p.available || p.evidence.length) continue;
    const label = p.measure === "value" ? p.path : p.measure+"("+p.path+")";
    const place = [p.source?.file, p.source?.line, p.source?.column].filter(Boolean).join(":");
    const detail = [p.position, p.operator+" "+(p.threshold?.$integer ?? p.threshold), place].filter(Boolean).join(", ");
    lines.push("Без наблюдения — "+p.operation+" "+label+" = "+(p.value?.$integer ?? p.value)+" ("+detail+")");
  }
  return {lines:lines.slice(0,limit), total};
}

const designSummary = {
  impact: v => "обработано целей " + v.processed + "/" + v.total + ", формат " + v.mode +
    ", операций " + v.operations.length + ", сценариев " + v.scenarios.length,
  complexity: v => "вызовов " + v.calls + ", циклов " + v.cyclic + ", точек сочленения " + v.articulations.length,
  termination: v => "без выхода " + v.withoutExit + ", замкнутых циклов " + v.closedCycles,
  reachability: v => "подтверждено " + v.confirmed + "/" + v.total + ", неизвестно " + v.unknown,
  counterexamples: v => "примеров " + v.total,
  boundaries: v => "граничных точек " + v.covered + "/" + v.total,
  minimize: v => "оставить " + v.kept.length + "/" + v.total + ", проверено " + (v.verified ? "да" : "нет"),
};

// Внутренний обмен с Python CLI. Сводка содержит только данные для summary(),
// включая все диагностики. Полный JSON при запросе идёт отдельным потоком.
function pythonSummary(report) {
  const {ok, stage, strong, diagnostics, metrics, coverage, mutations, formalization} = report;
  const counts = data => Object.fromEntries(Object.entries(data)
    .filter(([, value]) => value === null || typeof value !== "object"));
  const brief = {ok, stage, strong, metrics: counts(metrics), coverage: counts(coverage),
    diagnostics:diagnostics.map(({severity, code, message, source, owner, uncheckedPaths}) =>
      ({severity, code, message, source, owner, uncheckedCount:uncheckedPaths?.length}))};
  for (const key of ["structural", "data", "behavior", "scenarios"]) {
    if (metrics[key]) brief.metrics[key] = counts(metrics[key]);
  }
  if (coverage.status === "evaluated") {
    for (const [key, data] of Object.entries(coverage)) {
      if (key !== "status") brief.coverage[key] = counts(data);
    }
  }
  for (const key of ["gherkin", "sensitivity", "mutations", "impact", "complexity", "termination",
    "reachability", "counterexamples", "boundaries", "minimize", "formalization"]) {
    if (report[key]) brief[key] = counts(report[key]);
  }
  if (report.minimize?.kept) brief.minimize.keptCount = report.minimize.kept.length;
  if (mutations.results) {
    brief.mutations.byKind = mutations.byKind;
    brief.mutations.results = [];
    if (stage === "mutations") for (const {status, kind, rule, reason} of mutations.results) {
      if (status !== "detected") brief.mutations.results.push({status, kind, rule, reason});
    }
  }
  if (formalization?.status === "evaluated") {
    for (const key of ["operations", "models", "properties"]) {
      const {missing, exempt} = formalization[key];
      brief.formalization[key] = {...counts(formalization[key]), missing:missing.slice(0,5),
        exempt:exempt.slice(0,5), missingCount:missing.length, exemptCount:exempt.length};
    }
  }
  return brief;
}

async function writeReport(report) {
  const bridge = process.env.SPEC_VALIDATION_PYTHON_BRIDGE;
  if (!bridge) return writeJsonReport(report, process.stdout);
  const {format, overrides} = JSON.parse(bridge);
  const summary = pythonSummary(report);
  if (format === "text") return writeJsonReport({...summary, graphs:report.graphs}, process.stdout);
  if (overrides?.length) report.overrides = overrides;
  console.log(JSON.stringify({summary}));
  return writeJsonReport(report, process.stdout);
}

const args = process.argv.slice(2);
let json = args.includes("--format=json") || args.some((a,i) => a === "--format" && args[i+1] === "json");
let writing = false;
try {
  const {help: requested, catalog, dictionary, options, format} = parse();
  if (requested) console.log(help);
  else if (catalog) console.log(format === "json" ? JSON.stringify(analysisStages) : listing);
  else if (dictionary) {
    if (format === "json") console.log(JSON.stringify(vocabulary));
    else for (const step of vocabulary) {
      console.log([step.ru, step.en, step.relation, ""].join("\n"));
    }
  }
  else {
    json = format === "json";
    const report = await runValidation(options);
    if (json) {
      writing = true;
      await writeReport(report);
    } else textReport(report);
    process.exitCode = report.ok ? 0 : 1;
  }
} catch (error) {
  const usage = error instanceof InputError;
  const message = error.message || String(error);
  if (json && !writing) console.log(JSON.stringify({
    ok: false, error: message,
    diagnostics: [{code: usage ? "INPUT" : "FAILURE", message, severity: "error"}],
  }));
  else console.error(message);
  process.exitCode = usage ? 2 : 1;
}
