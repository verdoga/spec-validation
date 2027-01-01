# Общий валидатор спецификаций

[Установка и сборка](../../docs/install.md) · [Формат данных](../../docs/inputs.md) · [Контракты](../../docs/contracts/README.md)

`spec-validate` проверяет доверенный проект по пути `--root DIR`. Проверки
читают исходники и не исправляют их. Для записи или удаления кеша
контрактов предназначены отдельные [команды](../../docs/contracts/cli/cache.md).

## Запуск

Выполните из корня инструментария после `npm ci`.

```sh
node tools/validators/validate.mjs --list
node tools/validators/validate.mjs --list-skips
node tools/validators/validate.mjs --root tools/contracts/examples/counters
node tools/validators/validate.mjs --root tools/validators/examples/inventory --suite suite.json --check typespec
node tools/validators/validate.mjs --root tools/contracts/examples/dispatch --stage graphs --format json
node tools/validators/validate.mjs --root tools/contracts/examples/counters --stage changes --format json
node tools/validators/validate.mjs --root . --check links
```

Без ограничений запускаются все применимые проверки. Для `.tsp` это
`typespec` и `contracts`, для `.dsl` — `structurizr`, для `.md` — `links`.
При наличии `.feature` без TypeSpec автоматически проверяются синтаксис и
словарь Gherkin. Явный `--strong` для выбранных контрактов требует `.tsp`
и при их отсутствии даёт `MISSING_SPEC`. Для контрактов по умолчанию действует [строгий режим](../../docs/contracts/cli/strong.md)
с обязательной формализацией операций.

| Задача | Параметры |
|---|---|
| Загрузить [набор проверок](../../docs/inputs.md) | `--suite PATH` относительно корня проекта или абсолютный путь |
| Выбрать проверку верхнего уровня | `--check NAME`. Повторите для нескольких проверок |
| Выбрать только [этап контрактов](../../docs/contracts/cli/stages.md) | `--stage NAME` |
| [Проверить одну область контрактов](../../docs/contracts/cli/focus.md) | `--operation`, `--state`, `--outcome` или `--rule` |
| Задать пути или маски от корня проекта | `--entry PATTERN` для входов, `--feature PATTERN` для сценариев |
| Подключить [JSON-фикстуру сценария](../../docs/contracts/gherkin/named-fixtures.md) | Повторяемый `--fixture NAME=FILE` от корня проекта или `contracts.fixtures` в наборе |
| Отключить часть [проверок](../../docs/contracts/cli/skips.md) | Повторяемый `--skip NAME`. Список даёт `--list-skips` |
| Усилить выбранные контракты | `--strong` |
| Проверить обязательства операций на отдельном этапе | `--require-formalization` |
| Выполнить обычный анализ без Gherkin | `--spec-only` |
| Ограничить [время](../../docs/timeouts.md) | `--timeout NAME=SECONDS` |
| Настроить [вычислительные лимиты](../../docs/contracts/cli/limits.md) | Повторяемый `--limit NAME=INTEGER` для разных имён |
| Получить справку | `--help`, `--list`, `--list-stages`, `--list-skips` или `--vocabulary` |
| Сравнить сохранённые отчёты | [`--compare BEFORE AFTER --format json`](../../docs/contracts/cli/compare.md) |

[Выбор проверок с набором и кешем](../../docs/contracts/cli/validator.md)
показывает, как совместить параметры. Для проверки архитектуры отдельно
[установите WAR](../../docs/install.md#structurizr).

## Результат

| Код | Значение |
|---|---|
| `0` | Все запрошенные проверки прошли |
| `1` | Найдено нарушение или проверку не удалось завершить |
| `2` | Некорректны параметры, корень проекта или входной набор |

При [отсутствующей точке входа](../../docs/contracts/cli/validator.md#если-точка-входа-не-найдена)
`--check typespec` возвращает `1`, а `--check contracts` — `2` с диагностикой `INPUT`.

Текстовые сообщения об успехе идут в stdout, ошибки — в stderr.
Для автоматизации передайте `--format json`. При запуске через npm используйте
`npm run --silent validate -- …`, чтобы в stdout поступил только JSON.

Поле `ok` даёт общий результат. В `results` у каждой проверки есть `id`,
`ok` и `message`. Элемент `contracts` содержит [отчёт](../../docs/contracts/cli/report.md)
в `report`. Отключения показаны в `skipped` и `skipReasons`.
Если после ошибки часть проверок продолжилась, смотрите
[`report.partialAnalysis`](../../docs/contracts/cli/partial-analysis.md).
Ошибка входного набора возвращает `ok: false` и `error`. При
[тайм-ауте](../../docs/timeouts.md) схемы в `results` приходит ошибка
`TIMEOUT` с `id: "schema"`. Синтаксические ошибки аргументов CLI выводит в stderr.

[Условия и примеры TypeSpec](../../docs/inputs.md) · [Контракты и сценарии](../../docs/contracts/README.md)
