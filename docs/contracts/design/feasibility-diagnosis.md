# Почему выполнимость исхода осталась неизвестной

При `status: "unknown"` код в `reason` описывает итог проверки исхода.
Поле `diagnosis.category` показывает, что обнаружено при анализе.
Для короткого обзора смотрите текстовый отчёт любого CLI. Для причины по
конкретному исходу и координат правил запросите JSON.

```sh
node tools/contracts/src/cli.mjs --root tools/contracts/examples/counters \
  --stage feasibility --format json
node tools/validators/validate.mjs --root tools/contracts/examples/counters \
  --stage feasibility --format json
```

В отдельном CLI откройте `feasibility.results[].diagnosis`. В общем CLI
выберите запись с `id: "contracts"` в `results` и откройте
`report.feasibility.results[].diagnosis`. В той же записи исхода
`conditionObservations.entries` показывает [наблюдения по условиям](feasibility-conditions.md)
с фазой, правилом, местом в выражении и состоянием, где они доступны.

| Категория | Что обнаружено |
|---|---|
| `resource-limit` | Достигнут предел вычислений или размера. В `diagnosis.limits` указаны код и фаза |
| `incomplete-context` | Проверке требуются данные, переход или наблюдения за обязательствами, например дочерний вызов |
| `invalid-contract` | Обнаружено некорректное условие, модель или конфликт объявлений исхода |
| `potential-conflict` | Проверенные по типам и ограничениям кандидаты отклонены вычисленными условиями или охранами. `rejectedCandidates` показывает число отклонённых комбинаций |
| `no-example` | Генератор не построил допустимый пример, и проверка не получила основания выделить одну из остальных категорий |

Предел имеет приоритет при выборе категории. Если анализ успел отклонить
проверенные кандидаты до достижения предела, число отклонений также
доступно в `rejectedCandidates`. Счётчик измеряет комбинации из выборки и
может включать одинаковые значения из разных комбинаций. По
`potential-conflict` проверьте совместимость условий. Даже корректный
контракт может допускать примеры за пределами конечной выборки. Все пять
категорий сохраняют статус исхода `unknown` и прежние требования режима
[`strong`](../cli/strong.md). Доказанные исключения по-прежнему имеют
статус `impossible` и свои основания в `rules` и `states`.

## Как читать достигнутый предел

`unknownSummary.counts` распределяет все неизвестные исходы по категориям.
`unknownSummary.limits` группирует пределы по `code` и `phase`.
В каждой строке `outcomes` учитывает каждый затронутый исход один раз.
В `threshold` указан действующий числовой порог, если он определён.
`option` называет [настраиваемый лимит](../cli/limits.md).

Для `condition-evaluation-observations` сводка группирует исходы также по
фактическому `threshold`. При достижении разных порогов одна пара `code` и
`phase` может занимать несколько строк. Строка получает
`option: "condition-work"`, когда порог равен действующему `condition-work`.
В `diagnosis.limits` отдельного исхода сохраняется пара `{code, phase}`.
[Наблюдения за сравнениями](../conditions/context.md#наблюдения-за-сравнениями)

| Источник | Коды и фазы |
|---|---|
| Доступная работа | `global-work` действует на весь этап, `operation-work` на одну операцию. Фаза показывает, где исчерпана работа, например `prepare`, `outcome-proof` или `state-proof` |
| Объём модели | `operation-rules`, `operation-parameters` и `operation-protocols` действуют на `prepare`. `operation-outcomes` относится к `outcome`, а `protocol-states` к `state` |
| Проверка и вычисление условий | `condition-nodes`, `condition-work` и `condition-depth` относятся к проверке формы. `condition-active-depth` и `condition-function-parameters` относятся к раскрытию и форме функций. `condition-evaluation-work` и `condition-evaluation-text-work` обозначают базовый и увеличенный бюджеты вычисления. Другие коды `condition-evaluation-*` описывают пределы наблюдений и операторов, например на размер диапазона или разрядность точного числа |
| Проекция и перебор | `proof-depth` и `proof-type-index-work` относятся к доказательствам. `operation-search-work` делится между исходами операции, `outcome-search-work` относится к одному исходу. `candidate-combinations` ограничивает число испытуемых комбинаций |
| Значения и образцы | `fixture-*` относится к базовой фикстуре, `sample-*` к подсказкам и первичным образцам, `expanded-sample-*` к расширенной выборке. Фаза указывает, строились ли аргументы, результат или снимок. `normalization-*`, `value-*` и `candidate-value-work` относятся к проверке значений. `pattern-test` и `pattern-search` обозначают фиксированные защиты проверки или поиска строк по шаблону |

Если в агрегате указан `option: "outcome-work"`, сравните оба отчёта
с тем же проектом, изменив соответствующий предел, например так.

```sh
node tools/contracts/src/cli.mjs --root tools/contracts/examples/counters \
  --stage feasibility --limit outcome-work=60000 --format json
node tools/validators/validate.mjs --root tools/contracts/examples/counters \
  --stage feasibility --limit outcome-work=60000 --format json
```

У общего бюджета этапа, предела числа состояний и предела размера
фикстуры свои фиксированные границы. Фиксированный предел в 192 комбинации
действует вместе с бюджетом поиска исхода до 2200 шагов. Проверка одного
кандидата стоит как минимум 16 шагов. После расхода на запуск поиска
в пределах 2200 шагов остаётся максимум 136 попыток.
`--timeout feasibility=30` управляет
временем выполнения, отдельно от вычислительных лимитов.

## Как читать наблюдения

Наблюдение `before false` с `condition.expressionPath: "$"` указывает, какое
предусловие отклонило проверенный кандидат. `guard false` показывает
охрану, а `protocol`, `from` и `to` указывают переход. Запись
`snapshot-before scope-unavailable` означает, что для снимка не получено
наблюдение нужного экземпляра. Если причина связана с доступным
контекстом, сопоставьте запись с объявлением снимка или вызова и областью
вычисления условия.

При `examplesTruncated: true` часть исходов отсутствует в `results`.
`diagnosesTruncated` и `conditionObservationsTruncated` отмечают сокращение
деталей для сохранённых исходов. Текст выводит до трёх пределов и двух
наблюдений по примеру. При сокращении он указывает, где найти сохранённые
записи в JSON. Агрегаты учитывают все неизвестные исходы.

[Выполнимость исходов](feasibility.md) · [Наблюдения по условиям](feasibility-conditions.md)
