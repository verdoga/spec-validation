#!/usr/bin/env node
import { writeSync } from "node:fs";
import { parseArgs } from "node:util";
import { InputError, runValidation, mutationKinds, parseComputeLimits, vocabulary } from "./index.mjs";
import { readReportBridge, renderReport } from "./cli-report.mjs";
import { comparisonCommand, printComparison, type ComparisonCommand } from "./compare-cli.mjs";
import { parseFixtureFlags } from "./fixture-cli.mjs";
import { parseTimeouts, phaseLimits, runTimed, timeoutPhases } from "./timeouts.mjs";

import type { ValidationOptions, ReportFormat } from "./index.mjs";
import { skipCatalog, skipListing } from "./skip-plan.mjs";
import { analysisStages, isGraphStage } from "./stages.mjs";
import { progressPrefix, progressText, ValidationInterrupted, type ValidationProgress } from "./validation-progress.mjs";

const inputs = { none: "только TypeSpec", required: "TypeSpec и Gherkin", optional: "TypeSpec, Gherkin по наличию" };
const listing = analysisStages.map(row => row.id.padEnd(16) + row.description +
  " (" + (row.typespec ? inputs[row.features] : "только Gherkin") + ")" +
  "\n  " + row.example).join("\n");

const help = `spec-contracts --root DIR [--prepared FILE] [--stage STAGE | --strong] [--skip NAME]
               [--entry PATTERN] [--feature PATTERN | --spec-only] [--fixture NAME=FILE]
               [--require-formalization] [--target NAME] [--depth N] [--exploration-budget N]
               [--mutation-kind KIND] [--mutation-budget N]
               [--threshold METRIC=PERCENT] [--limit NAME=INTEGER] [--timeout NAME=SECONDS] [--graphs] [--format text|json]
spec-contracts --root DIR [--prepared FILE] [--entry PATTERN]
               [--operation NAME [--state NAME [--outcome NAME]]] [--rule ID]
               [--limit NAME=INTEGER] [--timeout NAME=SECONDS] [--format text|json]
spec-contracts --root DIR --prepare FILE [--entry PATTERN] [--stage check|compile] [--require-formalization]
               [--limit NAME=INTEGER] [--timeout NAME=SECONDS] [--graphs] [--format text|json]
spec-contracts --root DIR --clear-cache FILE [--timeout NAME=SECONDS] [--format text|json]
spec-contracts --compare BEFORE AFTER [--format text|json]  сравнение сохранённых JSON-отчётов
spec-contracts --vocabulary [--format text|json]  словарь шагов Gherkin

spec-contracts --list-stages [--format text|json]  список режимов с примерами
spec-contracts --list-skips [--format text|json]  что можно отключить и какие проверки от этого зависят

По умолчанию включены все проверки, strong и требование формализации операций.
--strong и --stage strong явно выбирают этот режим. Предупреждения и пробелы блокируют проверку.
--skip NAME отключает проверку в полном запуске. Для нескольких проверок повторите --skip.
--skip strong или --stage all выбирает обычный режим без обязательной формализации.
--skip require-formalization сохраняет подсчёт формализации без требования на каждую операцию.
--skip gherkin исключает чтение сценариев. --skip scenarios оставляет только их разбор.
--stage NAME выбирает отдельный этап. Сочетать его с --skip можно только для strong и all.
--prepare создаёт новый файл кеша с проверенной моделью и тремя графами на этапе check.
На этапе compile этот режим сохраняет модель и структурный граф после компиляции.
Для --require-formalization и --limit при подготовке выберите этап check.
--prepared использует сохранённую модель без повторной компиляции. Логическая проверка
запускается при точечном запросе, других вычислительных лимитах или кеше этапа compile.
Повторите исходный выбор --entry. Сценарии и их фикстуры читаются заново. Этап gherkin не использует кеш.
--clear-cache удаляет только указанный кеш проекта. Пути кеша задаются от текущего каталога.
--compare читает два отчёта от текущего каталога. Для сравнения достаточно файлов отчётов.
Успешное сравнение завершается кодом 0 независимо от ошибок в отчётах.
--operation, --state, --outcome и --rule выбирают область точечной проверки на этапе check.
Для --state укажите --operation. Для --outcome добавьте --state. --rule можно сочетать с --operation.
--limit задаёт вычислительный предел логической проверки. Повторяйте для разных имён.
Лимиты — condition-nodes, condition-work, condition-depth, outcome-work. В strong их можно повышать.
--target выбирает цель анализа влияния, можно повторять для разных имён.
Большой отчёт impact содержит общий граф зависимостей. Для подробностей укажите --target.
--spec-only отключает Gherkin на этапах с необязательными сценариями, кроме strong.
--require-formalization требует поведенческое правило или обоснованное исключение для каждой операции.
Для --target, фильтров мутаций, явных бюджетов, глубины или порогов ниже 100%
выберите --skip strong, --stage all или подходящий отдельный этап.
--depth и --exploration-budget задают глубину и число попыток поиска.
--entry, --feature и --threshold можно повторять. Маски задаются от корня проекта.
--fixture NAME=FILE связывает имя в шаге Gherkin с JSON-файлом от корня проекта.
Для разных имён повторите --fixture.
--mutation-kind можно повторять, по умолчанию проверяются все виды
${mutationKinds.join(", ")}.
--mutation-budget ограничивает число повторов для mutations (в обычном режиме 1000).
--threshold mutations=90 требует обнаружения не менее 90% выбранных мутаций.
--timeout NAME=SECONDS задаёт для фазы целое число секунд от 0 до 2147483.
Повторяйте для разных имён. По умолчанию и при 0 таймер отключён.
Фазы — ${timeoutPhases.join(", ")}.
Псевдонимы фаз — gherkin и coverage для scenarios, reachability и counterexamples
для exploration, structural, data и behavior для graphs. Общий лимит — минимум положительных.
--graphs добавляет графы к отчёту JSON. Машинный вывод — --format json.
Коды выхода 0 — успех, 1 — нарушение, 2 — неверные аргументы или пути.\n\n${listing}`;

type Command =
  | {kind: "help"}
  | {kind: "catalog"; format: ReportFormat}
  | {kind: "skips"; format: ReportFormat}
  | {kind: "dictionary"; format: ReportFormat}
  | ({kind: "compare"} & ComparisonCommand)
  | {kind: "validate"; format: ReportFormat; options: ValidationOptions};

function argumentsOfCommand(argv: readonly string[]) {
  const str = {type: "string"} as const;
  const many = {...str, multiple: true} as const;
  // Отрицательный числовой литерал может быть исходом TypeSpec.
  const args: string[] = [];
  for (const arg of argv) {
    if (args.at(-1) === "--outcome" && /^-(?:\d+|\d*\.\d+)$/.test(arg)) {
      args[args.length - 1] = "--outcome=" + arg;
    } else args.push(arg);
  }
  try {
    return parseArgs({args, options: {
      root: many, stage: many, skip: many, format: str, entry: many, feature: many, fixture: many, threshold: many, timeout: many,
      prepare: many, prepared: many, "clear-cache": many, operation: many, state: many, outcome: many, rule: many, limit: many,
      strong: {type:"boolean"}, "spec-only":{type:"boolean"}, "require-formalization":{type:"boolean"},
      target: many, depth: many, "exploration-budget": many,
      list: {type:"boolean"}, "list-stages": {type:"boolean"}, "list-skips": {type:"boolean"},
      "mutation-kind": many, "mutation-budget": many,
      graphs: {type: "boolean"}, vocabulary: {type: "boolean"}, help: {type: "boolean", short: "h"},
    }});
  } catch (e) { throw new InputError(e instanceof Error ? e.message : String(e)); }
}

function parse(args: readonly string[]): Command {
  const comparison = comparisonCommand(args);
  if (comparison) return {kind:"compare", ...comparison};
  const {values} = argumentsOfCommand(args);
  if (values.help) return {kind: "help"};
  const {entry: entries, feature: features, graphs} = values;
  function single(name: "prepare" | "prepared" | "clear-cache" | "root" | "stage" | "operation" | "state" | "outcome" | "rule") {
    const list = values[name];
    if (list && list.length > 1) throw new InputError("Задайте --" + name + " только один раз");
    return list?.[0];
  }
  const prepare = single("prepare"), prepared = single("prepared"), clearCache = single("clear-cache");
  const cache = prepare !== undefined || prepared !== undefined || clearCache !== undefined;
  const root = cache ? single("root") : values.root?.at(-1);
  const stage = single("stage");
  const format = values.format ?? (stage === "graphs" || isGraphStage(stage) || graphs ? "json" : "text");
  if (format !== "text" && format !== "json") throw new InputError("Допустимы --format text и json");
  if (values.list || values["list-stages"]) {
    if (Object.keys(values).some(key => !["format","list","list-stages"].includes(key))) {
      throw new InputError("Со списком режимов можно указать только --format");
    }
    return {kind:"catalog", format};
  }
  if (values["list-skips"]) {
    if (Object.keys(values).some(key => !["format","list-skips"].includes(key))) {
      throw new InputError("С --list-skips можно указать только --format");
    }
    return {kind:"skips", format};
  }
  if (values.vocabulary) {
    if (Object.keys(values).some(key => !["format","vocabulary"].includes(key))) {
      throw new InputError("Со словарём можно указать только --format");
    }
    return {kind:"dictionary", format};
  }
  const thresholds: Record<string, number> = Object.create(null);
  for (const entry of values.threshold ?? []) {
    const match = /^([a-zA-Z]+)=(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)$/.exec(entry);
    if (!match || Object.hasOwn(thresholds, match[1])) throw new InputError("Неверный или повторный порог " + entry);
    thresholds[match[1]] = Number(match[2]);
  }
  function integer(name: "depth" | "exploration-budget" | "mutation-budget") {
    const list = values[name];
    if (!list) return;
    if (list.length !== 1 || !/^\d+$/.test(list[0])) {
      throw new InputError("Задайте --"+name+" один раз целым неотрицательным числом");
    }
    return Number(list[0]);
  }
  const options: ValidationOptions = {root, stage, entries, features, graphs, prepare, prepared, clearCache, skip:values.skip,
    fixtures:parseFixtureFlags(values.fixture), fixtureRoot:readReportBridge()?.fixtureRoot,
    operation:single("operation"), state:single("state"), outcome:single("outcome"), rule:single("rule"),
    limits:parseComputeLimits(values.limit),
    thresholds:values.threshold ? thresholds : undefined,
    timeouts:parseTimeouts(values.timeout), requireFormalization:values["require-formalization"],
    strong:values.strong, specOnly:values["spec-only"], targets:values.target, depth:integer("depth"),
    explorationBudget:integer("exploration-budget"),
    mutationKinds:values["mutation-kind"], mutationBudget:integer("mutation-budget")};
  return {kind:"validate", format, options};
}

// Внутренний канал общего CLI для определения фазы при остановке всего процесса.
const phase = process.env.SPEC_VALIDATION_PHASE_PROGRESS === "1"
  ? (name: string) => writeProgress("SPEC_VALIDATION_PHASE=" + name + "\n") : undefined;
const checkpoints = process.env.SPEC_VALIDATION_CHECKPOINTS === "1";
let progressOutput = true;
let last: ValidationProgress | undefined;
function writeProgress(line: string) {
  if (!progressOutput) return;
  try {
    writeSync(2, line);
  } catch {
    // Потеря канала наблюдения не прерывает проверку и не сбрасывает отметку.
    progressOutput = false;
  }
}
function progress(snapshot: ValidationProgress) {
  last = snapshot;
  if (checkpoints && progressOutput) writeProgress(progressPrefix + JSON.stringify(snapshot) + "\n");
}
const args = process.argv.slice(2);
let json = args.includes("--format=json") || args.some((a,i) => a === "--format" && args[i+1] === "json");
let writing = false;
try {
  const command = parse(args);
  if (command.kind === "help") console.log(help);
  else if (command.kind === "catalog") console.log(command.format === "json" ? JSON.stringify(analysisStages) : listing);
  else if (command.kind === "skips") console.log(command.format === "json" ? JSON.stringify(skipCatalog) : skipListing);
  else if (command.kind === "compare") await printComparison(command);
  else if (command.kind === "dictionary") {
    if (command.format === "json") console.log(JSON.stringify(vocabulary));
    else for (const step of vocabulary) {
      console.log([step.ru, step.en, step.relation, ""].join("\n"));
    }
  }
  else {
    const {format, options} = command;
    json = format === "json";
    const limits = phaseLimits(options);
    const report = limits || options.prepare ? await runTimed(options, limits, format, phase, progress) :
      await runValidation(options, {phase, progress});
    if (!("rendered" in report)) {
      phase?.("report");
      progress({phase:"report"});
      writing = json;
      await renderReport(report, format);
    }
    process.exitCode = report.ok ? 0 : 1;
  }
} catch (error) {
  const usage = error instanceof InputError;
  const message = error instanceof Error && error.message || String(error);
  const started = error instanceof Error && "writing" in error && error.writing;
  const progress = usage ? undefined : error instanceof ValidationInterrupted ? error.progress : last;
  if (json && !writing && !started) console.log(JSON.stringify({
    ok: false, error: message,
    diagnostics: [{code: usage ? "INPUT" : "FAILURE", message, severity: "error"}],
    ...(progress && {progress}),
  }));
  else console.error(progress ? message + "\n" + progressText(progress) : message);
  process.exitCode = usage ? 2 : 1;
}
