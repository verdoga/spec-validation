# API Node.js

Из корня инструментария после установки npm-зависимостей можно вызвать ESM API.
У внешнего потребителя должен разрешаться локальный пакет
`@spec-validation/contracts` из `tools/contracts`.

```js
import { runValidation } from "@spec-validation/contracts";
import { MultiDirectedGraph } from "graphology";

const report = await runValidation({
  root: "tools/contracts/examples/dispatch",
  stage: "all",
  timeouts: { compile: 45, scenarios: 30 },
  thresholds: { operations: 100, sensitivity: 100 },
  graphs: true
});
if (!report.ok) throw new Error(JSON.stringify(report.diagnostics));
const data = MultiDirectedGraph.from(report.graphs.data);
console.log(data.order, data.size);
```

Передайте `root`, параметры [раздела contracts](suite.md) и по желанию
`timeouts` с [именами фаз](timeouts.md) и лимитами в секундах. Возвращается
[отчёт](report.md) как объект, в том числе при `TIMEOUT`. Некорректные
настройки дают исключение `InputError`.

## Повторный анализ

Для [работы с кешем](cache.md) передайте в `runValidation` одно из трёх
полей. В примере `file` — путь к отдельному файлу от текущего каталога.

| Вызов | Действие |
|---|---|
| `await runValidation({root, prepare: file})` | Выполнить `check`. При успехе проверить `cache.status === "created"` |
| `await runValidation({root, prepared: file, stage: "complexity"})` | Использовать модель и граф поведения, ожидается `reused` |
| `await runValidation({root, clearCache: file})` | Удалить файл этого проекта, ожидается `cleared`. Допустимо добавить только `timeouts` |

Если при подготовке передали `entries`, повторите выбор при анализе.
Для проверки всех требований используйте `{root, prepared: file, strong: true}`.

## Компоненты пакета

| Функция | Что возвращает |
|---|---|
| `await compileSpec({root, entries})` | [Модель](../decorators/structure.md) и структурный граф. В `entries` нужны конкретные файлы |
| `analyzeSpec(ir)` | `diagnostics`, `metrics`, графы `data`, `behavior` |
| `analyzeFormalization(ir, diagnostics)` | [Полнота формализации](formalization.md). Передайте диагностику `analyzeSpec` для исключения ошибочных правил |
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

У `runValidation` эти параметры называются `mutationKinds` и `mutationBudget`.
Порог задают через `thresholds: {mutations: 90}`.

При ручной сборке цепочки самостоятельно проверяйте `diagnostics` на каждом
этапе. Методы возвращают живые графы Graphology. Общий `runValidation`
выгружает их через `graph.export()` только по запросу.

## Анализ модели

Для отдельных вызовов используйте проверенный `ir` из `compileSpec`.
В `graphs` передайте живые графы `{structural, data, behavior, scenarios}`
от `compileSpec`, `analyzeSpec` и `runScenarios`. Последний граф опционален.
В `scenarios` передают массив сценариев после проверки той же модели.

| Экспорт | Назначение |
|---|---|
| `analysisStages` | Список [этапов](stages.md), входов и примеров |
| `analyzeImpact(ir, {graphs, targets, scenarios})` | Связь между типами, потоками, вызовами и наблюдениями |
| `expandImpact(impact, target)` | Подробная строка для цели, включая восстановление из [компактного JSON](../design/impact-compact.md) |
| `analyzeComplexity(ir, {graphs})` | Сложность графа вызовов и протоколов |
| `analyzeBoundaries(ir, scenarios, {strong})` | Границы и их покрытие |
| `exploreBehavior(ir, {boundaries, scenarios, depth, budget, strong})` | Поля `termination`, `reachability`, `counterexamples`, `diagnostics` |
| `minimizeScenarios(ir, scenarios, {boundaries, mutations, sensitivity, strong})` | Сокращённый набор, сохранённые обязательства и результат проверки |

Для общего режима передайте `strong: true` в `runValidation`.
Поле `budget` поиска в общем вызове называется `explorationBudget`.
