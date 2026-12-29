import { readdir, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, join, matchesGlob, resolve } from "node:path";
import { mutationKinds } from "./mutations.mjs";
import { metrics as coverageMetrics } from "./coverage.mjs";
import { analysisStages, graphStages } from "./stages.mjs";

export class InputError extends Error {}

export const discoveryStages = ["termination", "reachability", "counterexamples"];
export const fullStages = ["all", "strong"];
export const scoringStages = ["coverage", "mutations", "minimize", ...fullStages];
const cacheFlags = {prepare:"--prepare", prepared:"--prepared", clearCache:"--clear-cache"};
const known = ["root", "entries", "features", "stage", "thresholds", "graphs", "mutationKinds",
  "mutationBudget", "targets", "depth", "explorationBudget", "strong", "specOnly", "requireFormalization", "timeouts",
  ...Object.keys(cacheFlags)];
const skip = new Set([".git", ".hg", ".svn", ".venv", "__pycache__", "node_modules", ".tools"]);
export async function sources(root) {
  const found = [], pending = [""];
  while (pending.length) {
    const relative = pending.pop();
    for (const entry of await readdir(join(root, relative), {withFileTypes: true})) {
      if (skip.has(entry.name) || entry.isSymbolicLink()) continue;
      const path = relative ? relative + "/" + entry.name : entry.name;
      if (entry.isDirectory()) pending.push(path);
      if (entry.isFile() && /\.(tsp|feature)$/.test(path)) found.push(path);
    }
  }
  return found;
}

function select(files, extension, patterns) {
  const candidates = files.filter(path => path.endsWith(extension));
  if (patterns === undefined) {
    const mains = candidates.filter(path => basename(path) === "main.tsp");
    return mains.length ? mains : candidates;
  }
  if (!Array.isArray(patterns) || !patterns.length) {
    throw new InputError("Ожидается непустой список путей " + extension);
  }
  const found = new Set(), paths = new Set(candidates), used = new Set();
  for (const pattern of patterns) {
    if (typeof pattern !== "string" || isAbsolute(pattern) || !pattern || pattern.includes("\\") ||
        pattern.split("/").includes("..") || pattern.startsWith("!")) {
      throw new InputError("Ожидается относительный путь внутри проекта — " + pattern);
    }
    const glob = pattern.replace(/^\.\//, "");
    if (used.has(glob)) continue;
    used.add(glob);
    // В списке явно перечисленных файлов не нужен повторный обход каталога.
    if (paths.has(glob) && !/[*?[(+@!{]/.test(glob)) {
      found.add(glob);
      continue;
    }
    let matched = false;
    for (const path of candidates) {
      if (path !== glob && !matchesGlob(path, glob)) continue;
      found.add(path);
      matched = true;
    }
    if (!matched) throw new InputError("Не найден файл " + extension + " по маске " + pattern);
  }
  return [...found].sort();
}

// Итерируем до первой ошибки, включая пропуски разреженного массива JS.
// Разворачивание через spread сначала выделило бы память на все позиции.
function distinctList(list, valid) {
  if (!Array.isArray(list) || !list.length) return false;
  const seen = new Set();
  for (const value of list) {
    if (!valid(value) || seen.has(value)) return false;
    seen.add(value);
  }
  return true;
}

export function defaultStage(options) {
  if (options.clearCache !== undefined) return "clear-cache";
  return options.prepare !== undefined ? "check" : "all";
}

function cacheOptions(options) {
  const modes = Object.keys(cacheFlags).filter(key => options[key] !== undefined);
  if (!modes.length) return {};
  if (modes.length > 1) throw new InputError("Выберите только один из --prepare, --prepared, --clear-cache");
  const [key] = modes, file = options[key];
  if (typeof file !== "string" || !file.trim() || file.includes("\0")) {
    throw new InputError("Укажите путь к файлу кеша для " + cacheFlags[key]);
  }
  if (key === "prepare" && (options.strong || (options.stage !== undefined && options.stage !== "check"))) {
    throw new InputError("С --prepare допустим только этап check без strong");
  }
  if (key === "clearCache" && Object.keys(options).some(name =>
    options[name] !== undefined && !["root", "timeouts", "clearCache"].includes(name))) {
    throw new InputError("С --clear-cache можно указать только --root, --format и --timeout");
  }
  return {[key]:resolve(file)};
}

function checkOptions(options, stage, thresholds) {
  const unknown = Object.keys(options).find(key => !known.includes(key));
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
      analysis.features !== "optional" || (options.specOnly && (strong || stage === "strong" || features !== undefined)))) {
    throw new InputError("specOnly допустим с необязательным Gherkin, без strong и features");
  }
  if (stage === "gherkin" && entries !== undefined) throw new InputError("На этапе gherkin не используются точки входа TypeSpec");
  if (analysis.features === "none" && features !== undefined) throw new InputError("Этап " + stage + " не читает сценарии");
  if (!thresholds || typeof thresholds !== "object" || Array.isArray(thresholds)) {
    throw new InputError("Ожидается объект порогов");
  }
  const scores = scoringStages.includes(stage);
  if (!scores && (kinds !== undefined || mutationBudget !== undefined ||
      (!["boundaries", "sensitivity"].includes(stage) && Object.keys(thresholds).length))) {
    throw new InputError("Пороги и настройки мутаций поддерживаются на этапах " + scoringStages.join(", "));
  }
  for (const [name, value] of Object.entries({mutationBudget, explorationBudget, depth})) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
      throw new InputError(name + " должен быть неотрицательным безопасным целым числом");
    }
  }
  if (kinds !== undefined && !distinctList(kinds, kind => mutationKinds.includes(kind))) {
    throw new InputError("В mutationKinds нужны виды мутаций без повторов из списка " + mutationKinds.join(", "));
  }
  if (targets !== undefined && (!["impact", ...fullStages].includes(stage) ||
      !distinctList(targets, t => typeof t === "string" && t.trim()))) {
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
  if (stage === "strong" && options.strong === false) throw new InputError("Этап strong несовместим с strong=false");
  if (strong || stage === "strong") {
    if (!fullStages.includes(stage) || targets !== undefined || mutationBudget !== undefined ||
        (kinds && kinds.length !== mutationKinds.length) || depth !== undefined || explorationBudget !== undefined ||
        Object.values(thresholds).some(limit => limit !== 100)) {
      throw new InputError("Для strong используйте полную проверку без фильтров анализа, явной глубины, бюджетов и порогов ниже 100%");
    }
  }
}

export async function input(options) {
  const { root, entries, features, thresholds = {}, stage = defaultStage(options), graphs = false,
    mutationKinds: kinds, mutationBudget: budget, targets, depth, explorationBudget } = options;
  const cache = cacheOptions(options);
  checkOptions(options, stage, thresholds);
  if (typeof root !== "string" || !root || !(await stat(root).catch(() => null))?.isDirectory()) {
    throw new InputError("Укажите существующий корень проекта (--root)");
  }
  const project = await realpath(root);
  if (cache.clearCache) return {root:project, stage, strong:false, entries:[], features:[], ...cache};
  const analysis = analysisStages.find(item => item.id === stage);
  const strong = options.strong || stage === "strong";
  const files = (await sources(project)).sort();
  const tsp = stage === "gherkin" ? [] : select(files, ".tsp", entries);
  const scenarios = options.specOnly || analysis.features === "none" ? [] : select(files, ".feature", features);
  if (!strong && stage !== "gherkin" && !tsp.length) throw new InputError("Не найдено точек входа .tsp");
  if (analysis.features === "required" && !scenarios.length) {
    throw new InputError("Для этапа " + stage + " нужен хотя бы один файл .feature");
  }
  return {root: project, stage: strong ? "strong" : stage, strong, thresholds, ...cache,
    graphs: stage === "graphs" || graphStages.includes(stage) || graphs,
    entries: tsp, features: scenarios, targets, depth, explorationBudget, specOnly: options.specOnly,
    requireFormalization: options.requireFormalization ?? false,
    mutations: strong ? {budget: Number.MAX_SAFE_INTEGER} : {kinds, budget}};
}
