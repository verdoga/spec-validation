# Выбор проверок через общий CLI

Команда [`spec-validate`](../../../tools/validators/README.md) принимает
`--root DIR`. Без набора и явного выбора она проверяет всё, для чего
нашлись входные файлы.

| Найденные файлы | Что запускается |
|---|---|
| `.tsp` | `typespec` компилирует входы по отдельности с линтером. `contracts` проверяет их вместе, включая сценарии при наличии |
| `.feature` без `.tsp` | Автоматически выбирается этап `gherkin` для проверки синтаксиса и словаря. Явный `--strong` требует TypeSpec |
| `.dsl` | `structurizr` проверяет архитектуру. Нужны [Java и WAR](../../install.md#structurizr) |
| `.md` | `links` проверяет локальные ссылки, изображения и якоря |

## Одна проверка, этап или весь набор

```sh
node tools/validators/validate.mjs --root tools/contracts/examples/counters
node tools/validators/validate.mjs --root tools/contracts/examples/counters --check typespec --check contracts
node tools/validators/validate.mjs --root tools/contracts/examples/dispatch \
  --stage impact --target Parcel.Label.id --format json
```

- `--check NAME` оставляет только перечисленные проверки верхнего уровня.
  Повторите флаг для нескольких имён. `--check contracts` выбирает анализ
  контрактов с настройками набора или [полным режимом](strong.md) по умолчанию.
- `--stage NAME` запускает только указанный [этап контрактов](stages.md)
  и его зависимости. Это относится также к `--stage strong` и `--stage all`.
  Из проверок верхнего уровня вместе с ним допустима только `--check contracts`.
- [Селекторы](focus.md) `--operation`, `--state`, `--outcome` и `--rule`
  открывают отдельный `check`.
- `--strong` усиливает выбранную проверку контрактов. Если `contracts`
  нет в списке `--check` или действует `--skip contracts`, этот флаг
  ничего не меняет. Для выбранных контрактов без точек входа `.tsp`
  он даёт ошибку `MISSING_SPEC`, в том числе с `--skip gherkin`. Остальные параметры
  анализа контрактов требуют включить `contracts`. Для обычного анализа
  выберите `--stage all`. Чтобы сохранить остальные проверки проекта,
  используйте `--skip strong`.
- [`--skip NAME`](skips.md) исключает проверки из полного запуска.
  Перечень имён и зависимостей даёт `--list-skips`.
- [`--compare BEFORE AFTER`](compare.md) сравнивает сохранённые отчёты
  контрактов. Сравнение выполняется отдельно, без `--root` и `--suite`.

Чтобы разобрать правила одной операции, выполните команду на примере счётчиков.

```sh
node tools/validators/validate.mjs --root tools/contracts/examples/counters \
  --operation Meter.finish --format json
```

Ожидаются код `0`, единственный элемент `results` с `id: "contracts"`
и `report.focus.partial: true`. [`--limit`](limits.md) задаёт лимиты
логического анализа. С `--suite` вычислительные значения объединяются
[по ключам](suite.md#лимиты-в-наборе).

## Набор и точки входа

`--suite PATH` задаёт [набор JSON](suite.md). Без `--check` запускаются
все его разделы. Если набор содержит `typespec` и в проекте есть `.tsp`,
добавляется и `contracts`. Для явного отбора из набора через `--check`
нужен соответствующий раздел. Для `contracts` достаточно раздела `typespec`.

Без набора `--entry` меняет входы, сохраняя остальные применимые проверки.
Пути и маски `.tsp` относятся к `typespec` и `contracts`, `.dsl` —
к `structurizr`. Маски без однозначного расширения, например `'main.*'`,
доступны при проверке одних контрактов.

С набором передавайте `--entry` при отдельном запуске контрактов через
`--stage`, `--prepare`, `--prepared` или [селекторы](focus.md) без выбора
других проверок. Селекторы выбирают `check` и без явного `--stage check`.
Если в `contracts` не заданы `entries`, используются `typespec.entries`.
Этап `gherkin` проверяет сценарии и их JSON-фикстуры без TypeSpec.

Задавайте [именованные JSON-фикстуры](../gherkin/named-fixtures.md) через
повторяемый `--fixture NAME=FILE` от `--root` или через `contracts.fixtures`
от каталога набора. Одновременное указание двух источников даёт ошибку.

### Если точка входа не найдена

Код выхода зависит от того, где обнаружена ошибка. В таблице предполагается,
что в проекте есть `.tsp`, но файла `missing.tsp` нет.

| Параметры | Код выхода | Результат |
|---|---|---|
| `--entry missing.tsp --check typespec` | `1` | Внешняя проверка `typespec` не нашла точку входа |
| `--entry missing.tsp --check contracts` | `2` | CLI контрактов отклонил параметр. В `report.diagnostics` указан код `INPUT` |

В смешанном запуске ошибка внешней проверки также даёт код `1`, если
остальные проверки прошли. Например, при успешных `contracts` проверка
`structurizr` может сообщить об отсутствующем файле `.dsl`.

## Подготовка модели

`--prepare` выполняет `check` и при успехе создаёт [кеш](cache.md).
`--stage compile --prepare` сохраняет модель сразу после компиляции.
`--prepared` без `--check` запускает только контракты. Для совместного
запуска перечислите `--check contracts` и другие проверки. Кеш используется
только для контрактов. С селекторами или новыми лимитами `check` выполняется
на сохранённой модели. В примере [заявки](../design/example.md) проверяем
влияние изменения, затем все строгие требования, кроме наличия правил
у каждой операции.

```sh
(
set -eu
cli=tools/validators/validate.mjs
root=tools/contracts/examples/approval
work=$(mktemp -d)
file="$work/approval.cache"

node "$cli" --root "$root" --suite suite.json --prepare "$file"
node "$cli" --root "$root" --suite suite.json --prepared "$file" \
  --stage impact --target Approval.approve
node "$cli" --root "$root" --suite suite.json --prepared "$file" \
  --skip require-formalization --format json
node "$cli" --root "$root" --clear-cache "$file"
rmdir "$work"
)
```

В JSON найдите элемент `results` с `id: "contracts"`. Поле `report.stage`
показывает выполненный этап, `report.overrides` — изменённые настройки набора,
`report.cache` — статус кеша.
