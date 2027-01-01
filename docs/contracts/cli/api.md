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
| `stage: "feasibility"` или `stage: "changes"` | [Выполнимость исходов](../design/feasibility.md) или [сохранность снимков](../design/changes.md) по TypeSpec |
| `stage: "priorities"` | [План исправлений](priorities.md). Для оценки без Gherkin добавьте `specOnly: true` |
| `operation`, `state`, `outcome`, `rule` | [Точечная проверка](focus.md) выбранной области на `check` |

На этапах `all` и `strong` поле `skip` принимает непустой массив имён
[отключаемых проверок](skips.md), например `skip: ["mutations", "complexity"]`.
Пакет экспортирует массивы `skipNames` и `skipCatalog` с именами и зависимостями.
Результат содержит `skipped` и `skipReasons`, если были отключения.

Передайте `root`, параметры [раздела contracts](suite.md) и по желанию
`timeouts` с [именами фаз](timeouts.md) и лимитами в секундах. Возвращается
[отчёт](report.md) как объект, в том числе при `TIMEOUT`. Некорректные
настройки, например сочетание `stage: "all"` и `strong: true`, дают исключение `InputError`.
После успешной компиляции и блокирующих ошибок правил выбранные проверки
автоматически продолжаются в [доступной области](partial-analysis.md).
Смотрите `partialAnalysis` и `summary.verification.checks`, даже если `ok` равен `false`.

При `TIMEOUT` последнее наблюдение доступно в `report.progress`. При аварии
после запуска `runValidation` отклоняет обещание с `ValidationInterrupted`,
если известна хотя бы фаза. `error.progress` содержит ту же структуру,
а `error.cause` сохраняет исходную ошибку, полученную вызывающим потоком.
Второй аргумент `runValidation` может принимать функцию `progress` для
получения [отметок](timeouts.md#как-читать-результат) во время работы.

```ts
const report = await runValidation({ root, stage: "boundaries", timeouts: { boundaries: 30 } }, {
  progress: ({ phase, operation, completed, total }) => {
    if (operation !== undefined) console.error(phase, operation, completed, total);
  }
});
if (report.progress) console.error(report.progress);
```

## Селекторы и лимиты

В `runValidation` допустимы те же [сочетания селекторов](focus.md#совместимые-параметры),
что и в CLI. Поля `operation`, `state`, `outcome` и `rule` задавайте на верхнем
уровне объекта. `limits` принимает частичный объект с именами `condition-nodes`,
`condition-work`, `condition-depth` и `outcome-work`. Пороговые значения
доступны как `defaultLimits` и `maxLimits`. В `strong` снижение относительно
`defaultLimits` даёт `InputError`.

Сохраните пример в корне инструментария как `check-outcome.mts` и запустите
`node check-outcome.mts`. Первый отчёт содержит `stage: "check"`,
`focus.partial: true`, `limits` и `usage`. Второй запуск выбирает отдельное
правило перехода из первого отчёта. Оба завершаются с `ok: true`.

```ts
import { runValidation } from "@spec-validation/contracts";

const root = "tools/contracts/examples/dispatch";
const entries = ["main.tsp"];
const operation = "Parcel.prepare";
const report = await runValidation({
  root, entries, operation,
  state: "Parcel.Phase.Queued", outcome: "Parcel.Label",
  limits: { "outcome-work": 60000 }, timeouts: { check: 30 },
});
console.log(report.summary?.scope, report.usage?.["outcome-work"]);
const rule = report.focus?.selectedRules[0];
if (!report.ok || !rule) throw new Error(JSON.stringify(report.diagnostics));

const checked = await runValidation({ root, entries, operation, rule });
if (!checked.ok) throw new Error(JSON.stringify(checked.diagnostics));
console.log(checked.focus?.scope, checked.focus?.dependencyErrors);
```

Для поиска правила по владельцу и исходному расположению читайте `rules`
в [результате `compileSpec`](focus.md#поиск-идентификатора-правила). Для ответа
об исходе смотрите также [`transitionOutcomes`](focus-outcomes.md). При
достигнутом пределе сверяйте диагностику с [`usage`](limits.md#как-измерить-расход).

## Повторный анализ

Для [работы с кешем](cache.md) передайте в `runValidation` одно из трёх
полей. В примере `file` — путь к отдельному файлу от текущего каталога.

| Вызов | Действие |
|---|---|
| `await runValidation({root, prepare: file})` | Выполнить `check`. При успехе проверить `cache.status === "created"` |
| `await runValidation({root, stage: "compile", prepare: file})` | Сохранить скомпилированную модель, если правила ещё не проходят `check` |
| `await runValidation({root, prepared: file})` | Выполнить `strong` с обязательной формализацией на сохранённой модели |
| `await runValidation({root, prepared: file, operation: "Meter.finish", limits: {"outcome-work": 60000}})` | Проверить операцию в модели счётчиков с новым лимитом, ожидается `reused` и `focus.partial: true` |
| `await runValidation({root, prepared: file, stage: "complexity"})` | Использовать модель и графы структуры и поведения, ожидается `reused` |
| `await runValidation({root, prepared: file, stage: "changes", timeouts: {changes: 30}})` | Проверить сохранность снимков на сохранённой модели, ожидается `reused` |
| `await runValidation({root, clearCache: file})` | Удалить файл этого проекта, ожидается `cleared`. Допустимо добавить только `timeouts` |

Если при подготовке передали `entries`, повторите выбор при анализе.
Для модели, сохранённой на этапе `compile`, для нового набора лимитов
или при селекторах `check` выполняется по сохранённой модели.

## Компоненты пакета

| Функция | Что возвращает |
|---|---|
| `await compileSpec({root, entries})` | [Модель](../decorators/structure.md) и структурный граф. В `entries` нужны конкретные файлы |
| `analyzeSpec(ir)` | Статические `diagnostics`, `usage`, метрики и графы `data`, `behavior` по всей модели |
| `analyzeSpec(ir, {operation})` | `focus`, статические `diagnostics`, `usage`, локальные графы `data`, `behavior` и их метрики. `metrics.structural` равен `null`. |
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

При передаче шагов напрямую в `simulate` тип `StateFlowOpenStep` задаёт
[проверку открытой передачи](../decorators/state-flow.md). В конец `steps`
добавьте `{action: 'stateFlowOpen', alias: 'first', field: 'pending'}` после
наблюдений до и после вызовов. Для каждой записи укажите псевдоним вызова,
где сработал `store`, и путь в снимке без префикса `new.data.`.

Для выбора видов и бюджета мутаций в `runValidation` используйте `mutationKinds`
и `mutationBudget`. Порог в 90% можно задать на отдельном этапе через
`{root, stage: "mutations", thresholds: {mutations: 90}}`.

При последовательном вызове функций проверяйте `diagnostics` после каждого
этапа. В `runValidation` с селекторами `metrics` остаётся пустым объектом,
а `graphs: true` даёт `InputError`. Чтобы выгрузить общие графы с отчётом,
передайте `graphs: true` в запуске без селекторов. Проверяйте наличие нужного
графа перед импортом.

## Анализ модели

Для отдельных вызовов используйте проверенный `ir` из `compileSpec`.
Для матрицы свидетельств, оценки полноты и анализа общих графов берите
`analyzeSpec(ir)` без селекторов. В `graphs` передайте графы
`{structural, data, behavior, scenarios}` от `compileSpec`, `analyzeSpec`
и `runScenarios`. Последний граф опционален. В `scenarios` передавайте
массив сценариев после проверки той же модели.

Для локального графа вызовите `analyzeSpec` с селекторами. Сохраните пример
в корне инструментария как `inspect-model.mts` и запустите `node inspect-model.mts`.

```ts
import { analyzeSpec, compileSpec, normalizeLimits, withComputeLimits } from "@spec-validation/contracts";

const ir = await compileSpec({ root: "tools/contracts/examples/dispatch", entries: ["main.tsp"] });
if (ir.diagnostics.some(item => item.severity === "error")) {
  throw new Error(JSON.stringify(ir.diagnostics));
}
const focus = { operation: "Parcel.prepare", state: "Parcel.Phase.Queued", outcome: "Parcel.Label" };
const analysis = withComputeLimits(normalizeLimits({ "outcome-work": 60000 }), () => analyzeSpec(ir, focus));
console.log(analysis.focus?.scope, analysis.metrics.structural, analysis.behavior.size);
```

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
| `analyzeFeasibility(ir)` | Выполнимость исходов, тип `FeasibilityReport` |
| `analyzeChanges(ir, {compact: true})` | Сохранность полей снимков, тип `ChangesReport`. Второй аргумент необязателен |
| `expandChanges(changes, operation)` | Генератор строк `ChangesResult` для обоих форматов. Фильтр по полному имени операции необязателен |
| `analyzePriorities(ir, report)` | Причины и оценка прироста, тип `PrioritiesReport`. Передавайте модель и отчёт одного запуска |
| `compareReports(before, after)` | Сравнение двух объектов отчёта, тип `ReportComparison`. Допустима обёртка общего валидатора |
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

## Выполнимость, снимки и сравнение

Выполните этот пример из корня инструментария как `.mts`. В первом выводе
ищите `new.data.unit` со статусом `preserved`. Сравнение одинаковых отчётов
даёт `0` исправленных причин.

```ts
import { compareReports, expandChanges, runValidation } from "@spec-validation/contracts";

const root = "tools/contracts/examples/counters";
const before = await runValidation({ root, stage: "changes", timeouts: { changes: 30 } });
if (before.changes && "results" in before.changes) {
  for (const row of expandChanges(before.changes, "Meter.start")) {
    console.log(row.newPath, row.status, row.reason);
  }
}
const after = await runValidation({ root, stage: "changes", timeouts: { changes: 30 } });
console.log(compareReports(before, after).resolvedGroups);
```

Для анализа выполнимости через `runValidation` задайте `stage: "feasibility"`
и прочитайте `report.feasibility`. Для плана исправлений задайте
`stage: "priorities"` и прочитайте `report.priorities`. При прямом вызове
анализаторов используйте модель из `compileSpec`, сверив диагностику
компиляции и `analyzeSpec`. Бюджеты прямых вызовов можно задавать через
`withComputeLimits(normalizeLimits(limits), callback)`.

`compareReports` принимает объекты из `runValidation` или результат
`JSON.parse` для сохранённых [отчётов](compare.md). Ошибка структуры отчёта
даёт `TypeError`. Для сравнения больших файлов используйте `--compare`.
CLI проверяет JSON потоком и принимает до 4 ГиБ на файл и до 256 МиБ
после исключения массивов `boundaries.points` и `boundaries.missing`.
[Все пределы чтения файлов](compare.md#пределы-чтения-файлов)

## Большие отчёты о границах

У крупных отчётов массивы `boundaries.points`, `boundaries.missing` и
`boundaries.unsupported` могут читать записи из сжатых блоков. Для чтения
используйте `length`, индексы, `for…of` или читающие методы массива.
Обрабатывайте записи по одной, чтобы сохранить преимущество по памяти.
При повторном чтении одной записи ссылочная идентичность объектов
не гарантируется. Для поиска записи используйте сравнение по `id`
или другим полям в `find` и `findIndex`. Методы `includes` и `indexOf`
для объектов сравнивают ссылки.
Компактные массивы доступны для чтения. Если нужна изменяемая копия или
передача через `structuredClone`, сначала явно создайте обычный массив.
Для выгрузки полного большого отчёта используйте CLI с `--format json`.
