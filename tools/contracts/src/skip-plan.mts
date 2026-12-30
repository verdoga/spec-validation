import type { ValidationOmission } from "./validation-omissions.mjs";
import type { AnalysisFocus } from "./analysis-focus.mjs";

/** Общий каталог API и обоих CLI. Для справки и проверки флагов загрузка TypeSpec не нужна. */
const descriptions = {
  strong: "Обычный режим all без строгих порогов и неявного требования формализации",
  "require-formalization": "Считать формализацию без требования правила для каждой операции",
  formalization: "Не оценивать формализацию",
  gherkin: "Не читать файлы .feature",
  scenarios: "Только разбор Gherkin, без связи с TypeSpec и исполнения сценариев",
  coverage: "Не вычислять метрики покрытия",
  sensitivity: "Не повторять сценарии с подменой состояний",
  mutations: "Не проводить мутационный анализ",
  dataflow: "Не проверять связи входов, результатов и передач данных",
  resources: "Не анализировать ресурсы и не включать их события в журнал системы",
  system: "Не строить журнал состояний системы",
  completeness: "Не оценивать полноту проверок структуры, данных и поведения",
  boundaries: "Не строить граничные точки для проверок и поиска",
  feasibility: "Не оценивать выполнимость исходов операций",
  changes: "Не анализировать изменения и сохранность полей снимков",
  termination: "Не оценивать завершение протоколов",
  reachability: "Не оценивать достижимость состояний",
  counterexamples: "Не искать контрпримеры",
  impact: "Не анализировать влияние изменений",
  complexity: "Не анализировать сложность графа поведения",
  minimize: "Не сокращать набор сценариев",
  priorities: "Не строить план исправлений по зависимостям",
};

export class InputError extends Error {}
export type SkipName = keyof typeof descriptions;
export type SkipPlan = Partial<Record<SkipName, `skip:${SkipName}`>>;
export const skipNames = Object.freeze(Object.keys(descriptions) as SkipName[]);

// Отключение входа отключает и проверки, которые иначе построили бы его заново.
const dependent: Partial<Record<SkipName, readonly SkipName[]>> = {
  formalization: ["require-formalization"],
  gherkin: ["scenarios"],
  scenarios: ["coverage", "sensitivity", "mutations"],
  coverage: ["minimize"],
  mutations: ["minimize"],
  sensitivity: ["minimize"],
  boundaries: ["reachability", "counterexamples", "minimize"],
};

function dependencies(id: SkipName) {
  const names = new Set(dependent[id]);
  for (const name of names) for (const next of dependent[name] ?? []) names.add(next);
  return Object.freeze([...names]);
}

export const skipCatalog = Object.freeze(skipNames.map(id => Object.freeze({
  id, description: descriptions[id], alsoSkips: dependencies(id),
})));
export const skipListing = skipCatalog.map(({id, description, alsoSkips}) =>
  id.padEnd(24) + description + (alsoSkips.length ? ". Также отключает " + alsoSkips.join(", ") : "")).join("\n");

export function buildSkipPlan(skip?: readonly string[]): SkipPlan {
  if (skip === undefined) return {};
  if (!Array.isArray(skip) || !skip.length) throw new InputError("Для --skip нужен непустой список имён");
  const plan: SkipPlan = {};
  for (const name of skip) {
    const row = skipCatalog.find(entry => entry.id === name);
    if (!row) throw new InputError("Неизвестное имя --skip " + String(name) + ". Список доступен по --list-skips");
    const {id, alsoSkips} = row;
    if (plan[id] === "skip:" + id) throw new InputError("Повтор --skip " + id);
    plan[id] = `skip:${id}`;
    for (const child of alsoSkips) plan[child] ??= `skip:${id}`;
  }
  return plan;
}

export const focusSelectors = ["operation", "state", "outcome", "rule"] as const;

export function focusArguments(options: AnalysisFocus): AnalysisFocus {
  const focus: AnalysisFocus = {};
  for (const key of focusSelectors) {
    const field = Object.getOwnPropertyDescriptor(options, key);
    if (field && Object.hasOwn(field, "value")) focus[key] = field.value;
    else if (key in options) throw new InputError("Для --" + key + " нужно строковое значение");
  }
  return focus;
}

interface ModeOptions extends AnalysisFocus {
  stage?: string;
  strong?: boolean;
  requireFormalization?: boolean;
  skip?: readonly string[];
  specOnly?: boolean;
  graphs?: boolean;
  prepare?: string;
  clearCache?: string;
}

/** API, оба CLI и отчёт о таймауте используют один выбор этапа и формализации. */
export function validationMode(options: ModeOptions, skip = buildSkipPlan(options.skip)) {
  const {strong, specOnly, prepare, clearCache} = options;
  let {stage} = options;
  const focused = Object.values(focusArguments(options)).some(value => value !== undefined);
  if (focused && (strong || options.requireFormalization || options.graphs || prepare !== undefined ||
      clearCache !== undefined || (stage !== undefined && stage !== "check"))) {
    throw new InputError("Точечная проверка требует этап check без --strong, --require-formalization, --graphs, --prepare и --clear-cache");
  }
  if (strong && stage !== undefined && stage !== "strong") {
    throw new InputError("Выберите --strong или --stage " + stage);
  }
  if (stage === "strong" && strong === false) throw new InputError("Этап strong несовместим с strong=false");
  if (stage === undefined) {
    if (clearCache !== undefined) stage = "clear-cache";
    else if (focused || prepare !== undefined) stage = "check";
    else stage = (strong ?? !(specOnly || skip.strong)) ? "strong" : "all";
  }
  const requireFormalization = options.requireFormalization ?? (stage === "strong" && !skip["require-formalization"]);
  return {stage, requireFormalization, skip};
}

/** Зависимые пропуски с общей причиной печатаем одной строкой в обоих CLI. */
export function* skipLines(report: {skipped?: readonly string[]; skipReasons?: Readonly<Record<string, string>>},
    omissions: readonly ValidationOmission[] = []) {
  const groups = Map.groupBy(report.skipped ?? [], key => report.skipReasons?.[key]);
  const additional = new Map<string, string[]>();
  for (const {kind, reason, sections} of omissions) if (kind === "dependent-skip") {
    const nested = sections.filter(section => !report.skipReasons?.[section]);
    if (nested.length) additional.set(reason, nested);
  }
  for (const [reason, names] of groups) {
    const nested = reason && additional.get(reason);
    yield "Пропущено — " + names.join(", ") + (reason ? " (not-evaluated, " + reason + ")" : "") +
      (nested ? ". Также " + nested.join(", ") : "");
  }
}
