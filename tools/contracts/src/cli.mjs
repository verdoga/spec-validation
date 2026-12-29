#!/usr/bin/env node
import { parseArgs } from "node:util";
import { InputError, runValidation, mutationKinds, vocabulary } from "./index.mjs";
import { renderReport } from "./cli-report.mjs";
import { parseTimeouts, phaseLimits, runTimed, timeoutPhases } from "./timeouts.mjs";

import { analysisStages, graphStages } from "./stages.mjs";

const inputs = { none: "только TypeSpec", required: "TypeSpec и Gherkin", optional: "TypeSpec, Gherkin по наличию" };
const listing = analysisStages.map(row => row.id.padEnd(16) + row.description +
  " (" + (row.typespec ? inputs[row.features] : "только Gherkin") + ")" +
  "\n  " + row.example).join("\n");

const help = `spec-contracts --root DIR [--prepared FILE] [--stage STAGE | --strong] [--entry PATTERN] [--feature PATTERN | --spec-only]
               [--require-formalization] [--target NAME] [--depth N] [--exploration-budget N]
               [--mutation-kind KIND] [--mutation-budget N]
               [--threshold METRIC=PERCENT] [--timeout NAME=SECONDS] [--graphs] [--format text|json]
spec-contracts --root DIR --prepare FILE [--entry PATTERN] [--stage check] [--require-formalization]
               [--timeout NAME=SECONDS] [--graphs] [--format text|json]
spec-contracts --root DIR --clear-cache FILE [--timeout NAME=SECONDS] [--format text|json]
spec-contracts --vocabulary [--format text|json]  словарь шагов Gherkin

spec-contracts --list-stages [--format text|json]  список режимов с примерами
По умолчанию запускается all. В режиме strong предупреждения и пробелы блокируют проверку.
--prepare создаёт новый файл кеша с проверенной моделью и тремя графами на этапе check.
--prepared использует сохранённую модель без повторной компиляции и проверки TypeSpec.
Повторите исходный выбор --entry. Сценарии читаются заново. Этап gherkin не использует кеш.
--clear-cache удаляет только указанный кеш проекта. Пути кеша задаются от текущего каталога.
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
--timeout NAME=SECONDS задаёт для фазы целое число секунд от 0 до 2147483.
Повторяйте для разных имён. По умолчанию и при 0 таймер отключён.
Фазы — ${timeoutPhases.join(", ")}.
Псевдонимы фаз — gherkin и coverage для scenarios, reachability и counterexamples
для exploration, structural, data и behavior для graphs. Общий лимит — минимум положительных.
--graphs добавляет графы к отчёту JSON. Машинный вывод — --format json.
Коды выхода 0 — успех, 1 — нарушение, 2 — неверные аргументы или пути.\n\n${listing}`;

function parse() {
  const str = {type: "string"};
  const many = {...str, multiple: true};
  let values;
  try {
    ({values} = parseArgs({options: {
      root: many, stage: many, format: str, entry: many, feature: many, threshold: many, timeout: many,
      prepare: many, prepared: many, "clear-cache": many,
      strong: {type:"boolean"}, "spec-only":{type:"boolean"}, "require-formalization":{type:"boolean"},
      target: many, depth: many, "exploration-budget": many,
      list: {type:"boolean"}, "list-stages": {type:"boolean"},
      "mutation-kind": many, "mutation-budget": many,
      graphs: {type: "boolean"}, vocabulary: {type: "boolean"}, help: {type: "boolean", short: "h"},
    }}));
  } catch (e) { throw new InputError(e.message); }
  if (values.help) return {help: true};
  const {entry: entries, feature: features, graphs} = values;
  function single(name) {
    const list = values[name];
    if (list?.length > 1) throw new InputError("Задайте --" + name + " только один раз");
    return list?.[0];
  }
  const prepare = single("prepare"), prepared = single("prepared"), clearCache = single("clear-cache");
  const cache = prepare !== undefined || prepared !== undefined || clearCache !== undefined;
  const root = cache ? single("root") : values.root?.at(-1);
  const stage = single("stage");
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
  return {format, options: {root, stage, entries, features, graphs, prepare, prepared, clearCache,
    thresholds:values.threshold ? thresholds : undefined,
    timeouts:parseTimeouts(values.timeout), requireFormalization:values["require-formalization"],
    strong:values.strong, specOnly:values["spec-only"], targets:values.target, depth:integer("depth"),
    explorationBudget:integer("exploration-budget"),
    mutationKinds:values["mutation-kind"], mutationBudget:integer("mutation-budget")}};
}

// Внутренний канал Python CLI для определения фазы при остановке всего процесса.
const progress = process.env.SPEC_VALIDATION_PHASE_PROGRESS === "1"
  ? name => process.stderr.write("SPEC_VALIDATION_PHASE=" + name + "\n") : undefined;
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
    const limits = phaseLimits(options);
    const report = limits || options.prepare ? await runTimed(options, limits, format, progress) :
      await runValidation(options, {phase:progress});
    if (!report.rendered) {
      progress?.("report");
      writing = json;
      await renderReport(report, format);
    }
    process.exitCode = report.ok ? 0 : 1;
  }
} catch (error) {
  const usage = error instanceof InputError;
  const message = error.message || String(error);
  if (json && !writing && !error.writing) console.log(JSON.stringify({
    ok: false, error: message,
    diagnostics: [{code: usage ? "INPUT" : "FAILURE", message, severity: "error"}],
  }));
  else console.error(message);
  process.exitCode = usage ? 2 : 1;
}
