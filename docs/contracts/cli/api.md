# API Node.js

`runValidation({root})` запускает [строгую проверку](strong.md) с обязательной
[формализацией операций](formalization.md). Тот же режим выбирают `strong: true`
и `stage: "strong"`.

После [установки](../../install.md) сохраните пример как `check.mts` в корне
инструментария и запустите `node check.mts`. Для другого проекта понадобится
локальный пакет `@spec-validation/contracts` из `tools/contracts`.

```ts
import { importGraph, runValidation, type ValidationOptions } from "@spec-validation/contracts";

const options: ValidationOptions = {
  root: "tools/contracts/examples/counters",
  timeouts: { compile: 45, scenarios: 30 },
  graphs: true
};
const report = await runValidation(options);
if (!report.ok || !report.graphs?.data) {
  throw new Error(JSON.stringify(report.diagnostics));
}
const data = importGraph(report.graphs.data);
console.log(data.order, data.size);
```

Пример выводит размеры [графа данных](../graphs/projections.md) — 31 узел и 38 рёбер.

## Выбор проверок

| Параметры | Результат |
|---|---|
| `requireFormalization: false` или `skip: ["require-formalization"]` | В `strong` пропуски правил видны в отчёте и сами по себе не мешают успеху |
| `stage: "all"`, `strong: false` или `skip: ["strong"]` | Обычный анализ с собственными порогами, фильтрами и бюджетами |
| `specOnly: true` | Без выбора этапа запускает `all` без Gherkin. Для `strong` используйте `skip: ["gherkin"]` |
| `stage: "check"` | Проверка TypeSpec и правил. Для обязательной формализации добавьте `requireFormalization: true` |

На этапах `all` и `strong` поле `skip` принимает непустой массив имён
[отключаемых проверок](skips.md), например `skip: ["mutations", "complexity"]`.
Пакет экспортирует массивы `skipNames` и `skipCatalog` с именами и зависимостями.
Результат содержит `skipped` и `skipReasons`, если были отключения.

Передайте `root`, параметры [раздела contracts](suite.md) и по желанию
`timeouts` с [именами фаз](timeouts.md) и лимитами в секундах. Возвращается
[отчёт](report.md) как объект, в том числе при `TIMEOUT`. Некорректные
настройки, например сочетание `stage: "all"` и `strong: true`, дают исключение `InputError`.

## Повторный анализ

Для [работы с кешем](cache.md) передайте в `runValidation` одно из трёх
полей. В примере `file` — путь к отдельному файлу от текущего каталога.

| Вызов | Действие |
|---|---|
| `await runValidation({root, prepare: file})` | Выполнить `check`. При успехе проверить `cache.status === "created"` |
| `await runValidation({root, prepared: file})` | Выполнить `strong` с обязательной формализацией на сохранённой модели |
| `await runValidation({root, prepared: file, stage: "complexity"})` | Использовать модель и граф поведения, ожидается `reused` |
| `await runValidation({root, clearCache: file})` | Удалить файл этого проекта, ожидается `cleared`. Допустимо добавить только `timeouts` |

Если при подготовке передали `entries`, повторите выбор при анализе.

## Компоненты пакета

| Функция | Что возвращает |
|---|---|
| `await compileSpec({root, entries})` | [Модель](../decorators/structure.md) и структурный граф. В `entries` нужны конкретные файлы |
| `analyzeSpec(ir)` | `diagnostics`, `metrics`, графы `data`, `behavior` |
| `groupConditionDiagnostics(diagnostics)` | [Группы ошибок условий](report.md), ссылающиеся по индексам на переданные диагностики. В `runValidation` эти группы уже доступны в поле `conditionGroups` |
| `analyzeFormalization(ir, diagnostics)` | [Полнота формализации и матрица свидетельств](formalization.md). Передайте диагностику `analyzeSpec` для исключения ошибочных правил |
| `importGraph(data)` | Направленный мультиграф из [экспорта отчёта](../graphs/README.md). Передайте один граф, например `report.graphs.data` |
| `graphMetrics(graph)` | Размеры и показатели структуры графа |
| `parseFeature(content, file)` | Сценарии и диагностика одного текста |
| `vocabulary` | Массив шаблонов EN и RU, их связей и примеров из `--vocabulary --format json` |
| `await runScenarios(ir, {root, features, thresholds})` | Сценарии, диагностика, покрытие и граф. В `features` — конкретные относительные пути, в `thresholds` — только восемь метрик покрытия. Передайте `null` вместо `ir` для разбора без типов |
| `simulate(ir, scenario)` | Одна проверенная трасса с её графом и диагностикой |
| `assessSensitivity(ir, scenarios, {budget})` | Результат повторного моделирования успешных трасс с изменёнными переходами |
| `mutationKinds` | Перечень допустимых [видов мутаций](../mutations/operators.md) |
| `assessMutations(ir, scenarios, {kinds, budget})` | [Сводка и результаты](../mutations/README.md) по видам. Третий аргумент необязателен. Передайте сценарии из успешного `runScenarios` для того же `ir` |
| `validateCondition`, `analyzeCondition`, `evaluateCondition` | [Проверки выражений](../conditions/README.md) |
| `validateExpression`, `expressionType`, `evaluateExpression` | Ошибки, тип и значение выражения. Экспорт `unknown` позволяет отличить неизвестное значение от `null` |

Для выбора видов и бюджета мутаций в `runValidation` используйте `mutationKinds`
и `mutationBudget`. Порог в 90% можно задать на отдельном этапе через
`{root, stage: "mutations", thresholds: {mutations: 90}}`.

При последовательном вызове функций проверяйте `diagnostics` после каждого
этапа. В `runValidation` для выгрузки графов вместе с обычным отчётом
укажите `graphs: true`. Проверяйте наличие нужного графа перед импортом.

## Анализ модели

Для отдельных вызовов используйте проверенный `ir` из `compileSpec`.
В `graphs` передайте графы `{structural, data, behavior, scenarios}`
от `compileSpec`, `analyzeSpec` и `runScenarios`. Последний граф опционален.
В `scenarios` передают массив сценариев после проверки той же модели.

| Экспорт | Назначение |
|---|---|
| `analysisStages` | Список [этапов](stages.md), входов и примеров |
| `analyzeDataFlow(ir, {scenarios, graph})` | [Связи входов, результатов и передач данных](../design/dataflow.md), тип `DataFlowReport` |
| `missingDataFlow(dataflow)` | Генератор статических пропусков входов и результатов. В режиме `compact` восстанавливает записи из `missingIndex`. При исчерпании поиска проверяйте [статус группы](report.md#данные-и-состояние-системы) |
| `analyzeResources(ir, {scenarios, graph})` | [Использование ресурсов и события](../design/resources.md), тип `ResourceReport` |
| `analyzeSystem(ir, {scenarios, graph, events, eventsPartial})` | [Журнал состояния системы](../design/system.md), тип `SystemReport`. Для событий ресурсов передайте `events` и `eventsPartial` из `analyzeResources` |
| `systemStateAt(report, scenarioId, position)` | [Состояние системы к выбранному шагу](../design/system.md). В `report` передайте раздел `system` |
| `analyzeCompleteness(ir, options)` | [Оценка полноты проверок](../design/completeness.md), тип `CompletenessReport`. Необязательные `CompletenessOptions` принимают `diagnostics` из `analyzeSpec`, `scenarios` и `graph` из `runScenarios`, готовые `dataflow`, `resources` и список `skip` |
| `analyzeImpact(ir, {graphs, targets, scenarios})` | Связь между типами, потоками, вызовами и наблюдениями |
| `expandImpact(impact, target)` | Подробная строка для цели, включая восстановление из [компактного JSON](../design/impact-compact.md) |
| `analyzeComplexity(ir, {graphs})` | Сложность графа вызовов и протоколов |
| `analyzeBoundaries(ir, scenarios, {strong})` | Границы и их покрытие |
| `exploreBehavior(ir, {boundaries, scenarios, depth, budget, strong})` | Поля `termination`, `reachability`, `counterexamples`, `diagnostics` |
| `minimizeScenarios(ir, scenarios, {boundaries, mutations, sensitivity, strong})` | Сокращённый набор, сохранённые обязательства и результат проверки |

Поле `budget` поиска в общем вызове называется `explorationBudget`.

В `analyzeDataFlow`, `analyzeResources` и `analyzeSystem` второй аргумент
необязателен. Для анализа с Gherkin передайте `scenarios` и `graph` из
одного вызова `runScenarios`. При полном запуске `runValidation` сам
передаёт события из `resources` в `system`.

В `analyzeCompleteness` параметр `specOnly: true` отключает наблюдения
по трассам. При [допустимых ошибках статической проверки](report.md#полнота-проверок)
передайте `checkError: true` и `diagnostics` из `analyzeSpec` той же модели.
Для автоматического выбора режима используйте `runValidation`.
