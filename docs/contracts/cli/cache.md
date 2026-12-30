# Подготовка модели и графов

Чтобы повторять проверку без компиляции TypeSpec, сначала запустите
`--prepare FILE`, затем указывайте `--prepared FILE`. Команды поддерживают
`spec-contracts`, [общий валидатор](validator.md) и [API](api.md#повторный-анализ).
Подготовленная модель может хранить одинаковые части большого условия
совместно. Пример включает повторную проверку одного правила по кешу.
[Большие условия](../conditions/large.md#пример-проверки)

## От проверки связей до строгого режима

Из корня инструментов запустите команды на
[модели счётчиков](../../../tools/contracts/examples/counters/).

```sh
(
set -eu
cli=tools/contracts/src/cli.mjs
root=tools/contracts/examples/counters
work=$(mktemp -d)
file="$work/counters.cache"

node "$cli" --root "$root" --entry main.tsp --prepare "$file" --timeout cache=30 --format json
node "$cli" --root "$root" --entry main.tsp --prepared "$file" --stage check --format json
node "$cli" --root "$root" --entry main.tsp --prepared "$file" --stage check \
  --limit condition-work=200000 --format json
node "$cli" --root "$root" --entry main.tsp --prepared "$file" --operation Meter.finish \
  --state Meter.Phase.Active --outcome Meter.Refused --limit outcome-work=60000 --format json
node "$cli" --root "$root" --entry main.tsp --prepared "$file" --stage mutations \
  --feature meters.feature --mutation-budget 100
node "$cli" --root "$root" --entry main.tsp --prepared "$file" --stage changes \
  --timeout changes=30 --format json
node "$cli" --root "$root" --entry main.tsp --prepared "$file" --format json
node "$cli" --root "$root" --clear-cache "$file" --format json
rmdir "$work"
)
```

1. `--prepare` выполняет `check` без Gherkin. Только после успеха создаётся
   файл с моделью и результатами проверки. Можно добавить `--stage check`
   и `--require-formalization`.
   При подготовке нельзя передавать `--strong`, `--skip` и селекторы.
   Первая команда даёт `cache.status: "created"` и записывает `usage`.
2. `--prepared` проверяет [актуальность файла](cache-validity.md).
   С теми же лимитами полный `check` берёт результаты и замер из кеша.
   Со сменой лимитов или [селектором](focus.md) нужный `check` выполняется
   заново по сохранённой модели. Во всех этих запусках ожидаются код `0`
   и `cache.status: "reused"`. В запуске с селектором также ожидается
   `focus.partial: true`. Значения `limits` берутся из текущей команды
   или набора, затем из значений по умолчанию. Файл кеша не меняется.
3. Сценарии читаются заново. Можно менять `--feature`, цели и бюджеты
   в пределах выбранного [этапа](stages.md).
   Без выбора этапа действуют [полные проверки](strong.md) или настройки
   набора. На этапах `all` и `strong` доступны [отключения](skips.md).
   Для `feasibility`, `changes` и `priorities` используйте `--prepared` с
   нужным `--stage`. Эти результаты рассчитываются для текущего запуска.
   В примере `changes` доступны `cache.status: "reused"` и `changes.totals`.
4. `--clear-cache` удаляет один указанный файл и возвращает
   `cache.status: "cleared"`. При необходимости повторите подготовку
   на том же пути. Автоматической перезаписи и очистки нет.

## Если правила пока не проходят check

Если TypeSpec компилируется, но `check` находит ошибки правил, сохраните
модель через `--stage compile --prepare FILE`. Тогда можно повторять полный
`check`, проверять отдельные правила и менять лимиты без компиляции. После
ошибок `check` доступные этапы автоматически продолжаются в
[независимой области](partial-analysis.md). Чтобы получить список причин,
запустите `--prepared FILE --stage priorities`.
Для `--stage compile --prepare` доступны `--graphs` для структуры и
`--timeout` для применимых фаз. `--limit` и `--require-formalization`
на этой команде дают ошибку параметров.

Создайте [пример с конфликтом](focus-outcomes.md#пример-с-четырьмя-статусами)
и сохраните переменную `review` до запуска следующего блока. В нём используется
общий валидатор. В JSON смотрите `results[].report` у `id: "contracts"`.

```sh
cli=tools/validators/validate.mjs
work=$(mktemp -d)
file="$work/review.cache"

node "$cli" --root "$review" --entry main.tsp --stage compile --prepare "$file" --format json
exit_code=0
node "$cli" --root "$review" --entry main.tsp --stage check --prepared "$file" --format json || exit_code=$?
printf 'Код выхода %s, ожидается 1\n' "$exit_code"
node "$cli" --root "$review" --entry main.tsp --prepared "$file" --operation Review.excludes \
  --state Review.Phase.Pending --outcome Review.Blocked --limit outcome-work=60000 --format json
node "$cli" --root "$review" --clear-cache "$file" --format json
rmdir "$work"
```

- `compile` даёт код `0`, `cache.status: "created"` и отчёт без `usage`.
  `summary.verification.checks.check.status` равен `not-evaluated`.
- Полный `check` на сохранённой модели даёт код `1` и
  `transition.outcome-conflict` для `Review.clashes`. Статус кеша — `reused`.
- Точечный запуск даёт код `0`, `cache.status: "reused"`, `focus.partial: true`
  и `summary.scope.outcome.status: "forbidden"`. Запуск относится только
  к `Review.excludes` из выбранного состояния для выбранного исхода.
- Очистка даёт код `0` и `cache.status: "cleared"`.

Удалите временную модель по командам из примера, когда она больше не нужна.
Если ошибку выдаёт сама компиляция, исправьте её до подготовки кеша.

## Пути и результат

Путь кеша отсчитывается от текущего каталога. Укажите свободное имя в уже
существующем личном каталоге вне исходников. Повторяйте тот же `--root`
и выбор точек входа через `--entry`, набор или автопоиск. При ошибке с кодом
`2` проверьте путь, корень и входы. Для целого, но устаревшего кеша выполните
очистку и повторную подготовку по [правилам актуальности](cache-validity.md).
Для отдельного `--stage gherkin` пропустите `--entry`. Этот этап обходит кеш.

В [отчёте](report.md) поле `cache.file` содержит абсолютный путь, а
`cache.status` — `created`, `reused` или `cleared`. Для решения об успехе
проверяйте также `ok`. Показатель `reused` подтверждает загрузку модели,
сами сценарии или анализ могут завершиться с ошибкой.
При `condition.limit` во время подготовки команда выдаёт [детали предела](report.md)
и завершает работу с ошибкой до записи файла.

Экспорт `--graphs` предназначен для [Graphology](../graphs/README.md).
Входом `--prepared` служит только файл, созданный командой `--prepare`.
Для [сравнения](compare.md) сохраните JSON обоих запусков. `--compare`
читает отчёты без `--prepared` и доступен после `--clear-cache`.
