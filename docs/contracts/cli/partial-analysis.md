# Проверка независимой части после ошибки

Если TypeSpec скомпилировался, но статическая проверка отклонила правило,
валидатор автоматически продолжает выбранные проверки там, где их входы
и зависимости исправны. Это работает в обоих CLI и в `runValidation`.
Исходная ошибка остаётся в `diagnostics`, общий `ok` равен `false`, код
выхода — `1`. При ошибке компиляции без пригодной модели можно проверить
синтаксис и словарь доступных сценариев.

## Как читать области проверки

В тексте отчёта ищите строки «Связанная область после ошибок» и «Локальная
область после ошибок». В JSON откройте `partialAnalysis`, в общем CLI —
`results[].report.partialAnalysis` у `id: "contracts"`.

| Поле | Значение |
|---|---|
| `operations`, `protocols`, `rules` | Декларации, доступные для анализа с учётом зависимостей |
| `sections` | Проверки, запущенные в связанной области. Среди них могут быть трассы, повторы, анализ зависимостей и путей |
| `local`, `localSections` | Область и запущенные проверки, которым достаточно локальных условий и сигнатур. Здесь могут продолжиться `boundaries`, `feasibility`, `changes`, `complexity.inputWidth` и `complexity.inputUsage`, даже если связанный анализ заблокирован |
| `blockedOperations`, `blockedProtocols` | Исключённые цели с `id` и ссылкой `cause` на запись в `causes` той же области |
| `blockedScenarios`, `blockedImpactTargets` | Сценарии и явно запрошенные цели влияния, исключённые по причинам связанной области |
| `blockedScenarioPaths` | [Кратчайшие пути от заблокированных сценариев до диагностик](scenario-blocking.md) |
| `scenarioReplays` | [Результаты диагностического повтора на локальных контрактах](scenario-blocking.md#диагностический-повтор) |
| `coverage` | Покрытие по связанным и проверенным сценариям в доступной области. Общий показатель `coverage` может остаться `not-evaluated` |

Индексы `cause` и `causes[].dependencies` начинаются с нуля. Запись причины
содержит `diagnosticIndices`, которые ссылаются на исходные `diagnostics`
текущего отчёта. У `local` собственный массив `causes`. Статус области
`partial` означает, что есть доступные декларации, а `blocked` означает,
что доступная часть пуста. При `scope: "unknown"` ошибку нельзя безопасно
привязать к цели. `globalBarrier` указывает общую причину. Сверяйте
`summary.verification.checks` и `summary.omissions` для выбранного этапа.

Статусы, графы и счётчики верхнего уровня могут описывать исходную модель
или отдельную фазу. Для выводов по ограниченной области смотрите список
запущенных этапов, их `status` и `reason`. Оценки по связанным сценариям
имеют знаменатель только в этой области.

В `complexity` графовые метрики и верхний `status` относятся к связанной
части. [Измерения входных контрактов](../design/input-width.md) и обращения
к полям указывают свою область в `scope`. Сверяйте число операций по
`complexity.inputWidth.operations` и `complexity.inputUsage.operationCount`.

## Два независимых раздела

В `main.tsp` проекта с подключённым `@spec-validation/contracts` опишите
две операции. У `Archive.store` условие обращается к отсутствующему параметру.

```typespec
import "@spec-validation/contracts";
using Spec;

namespace Dispatch {
  @requires(#{gt: #[#{path: "arg.count"}, 1]})
  op close(count: int32): void;
}

namespace Archive {
  @requires(#{path: "arg.missing"})
  op store(enabled: boolean): void;
}
```

Добавьте `checks.feature` в тот же проект.

```gherkin
Feature: Independent operations
  Scenario: Close a dispatch
    When I call Dispatch.close(count=2) as closed
    Then closed is void
  Scenario: Store a record
    When I call Archive.store(enabled=true) as saved
    Then saved is void
```

```sh
node tools/contracts/src/cli.mjs --root ./project --stage all --format json
node tools/validators/validate.mjs --root ./project --stage scenarios --format json
```

Подставьте путь к проекту вместо `./project`. В обоих запусках ожидаются
код `1`, `condition.path` и `Archive.store` в `blockedOperations`. Сценарий
`Close a dispatch` получает `passed`, а `Store a record` остаётся `parsed`
и перечислен в `blockedScenarios`. Чтобы проверить влияние общей зависимости,
добавьте в обе сигнатуры параметр одного модельного типа с ошибочным
инвариантом и обновите вызовы. Обе зависимые операции окажутся заблокированы.

[Пропуски в сводке](summary.md#пропущенные-и-незавершённые-проверки) · [План исправлений](priorities.md)
