# Spec Validation

Spec Validation проверяет спецификации локально и в CI. Без запуска приложения
можно сверить сценарии Gherkin с контрактами TypeSpec, найти переходы без
примеров и узнать, какие операции затронет изменение поля.

[Первый запуск](#пользователю) · [Свой проект](#свой-проект) · [Команды](#выбор-проверок) · [Документация](#документация) · [Разработка](#разработчику)

| Что проверять | Что умеет валидатор |
|---|---|
| [TypeSpec](docs/inputs/typespec.md) | Компилирует спецификации, проверяет импорты, структуру моделей и примеры значений |
| [Контракты](docs/contracts/README.md) | Строит [три графа](docs/contracts/graphs/README.md) для анализа структуры, потоков данных и поведения. Проверяет достижимость состояний и ищет контрпримеры |
| Данные и состояние системы | Проверяет [передачу данных между вызовами](docs/contracts/design/dataflow.md), ищет [утечки ресурсов](docs/contracts/design/resources.md) и показывает [изменения состояния](docs/contracts/design/system.md) по шагам сценария |
| Правила состояния | Проверяет [происхождение данных в снимках](docs/contracts/decorators/state-flow.md), [исходы операций из заданного состояния](docs/contracts/decorators/protocol.md#какие-исходы-возможны-из-состояния) и [восстановление после сбоя публикации](docs/contracts/decorators/recovery.md) |
| Исходы и поля снимков | Ищет [выполнимые исходы](docs/contracts/design/feasibility.md) и проверяет [сохранность полей](docs/contracts/design/changes.md) по ветвям операций |
| [Полнота проверок](docs/contracts/design/completeness.md) | Показывает, где не хватает сведений для проверки структуры, данных или поведения. Эта оценка не меняет итог `strong` |
| [Gherkin на русском и английском](docs/contracts/gherkin/README.md) | Моделирует вызовы и смену состояний, измеряет покрытие и проверяет, заметят ли сценарии подмену правила |
| [План действий](docs/contracts/decorators/sequence.md) | Проверяет порядок вызовов, источники аргументов, остановку или паузу и сверяет выполненные действия с журналом |
| [Structurizr DSL](docs/inputs.md#structurizr) | Проверяет состав архитектурной модели, ищет циклы и запрещённые зависимости |
| [Markdown](docs/inputs.md#ссылки) | Находит битые ссылки на локальные файлы, изображения и заголовки |

## Пользователю

Нужны npm и Node.js 22.18+ в ветке 22 или 24.11+. Выполните команды из корня
репозитория. Первая установит зависимости и соберёт оба инструмента, вторая
проверит [пример со счётчиками](tools/contracts/examples/counters/).

```sh
npm ci
npm run --silent validate -- --root tools/contracts/examples/counters
```

Начало отчёта показывает результат компиляции и проверки контрактов.

```text
OK   typespec — TypeSpec 1.19.0, точек входа 1, исходников 1
OK   contracts — Этап strong
```

Два сценария покрывают все три перехода и обнаруживают 11 из 11
[подмен правил](docs/contracts/mutations/README.md). По умолчанию действует
[строгий режим](docs/contracts/cli/strong.md). Для каждой операции нужно
поведенческое правило или [обоснованное исключение](docs/contracts/decorators/formalization.md).

### Как проверить ожидаемый отказ

В [main.tsp](tools/contracts/examples/counters/main.tsp) предусловие `@requires`
разрешает запуск `Meter.start` только при нулевом показании счётчика.

```typespec
@snapshot(Reading, Id)
@transition(Phase.Idle, Phase.Active, void)
@requires(#{eq: #[#{path: "old.data.total"}, 0]})
@ensures(#{changed: "data.total"})
@ensures(#{unchanged: "data.unit"})
@ensures(#{eq: #[#{path: "new.data.total"}, #{path: "arg.amount"}]})
op start(id: Id, amount: uint32): void;
```

Во втором сценарии [meters.feature](tools/contracts/examples/counters/meters.feature)
начальное показание равно единице. Сценарий проходит, если валидатор обнаружит
ожидаемое нарушение предусловия `PRECONDITION_FAILED`.

```gherkin
# language: ru
Функция: Независимые счётчики
  Сценарий: Повторная инициализация с ненулевым показанием
    Дано снимок до bad = {"total":1,"unit":"m"}
    Когда вызываю Meter.start(id="a", amount=2) как bad
    Тогда снимок после bad = {"total":1,"unit":"m"}
    И нарушение PRECONDITION_FAILED
```

### Свой проект

Замените `../my-spec` путём к проекту и выполните команду из корня `spec-validation`.
Проверяйте только доверенные проекты, поскольку импорты TypeSpec могут загружать JavaScript.

```sh
npm run --silent validate -- --root ../my-spec --format json
```

Команда [`validate`](tools/validators/README.md) выбирает проверки по файлам
`.tsp`, `.feature`, `.dsl` и `.md`. Для `.feature` без TypeSpec автоматически
проверяются синтаксис и словарь Gherkin. Явный `--strong` для выбранных
контрактов требует `.tsp`.
Чтобы описать поведение операций, [подключите декораторы Spec](docs/contracts/decorators/README.md#подключение).
Для Structurizr нужны [Java и WAR](docs/install.md#structurizr).
Если точки входа и требования проекта заданы в [наборе JSON](docs/inputs.md),
укажите путь к нему от `--root` через `--suite suite.json`.

В отчёте JSON поле `ok` показывает общий итог, а `results` содержит результаты
проверок. При неверном `--root` или некорректном наборе `validate` возвращает
`ok: false` и `error` без `results`. О синтаксических ошибках в аргументах команда
сообщает в `stderr` даже с `--format json`.

Код выхода `0` означает успех, `1` — нарушение или сбой проверки,
`2` — ошибку параметров, корня проекта или входного набора.
Для [отсутствующей точки входа](docs/contracts/cli/validator.md#если-точка-входа-не-найдена)
код зависит от выбранной проверки.

### Выбор проверок

В `validate` параметр [`--check`](docs/contracts/cli/validator.md) выбирает одну
или несколько проверок. Команда [`contracts`](tools/contracts/README.md) работает
только с контрактами и сценариями.

```sh
# Проверить раздел TypeSpec из набора магазина
npm run --silent validate -- --root tools/validators/examples/inventory \
  --suite suite.json --check typespec

# Проверить ссылки в документации этого репозитория
npm run --silent validate -- --root . --check links

# Узнать, какие операции зависят от поля total
npm run --silent contracts -- --root tools/contracts/examples/counters \
  --stage impact --target Meter.Reading.total

# Получить журнал изменений для каждого сценария со счётчиками
npm run --silent validate -- --root tools/contracts/examples/counters \
  --stage system --format json

# Проверить исход операции из конкретного состояния после изменения правил
npm run --silent contracts -- --root tools/contracts/examples/dispatch \
  --operation Parcel.prepare --state Parcel.Phase.Queued --outcome Parcel.Label --format json

# Пропустить мутации и зависимое от них сокращение набора сценариев
npm run --silent contracts -- --root tools/contracts/examples/counters --skip mutations

# Проверить сохранность полей по ветвям операции
npm run --silent contracts -- --root tools/contracts/examples/counters --stage changes --format json
```

В обоих инструментах [`--stage`](docs/contracts/cli/stages.md) запускает только
выбранный этап проверки контрактов и его зависимости, а [`--skip`](docs/contracts/cli/skips.md)
исключает часть полной проверки. Флаг `--list` перечисляет проверки в `validate`
и этапы в `contracts`. В обоих CLI `--list-stages` показывает этапы,
а `--list-skips` — доступные отключения.

У [точечной проверки](docs/contracts/cli/focus.md) `focus.partial` равно `true`.
Выбранная область указана в `focus.scope` и `summary.scope.target`.
После исправления правила запустите проверку всего проекта.
[Вычислительные лимиты](docs/contracts/cli/limits.md) настраиваются через
`--limit NAME=INTEGER`, отдельно от времени в `--timeout`.

Для повторных запусков сохраните [модель в кеше](docs/contracts/cli/cache.md)
через `--prepare FILE`. Если TypeSpec компилируется, а правила дают ошибки,
сохраните модель командой `--stage compile --prepare FILE`. Флаг
`--prepared FILE` обходит повторную компиляцию, `--clear-cache FILE` удаляет кеш.

После ошибки правил `partialAnalysis` показывает, какие проверки продолжились
в [независимой части модели](docs/contracts/cli/partial-analysis.md). Этап
[`priorities`](docs/contracts/cli/priorities.md) связывает причины с пропущенными
проверками. Для CI сохраните отчёты в JSON и сравните их по файлам.

```sh
npm run --silent validate -- --compare before.json after.json --format json
```

Сравнение работает офлайн в обоих CLI. В `resolved` попадают сообщения,
снятые после перепроверки соответствующих целей. [Сравнение отчётов](docs/contracts/cli/compare.md)

### Документация

- [Установка и сборка](docs/install.md) · [Общий валидатор](tools/validators/README.md) · [Валидатор контрактов](tools/contracts/README.md)
- [Входные данные и схемы JSON](docs/inputs.md) · [Язык контрактов](docs/contracts/README.md) · [Словарь Gherkin RU / EN](docs/contracts/gherkin/vocabulary.md)
- [Команды](docs/contracts/cli/README.md) · [Анализ проекта](docs/contracts/design/README.md) · [Отчёт и пороги](docs/contracts/cli/report.md) · [Тайм-ауты](docs/timeouts.md) · [API Node.js](docs/contracts/cli/api.md)
- [Точечная проверка](docs/contracts/cli/focus.md) · [Исходы из состояния](docs/contracts/cli/focus-outcomes.md) · [Вычислительные лимиты](docs/contracts/cli/limits.md) · [Подготовка модели](docs/contracts/cli/cache.md)
- [Большие условия с повторяющимися частями](docs/contracts/conditions/large.md)
- [Матрица свидетельств по операциям](docs/contracts/cli/formalization.md#свидетельства-по-операциям) · [Заключение и сводка проверки](docs/contracts/cli/summary.md)
- [Частичная проверка](docs/contracts/cli/partial-analysis.md) · [План исправлений](docs/contracts/cli/priorities.md) · [Сравнение отчётов](docs/contracts/cli/compare.md)
- [Ширина входных контрактов](docs/contracts/design/input-width.md) · [Использование полей](docs/contracts/design/input-usage.md) · [Рост путей границ](docs/contracts/design/boundary-growth.md) · [Выполнимость исходов](docs/contracts/design/feasibility.md)

## Разработчику

Оба инструмента написаны на TypeScript и входят в npm workspaces. После правок
исходников `.mts` пересоберите исполняемые файлы `.mjs` и запустите проверки.

```sh
npm run build
npm run typecheck
npm test
```

[Руководство разработчика](docs/developer/README.md) · [Добавление проверок](docs/developer/extending.md) · [Тесты и профилирование](docs/developer/testing.md)
