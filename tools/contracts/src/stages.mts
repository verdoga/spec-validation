// Роли входов общие для справки, автопоиска и проверки параметров.
const stages = [
  ["compile", "Компиляция TypeSpec и извлечение сигнатур", "none"],
  ["check", "Компиляция и логическая проверка правил, метрики графов", "none"],
  ["formalization", "Правила операций, матрица свидетельств и инварианты моделей", "none"],
  ["graphs", "Проверка с экспортом всех трёх графов", "none"],
  ["structural", "Экспорт структуры и сигнатур после компиляции", "none"],
  ["data", "Проверка и экспорт потоков данных", "none"],
  ["behavior", "Проверка и экспорт графа поведения", "none"],
  ["gherkin", "Синтаксис и словарь Gherkin без компиляции TypeSpec", "required"],
  ["scenarios", "Связывание, проверка и восемь метрик покрытия без повторов", "required"],
  ["coverage", "Покрытие, чувствительность и мутации", "required"],
  ["sensitivity", "Повтор сценариев с подменой целей переходов", "required"],
  ["mutations", "Мутационный анализ с подробностями по правилам", "required"],
  ["dataflow", "Связи входов, результатов и передач данных между вызовами", "optional"],
  ["resources", "Получение и освобождение ресурсов, поиск утечек", "optional"],
  ["system", "Начальное состояние системы и журнал изменений по сценариям", "optional"],
  ["completeness", "Информационная оценка полноты структуры, данных и поведения", "optional"],
  ["boundaries", "Построение граничных точек и поиск наблюдений", "optional"],
  ["feasibility", "Выполнимость исходов операций и примеры допустимых значений", "none"],
  ["changes", "Изменения и доказанная сохранность полей снимков по ветвям операций", "none"],
  ["minimize", "Сокращение сценариев с проверкой сохранения обязательств", "required"],
  ["impact", "Пути влияния изменений через три графа до сценариев", "optional"],
  ["complexity", "Структура зависимостей между операциями и ширина входных контрактов", "none"],
  ["termination", "Пути к завершению и циклы протоколов", "none"],
  ["reachability", "Поиск допустимых путей к состояниям", "optional"],
  ["counterexamples", "Поиск воспроизводимых нарушений на путях", "optional"],
  ["priorities", "План исправлений по зависимостям и причинам пропуска проверок", "optional"],
  ["all", "Полная цепочка с необязательным Gherkin", "optional"],
  ["strong", "Строгая проверка с полным покрытием и обязательной формализацией операций", "optional"],
] as const;

export type AnalysisStage = typeof stages[number][0];
export type Stage = AnalysisStage | 'clear-cache';

export const analysisStages = Object.freeze(stages.map(([id, description, features]) =>
  Object.freeze({id, description, typespec:id !== "gherkin", features,
    example:"spec-contracts --root tools/contracts/examples/"+(id === "strong" ? "counters" : "dispatch")+" --stage "+id})));
export const graphStages = ["structural", "data", "behavior"] as const satisfies readonly AnalysisStage[];
export const strictTraceStages = ["dataflow", "resources", "system"] as const satisfies readonly AnalysisStage[];
export const traceAnalysisStages = [...strictTraceStages, "completeness"] as const satisfies readonly AnalysisStage[];
export const localAnalysisStages = ["feasibility", "changes"] as const satisfies readonly AnalysisStage[];
export type GraphStage = typeof graphStages[number];

export const timeoutPhases = ["input", "cache", "compile", "check", "graphs", "formalization",
  "scenarios", "sensitivity", "mutations", ...traceAnalysisStages, "boundaries", ...localAnalysisStages,
  "termination", "exploration", "impact", "complexity", "minimize", "quality", "priorities"] as const;
export const timeoutAliases = {
  scenarios: ["gherkin", "coverage"],
  exploration: ["reachability", "counterexamples"],
  graphs: graphStages,
} as const satisfies Partial<Record<typeof timeoutPhases[number], readonly AnalysisStage[]>>;
export const timeoutPhaseNames = [...timeoutPhases, ...Object.values(timeoutAliases).flat()] as const;

export function isGraphStage(stage: string | undefined): stage is GraphStage {
  return graphStages.some(id => id === stage);
}

/** Экспорт и таймер должны учитывать один и тот же набор графов. */
export function graphPlan(stage: string | undefined, requireFormalization = false) {
  const compileOnly = !requireFormalization && (stage === "compile" || stage === "structural");
  const projection = compileOnly ? "structural" : isGraphStage(stage) ? stage : undefined;
  return {compileOnly, projection} as const;
}
