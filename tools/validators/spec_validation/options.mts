import { parseArgs } from "node:util";
import type { AnalysisFocus } from "@spec-validation/contracts/src/analysis-focus.mjs";
import type { ComputeLimits } from "@spec-validation/contracts/src/compute-limits.mjs";
import type { FixtureOptions } from "@spec-validation/contracts/src/named-fixtures.mjs";
import { contractSource } from "./runtime.mjs";
import { focusSelectors, skipCatalog, skipListing, skipNames, validationMode, type SkipName } from "./skips.mjs";
import { MAX_SECONDS, NAMES, parseTimeouts, type Timeouts } from "./timeout-options.mjs";

const { maxLimits, parseComputeLimits }: typeof import("@spec-validation/contracts/src/compute-limits.mjs") =
  await import(contractSource("compute-limits"));
const { parseFixtureFlags }: typeof import("@spec-validation/contracts/src/fixture-cli.mjs") =
  await import(contractSource("fixture-cli"));

export const CHECKS = {
  typespec: "Компиляция TypeSpec и проверка контрактов",
  contracts: "Графы контрактов TypeSpec, сценарии Gherkin, покрытие и мутации",
  structurizr: "Проверка Structurizr DSL и графа связей",
  links: "Локальные ссылки Markdown и якоря",
};
export type Check = keyof typeof CHECKS;
export const checkNames = Object.keys(CHECKS) as Check[];
export type Format = "text" | "json";

export interface Args extends AnalysisFocus, Pick<FixtureOptions, "fixtures"> {
  format: Format;
  timeouts: Timeouts;
  root?: string;
  suite?: string;
  check?: Check[];
  skipChecks?: Check[];
  skip?: SkipName[];
  entry?: string[];
  help?: boolean;
  list?: boolean;
  listStages?: boolean;
  listSkips?: boolean;
  vocabulary?: boolean;
  strong?: boolean;
  specOnly?: boolean;
  requireFormalization?: boolean;
  stage?: string;
  limits?: Partial<ComputeLimits>;
  prepare?: string;
  prepared?: string;
  clearCache?: string;
  feature?: string[];
  threshold?: string[];
  graphs?: boolean;
  target?: string[];
  depth?: string;
  explorationBudget?: string;
  mutationKind?: string[];
  mutationBudget?: string;
}

const parameter = (label: string, description: string) => ({ type: "string", multiple: true, label, description } as const);
const flag = (description: string) => ({ type: "boolean", description } as const);
const options = {
  help: { ...flag("показать справку"), short: "h" },
  root: parameter("DIR", "каталог проверяемого проекта"),
  suite: parameter("SUITE", "JSON-набор относительно корня проекта или абсолютный путь"),
  entry: parameter("ENTRY", "файл или маска от корня, можно повторить. С --suite только для отдельного этапа или кеша"),
  check: parameter(`{${checkNames.join(",")}}`, "запустить только выбранные проверки, можно повторить"),
  skip: parameter("NAME", "отключить проверку или часть полного анализа. Можно повторить для разных имён из --list-skips"),
  timeout: parameter("NAME=SECONDS", `целые секунды от 0 до ${MAX_SECONDS}, 0 отключает. ` +
    "Любая настройка фазы снимает стандартный лимит contracts в 300 с, даже если фаза не запущена. " +
    "Явный --timeout contracts=N сохраняется. Можно повторить для разных имён — " + NAMES.join(", ")),
  strong: flag("применить строгий режим к выбранным контрактам, в том числе поверх настроек набора"),
  "require-formalization": flag("требовать поведенческий контракт или обоснованное исключение для каждой операции"),
  "spec-only": flag("проверить контракты без Gherkin в обычном режиме"),
  list: flag("показать доступные проверки"),
  "list-stages": flag("перечислить этапы проверки контрактов"),
  "list-skips": flag("перечислить имена для --skip и зависимые проверки"),
  format: parameter("{text,json}", "формат отчёта"),
  stage: parameter("NAME", "выбрать один этап из --list-stages, например feasibility, changes или priorities"),
  operation: parameter("NAME", "проверить выбранную операцию на этапе check"),
  state: parameter("NAME", "выбрать состояние протокола для --operation"),
  outcome: parameter("NAME", "выбрать исход для --operation и --state"),
  rule: parameter("ID", "проверить правило по точному идентификатору на этапе check"),
  limit: parameter("NAME=INTEGER", "лимит вычислений, можно повторить для разных имён — " + Object.keys(maxLimits).join(", ")),
  prepare: parameter("FILE", "создать кеш на этапе check или compile относительно текущего каталога"),
  prepared: parameter("FILE", "использовать готовую модель из кеша. Фикстуры читаются заново. Без --check только контракты"),
  "clear-cache": parameter("FILE", "удалить указанный кеш проекта, допустимы только --root, --format и --timeout"),
  feature: parameter("PATTERN", "файл или маска Gherkin от корня проекта, можно повторить"),
  fixture: parameter("NAME=FILE", "JSON-фикстура от корня проекта. Повторите для разных имён. Несовместим с contracts.fixtures в --suite"),
  threshold: parameter("METRIC=PERCENT", "порог показателя, можно повторить для разных имён"),
  graphs: flag("включить графы в отчёт"),
  target: parameter("NAME", "цель для impact, можно повторить"),
  depth: parameter("N", "глубина поиска"),
  "exploration-budget": parameter("N", "лимит попыток поиска"),
  "mutation-kind": parameter("KIND", "вид мутаций, можно повторить"),
  "mutation-budget": parameter("N", "лимит повторов мутаций"),
  vocabulary: flag("словарь шагов Gherkin"),
};

export function help(): string {
  const lines = ["spec-validate --root DIR [--suite SUITE] [--skip NAME] [параметры]",
    "spec-validate --root DIR [--suite SUITE] --check NAME | --stage NAME",
    "spec-validate --compare BEFORE AFTER [--format text|json]", "",
    "--compare читает сохранённые JSON-отчёты от текущего каталога.",
    "Успешное сравнение завершается кодом 0 независимо от ошибок в отчётах.", "",
    "По умолчанию запускаются все применимые проверки проекта или набора.",
    "Для .tsp включены TypeSpec и контракты в режиме strong с обязательной",
    "формализацией операций. Для .dsl проверяется Structurizr, для .md — ссылки.",
    "Без .tsp сценарии .feature проверяются на этапе gherkin.",
    "--skip strong или --stage all выбирает обычный режим контрактов.",
    "--skip require-formalization оставляет подсчёт без требования правил.", ""];
  for (const [key, option] of Object.entries(options)) {
    if (key === "stage") lines.push("", "Этапы контрактов и сохранённые графы");
    const name = (key === "help" ? "-h, " : "") + "--" + key + (option.type === "string" ? " " + option.label : "");
    const text = option.description.replace(/(.{1,55})(?: +|$)/g, "$1\n").trimEnd().replaceAll("\n", "\n" + " ".repeat(24));
    lines.push("  " + (name.length > 20 ? name + "\n" + " ".repeat(24) : name.padEnd(22)) + text);
  }
  return lines.join("\n");
}

export function list(format: Format): string {
  if (format === "json") return JSON.stringify(CHECKS);
  return checkNames.map(key => key.padEnd(15) + CHECKS[key]).join("\n");
}

export function listSkips(format: Format): string {
  const checks = checkNames.map(id => ({ id, description: CHECKS[id], alsoSkips: [] }));
  if (format === "json") return JSON.stringify([...checks, ...skipCatalog]);
  return [...checks.map(row => row.id.padEnd(24) + row.description), skipListing].join("\n");
}

export function isolated(args: Args): boolean {
  return args.stage !== undefined || args.prepare !== undefined ||
    (args.prepared !== undefined && !args.check?.some(name => name !== "contracts"));
}

// Ошибки синтаксиса всегда идут в stderr, ошибки сочетаний учитывают --format.
export class CliSyntaxError extends Error {}

export function formatOf(argv: readonly string[]): Format {
  const index = argv.findLastIndex(arg => arg === "--format" || arg.startsWith("--format="));
  const value = argv[index] === "--format" ? argv[index + 1] : argv[index]?.slice("--format=".length);
  return value === "json" ? "json" : "text";
}

function read(argv: readonly string[]) {
  // Отрицательные числа, как и --depth=-1, должен проверять сам CLI контрактов.
  const args: string[] = [];
  for (const arg of argv) {
    const key = args.at(-1);
    if (key && /^-(?:\d+|\d*\.\d+)$/.test(arg) && key.startsWith("--") &&
        Object.hasOwn(options, key.slice(2)) && options[key.slice(2) as keyof typeof options].type === "string") {
      args[args.length - 1] += "=" + arg;
    } else args.push(arg);
  }
  try {
    return parseArgs({ args, options }).values;
  } catch (error) {
    throw new CliSyntaxError(error instanceof Error ? error.message : String(error));
  }
}

function checkName(name: string): Check {
  const check = checkNames.find(key => key === name);
  if (!check) throw new CliSyntaxError("Неизвестная проверка --check " + name + ". Допустимы " + checkNames.join(", "));
  return check;
}

function parseSkips(values: readonly string[], args: Args): void {
  const seen = new Set<string>();
  for (const name of values) {
    if (seen.has(name)) throw new Error("Повтор --skip " + name);
    seen.add(name);
    const check = checkNames.find(key => key === name);
    if (check) (args.skipChecks ??= []).push(check);
    else {
      const skip = skipNames.find(key => key === name);
      if (!skip) throw new Error("Неизвестное имя --skip " + name + ". Список доступен по --list-skips");
      (args.skip ??= []).push(skip);
    }
  }
  if (args.prepare !== undefined || (args.stage !== undefined && !["all", "strong"].includes(args.stage))) {
    throw new Error("--skip доступен только для полного запуска без --prepare");
  }
  if (args.skipChecks && (args.check || isolated(args))) {
    throw new Error("Выберите проверки через --check или --stage либо исключите их через --skip");
  }
  if (args.skipChecks?.includes("contracts") && args.skip) {
    throw new Error("С --skip contracts нельзя отключать отдельные части анализа контрактов");
  }
  if (seen.has("strong") && (args.strong || args.stage === "strong")) {
    throw new Error("--skip strong несовместим с явным режимом strong");
  }
  if (args.requireFormalization && (seen.has("formalization") || seen.has("require-formalization"))) {
    throw new Error("--require-formalization несовместим с отключением формализации через --skip");
  }
}

export function parse(argv: readonly string[]): Args {
  const values = read(argv);
  if (values.help) return { help: true, format: "text", timeouts: {} };
  let format: Format = "text";
  for (const value of values.format ?? []) {
    if (value !== "text" && value !== "json") throw new CliSyntaxError("Допустимы --format text и json");
    format = value;
  }
  const check = values.check?.map(checkName);
  const cache = [values.prepare, values.prepared, values["clear-cache"]].filter(Boolean);
  if (cache.length > 1) throw new Error("Выберите только один из --prepare, --prepared, --clear-cache");
  function single(key: "prepare" | "prepared" | "clear-cache" | "root" | "stage" | "operation" | "state" | "outcome" |
      "rule" | "depth" | "exploration-budget" | "mutation-budget") {
    const list = values[key];
    if (list && list.length > 1) throw new Error("Задайте --" + key + " только один раз");
    return list?.[0];
  }
  const args: Args = {
    format, timeouts: {}, check, entry: values.entry, suite: values.suite?.at(-1),
    prepare: single("prepare"), prepared: single("prepared"), clearCache: single("clear-cache"),
    root: cache.length ? single("root") : values.root?.at(-1), stage: single("stage"),
    operation: single("operation"), state: single("state"), outcome: single("outcome"), rule: single("rule"),
    depth: single("depth"), explorationBudget: single("exploration-budget"), mutationBudget: single("mutation-budget"),
    list: values.list, listStages: values["list-stages"], listSkips: values["list-skips"], vocabulary: values.vocabulary,
    strong: values.strong, specOnly: values["spec-only"], requireFormalization: values["require-formalization"],
    feature: values.feature, threshold: values.threshold, graphs: values.graphs,
    target: values.target, mutationKind: values["mutation-kind"],
  };
  const used = Object.keys(values).filter(key => key !== "format");
  if (args.clearCache !== undefined && used.some(key => !["root", "timeout", "clear-cache"].includes(key))) {
    throw new Error("С --clear-cache можно указать только --root, --format и --timeout");
  }
  if ((args.list || args.listStages || args.listSkips || args.vocabulary) && used.length > 1) {
    throw new Error("Со списком или словарём можно указать только --format");
  }
  if (focusSelectors.some(key => args[key] !== undefined)) {
    args.stage = validationMode(args).stage;
  }
  if (args.prepare !== undefined && (args.strong || (args.stage !== undefined && !["check", "compile"].includes(args.stage)))) {
    throw new Error("С --prepare допустимы этапы check и compile без strong");
  }
  if (args.prepare !== undefined && args.stage === "compile" && args.requireFormalization) {
    throw new Error("--stage compile с --prepare несовместим с --require-formalization");
  }
  if (args.strong && args.stage !== undefined && args.stage !== "strong") {
    throw new Error("Выберите --strong или --stage " + args.stage);
  }
  if (isolated(args)) {
    if (check?.some(key => key !== "contracts")) throw new Error("Отдельный этап совместим только с --check contracts");
  } else if (args.suite !== undefined && args.entry) {
    throw new Error("--entry с --suite допустим только для отдельного этапа или кеша контрактов");
  }
  if (values.skip) parseSkips(values.skip, args);
  args.timeouts = parseTimeouts(values.timeout ?? []);
  args.limits = parseComputeLimits(values.limit);
  if (values.fixture) args.fixtures = parseFixtureFlags(values.fixture);
  return args;
}
