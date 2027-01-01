import { readdir, realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { ignoredDirectories, selectEntries, sourceExtension } from "./entry-pattern.mjs";
import { mutationKinds, type MutationKind, type MutationOptions } from "./mutations.mjs";
import { metrics as coverageMetrics, type Thresholds } from "./coverage.mjs";
import { analysisStages, graphPlan, isGraphStage, type AnalysisStage } from "./stages.mjs";
import { normalizeFocus, type AnalysisFocus } from "./analysis-focus.mjs";
import { defaultLimits, normalizeLimits, type ComputeLimits } from "./compute-limits.mjs";
import { copyFixtureOptions, type FixtureOptions } from "./named-fixtures.mjs";

import { focusArguments, focusSelectors, InputError, validationMode, type SkipPlan } from "./skip-plan.mjs";
export { InputError };

export const discoveryStages = ["termination", "reachability", "counterexamples"] as const;
export const fullStages = ["all", "strong"] as const;
export const scoringStages = ["coverage", "mutations", "minimize", ...fullStages] as const;

export interface CacheOptions {
  prepare?: string;
  prepared?: string;
  clearCache?: string;
}

export type ValidationThresholds = Thresholds & Partial<Record<"sensitivity" | "mutations" | "boundaries", number>>;

/** Аргументы API и CLI до проверки имён этапов, метрик, мутаций и фаз. */
export interface ValidationOptions extends CacheOptions, AnalysisFocus, FixtureOptions {
  root?: string;
  entries?: readonly string[];
  features?: readonly string[];
  stage?: string;
  skip?: readonly string[];
  thresholds?: Record<string, number>;
  graphs?: boolean;
  mutationKinds?: readonly string[];
  mutationBudget?: number;
  targets?: readonly string[];
  depth?: number;
  explorationBudget?: number;
  strong?: boolean;
  specOnly?: boolean;
  requireFormalization?: boolean;
  timeouts?: Record<string, number>;
  limits?: Partial<ComputeLimits>;
}

interface ProjectFiles {
  root: string;
  entries: string[];
  features: string[];
}

interface AnalysisSettings {
  focus?: AnalysisFocus;
  limits?: ComputeLimits;
}

export interface ProjectOptions extends ProjectFiles, AnalysisSettings, FixtureOptions, Pick<CacheOptions, "prepare" | "prepared"> {
  stage: AnalysisStage;
  skip: SkipPlan;
  strong: boolean;
  thresholds: ValidationThresholds;
  graphs: boolean;
  targets?: readonly string[];
  depth?: number;
  explorationBudget?: number;
  specOnly?: boolean;
  requireFormalization: boolean;
  mutations: MutationOptions;
}

export interface ClearOptions extends ProjectFiles {
  stage: "clear-cache";
  strong: false;
  clearCache: string;
}

const cacheFlags = {prepare:"--prepare", prepared:"--prepared", clearCache:"--clear-cache"};
const cacheModes = Object.keys(cacheFlags) as (keyof CacheOptions)[];
const known = new Set<string>(["root", "entries", "features", "stage", "skip", "thresholds", "graphs", "mutationKinds",
  "mutationBudget", "targets", "depth", "explorationBudget", "strong", "specOnly", "requireFormalization", "timeouts",
  "limits", "fixtureRoot", "fixtures", ...focusSelectors, ...cacheModes] satisfies (keyof ValidationOptions)[]);

/** Фиксируем все собственные параметры до выбора режима, включая неперечислимые поля. */
export function copyValidationOptions(options: ValidationOptions): ValidationOptions {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new InputError("Ожидается объект параметров проверки");
  }
  const fields = Object.getOwnPropertyDescriptors(options);
  for (const name of known) if (name in options && !Object.hasOwn(fields, name)) {
    throw new InputError("Задайте параметр " + name + " собственным полем объекта");
  }
  const copy: ValidationOptions = Object.fromEntries(Reflect.ownKeys(fields).map(name => {
    if (typeof name !== "string" || !known.has(name)) throw new InputError("Неизвестный параметр " + String(name));
    const field = fields[name];
    if (!Object.hasOwn(field, "value")) throw new InputError("Задайте значение параметра " + name + " полем данных");
    return [name, field.value];
  }));
  return {...copy, ...copyFixtureOptions(copy)};
}

/** Проверяем исходные значения до передачи в поток, где prototype и дескрипторы исчезнут. */
export function analysisSettings(options: ValidationOptions, {stage, requireFormalization} = validationMode(options)): AnalysisSettings {
  const focus = normalizeFocus(focusArguments(options));
  const field = Object.getOwnPropertyDescriptor(options, "limits");
  if (field ? !Object.hasOwn(field, "value") : "limits" in options) {
    throw new InputError("Параметр limits должен быть объектом лимитов вычислений");
  }
  const value: unknown = field?.value;
  if (stage === "clear-cache" || stage === "gherkin" || graphPlan(stage, requireFormalization).compileOnly) {
    if (value !== undefined) throw new InputError("Для --limit нужен этап с логической проверкой TypeSpec");
    return {focus};
  }
  let limits: ComputeLimits;
  try { limits = normalizeLimits(value); }
  catch (error) { throw new InputError((error as Error).message, {cause:error}); }
  if (stage === "strong" && (Object.keys(defaultLimits) as (keyof ComputeLimits)[])
      .some(name => limits[name] < defaultLimits[name])) {
    throw new InputError("В режиме strong лимиты вычислений нельзя снижать ниже значений по умолчанию");
  }
  return {focus, limits};
}

export async function sources(root: string) {
  const found: string[] = [], pending = [""];
  while (pending.length) {
    const relative = pending.pop()!;
    for (const entry of await readdir(join(root, relative), {withFileTypes: true})) {
      if (ignoredDirectories.has(entry.name) || entry.isSymbolicLink()) continue;
      const path = relative ? relative + "/" + entry.name : entry.name;
      if (entry.isDirectory()) pending.push(path);
      if (entry.isFile() && [".tsp", ".feature"].includes(sourceExtension(entry.name))) found.push(path);
    }
  }
  return found;
}

function select(files: readonly string[], extension: string, patterns?: readonly string[]): string[] {
  const candidates = files.filter(path => path.endsWith(extension));
  return selectEntries(candidates, extension, patterns);
}

// Итерируем до первой ошибки, включая пропуски разреженного массива JS.
// Разворачивание через spread сначала выделило бы память на все позиции.
function distinctList<T>(list: unknown, valid: (value: unknown) => value is T): list is readonly T[] {
  if (!Array.isArray(list) || !list.length) return false;
  const seen = new Set<T>();
  for (const value of list) {
    if (!valid(value) || seen.has(value)) return false;
    seen.add(value);
  }
  return true;
}

export function cacheOptions(options: ValidationOptions): CacheOptions {
  const modes = cacheModes.filter(key => options[key] !== undefined);
  if (!modes.length) return {};
  if (modes.length > 1) throw new InputError("Выберите только один из --prepare, --prepared, --clear-cache");
  const [key] = modes, file = options[key];
  if (typeof file !== "string" || !file.trim() || file.includes("\0")) {
    throw new InputError("Укажите путь к файлу кеша для " + cacheFlags[key]);
  }
  if (key === "prepare" && (options.strong || (options.stage !== undefined && !["check", "compile"].includes(options.stage)))) {
    throw new InputError("С --prepare допустимы этапы check и compile без strong");
  }
  if (key === "prepare" && options.stage === "compile" && options.requireFormalization) {
    throw new InputError("Этап compile с --prepare несовместим с --require-formalization");
  }
  if (key === "clearCache" && Object.entries(options).some(([name, value]) =>
    value !== undefined && !["root", "timeouts", "clearCache"].includes(name))) {
    throw new InputError("С --clear-cache можно указать только --root, --format и --timeout");
  }
  return {[key]:resolve(file)};
}

function checkSkips(options: ValidationOptions, stage: string, thresholds: Record<string, number>, skip: SkipPlan) {
  if (!options.skip) return;
  if (options.prepare !== undefined || !fullStages.some(id => id === stage)) {
    throw new InputError("--skip допустим только для полного запуска без --prepare и --clear-cache");
  }
  function conflict(reason: string | undefined, flag: string) {
    if (reason) throw new InputError("Параметр " + flag + " несовместим с --skip " + reason.slice(5));
  }
  if (stage === "strong") conflict(skip.strong, "strong");
  if (options.requireFormalization) conflict(skip["require-formalization"], "--require-formalization");
  if (options.features !== undefined) conflict(skip.gherkin, "--feature");
  if (options.specOnly) conflict(skip.gherkin, "--spec-only");
  if (options.targets !== undefined) conflict(skip.impact, "--target");
  if (options.mutationKinds !== undefined) conflict(skip.mutations, "--mutation-kind");
  if (options.mutationBudget !== undefined) conflict(skip.mutations, "--mutation-budget");
  if (skip.reachability && skip.counterexamples && (options.depth !== undefined || options.explorationBudget !== undefined)) {
    throw new InputError("--depth и --exploration-budget требуют включённого поиска reachability или counterexamples");
  }
  for (const metric of Object.keys(thresholds)) {
    const section = metric === "boundaries" || metric === "sensitivity" || metric === "mutations" ? metric : "coverage";
    conflict(skip[section], "--threshold " + metric);
  }
}

function checkOptions(options: ValidationOptions, stage: string, thresholds: Record<string, number>, skip: SkipPlan) {
  const unknown = Object.keys(options).find(key => !known.has(key));
  if (unknown !== undefined) throw new InputError("Неизвестный параметр " + unknown);
  if (options.clearCache !== undefined) return;
  const analysis = analysisStages.find(item => item.id === stage);
  if (!analysis) throw new InputError("Неизвестный этап " + stage);
  const { entries, features, graphs = false, strong = false, targets, depth,
    explorationBudget, mutationKinds: kinds, mutationBudget } = options;
  if (typeof graphs !== "boolean") throw new InputError("Параметр graphs должен быть логическим");
  if (typeof strong !== "boolean") throw new InputError("Параметр strong должен быть логическим");
  if (options.requireFormalization !== undefined && typeof options.requireFormalization !== "boolean") {
    throw new InputError("Параметр requireFormalization должен быть логическим");
  }
  if (options.requireFormalization && !analysis.typespec) {
    throw new InputError("Для requireFormalization нужен этап с TypeSpec");
  }
  if (options.specOnly !== undefined && (typeof options.specOnly !== "boolean" ||
      analysis.features !== "optional" || (options.specOnly && (stage === "strong" || features !== undefined)))) {
    throw new InputError("specOnly допустим с необязательным Gherkin, без strong и features");
  }
  if (stage === "gherkin" && entries !== undefined) throw new InputError("На этапе gherkin не используются точки входа TypeSpec");
  if (analysis.features === "none" && features !== undefined) throw new InputError("Этап " + stage + " не читает сценарии");
  if (!thresholds || typeof thresholds !== "object" || Array.isArray(thresholds)) {
    throw new InputError("Ожидается объект порогов");
  }
  const scores = scoringStages.some(id => id === stage);
  if (!scores && (kinds !== undefined || mutationBudget !== undefined ||
      (!["boundaries", "sensitivity"].includes(stage) && Object.keys(thresholds).length))) {
    throw new InputError("Пороги и настройки мутаций поддерживаются на этапах " + scoringStages.join(", "));
  }
  for (const [name, value] of Object.entries({mutationBudget, explorationBudget, depth})) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
      throw new InputError(name + " должен быть неотрицательным безопасным целым числом");
    }
  }
  if (kinds !== undefined && !distinctList(kinds, (kind): kind is MutationKind => mutationKinds.some(k => k === kind))) {
    throw new InputError("В mutationKinds нужны виды мутаций без повторов из списка " + mutationKinds.join(", "));
  }
  if (targets !== undefined && (!["impact", ...fullStages].includes(stage) ||
      !distinctList(targets, (t): t is string => typeof t === "string" && !!t.trim()))) {
    throw new InputError("Для impact или all задайте targets непустым списком разных имён");
  }
  if ((depth !== undefined || explorationBudget !== undefined) &&
      !["reachability", "counterexamples", ...fullStages].includes(stage)) {
    throw new InputError("Параметры depth и explorationBudget требуют этап reachability, counterexamples или all");
  }
  for (const [metric, min] of Object.entries(thresholds)) {
    if (!Number.isFinite(min) || min < 0 || min > 100 ||
        (metric === "boundaries" ? !["boundaries", "minimize", ...fullStages].includes(stage) :
          metric === "sensitivity" ? !scores && stage !== "sensitivity" :
          !scores || ![...coverageMetrics, "mutations"].includes(metric))) {
      throw new InputError("Неизвестный показатель на данном этапе или порог вне 0…100 — " + metric);
    }
  }
  checkSkips(options, stage, thresholds, skip);
  if (stage === "strong") {
    if (targets !== undefined || mutationBudget !== undefined ||
        (kinds && kinds.length !== mutationKinds.length) || depth !== undefined || explorationBudget !== undefined ||
        Object.values(thresholds).some(limit => limit !== 100)) {
      throw new InputError("Для strong используйте полную проверку без фильтров анализа, явной глубины, бюджетов и порогов ниже 100%. Для обычного режима укажите --skip strong или --stage all");
    }
  }
  return {analysis, kinds};
}

export async function input(options: ValidationOptions): Promise<ProjectOptions | ClearOptions> {
  const { root, entries, features, thresholds = {}, graphs = false,
    mutationBudget: budget, targets, depth, explorationBudget } = options;
  const cache = cacheOptions(options);
  const mode = validationMode(options);
  const {stage, requireFormalization, skip} = mode;
  const checked = checkOptions(options, stage, thresholds, skip);
  const settings = analysisSettings(options, mode);
  if (typeof root !== "string" || !root || !(await stat(root).catch(() => null))?.isDirectory()) {
    throw new InputError("Укажите существующий корень проекта (--root)");
  }
  const project = await realpath(root);
  if (!checked) return {root:project, stage:"clear-cache", strong:false, entries:[], features:[], clearCache:cache.clearCache!};
  const {analysis, kinds} = checked;
  const strong = stage === "strong";
  const files = (await sources(project)).sort();
  const tsp = stage === "gherkin" ? [] : select(files, ".tsp", entries);
  const scenarios = options.specOnly || skip.gherkin || analysis.features === "none" ? [] : select(files, ".feature", features);
  if (!strong && stage !== "gherkin" && !tsp.length) throw new InputError("Не найдено точек входа .tsp");
  if (analysis.features === "required" && !scenarios.length) {
    throw new InputError("Для этапа " + stage + " нужен хотя бы один файл .feature");
  }
  return {root: project, stage: analysis.id, strong, thresholds, skip, ...cache, ...settings,
    graphs: stage === "graphs" || isGraphStage(stage) || graphs,
    entries: tsp, features: scenarios, fixtures: options.fixtures, fixtureRoot: options.fixtureRoot,
    targets, depth, explorationBudget, specOnly: options.specOnly,
    requireFormalization,
    mutations: strong ? {budget: Number.MAX_SAFE_INTEGER} : {kinds, budget}};
}
