# Вычислительные лимиты

На этапах с логической проверкой TypeSpec оба CLI принимают
`--limit NAME=INTEGER`. Повторите флаг для разных имён. Для каждого ключа
допустимо целое число от 1 до указанного максимума включительно. Пропущенные
значения берутся из [набора](suite.md#лимиты-в-наборе) или из значений по умолчанию.

| Имя | Что ограничивает | По умолчанию | Максимум |
|---|---|---:|---:|
| `condition-nodes` | Число узлов при обходе выражения с однократным учётом совместно хранимых узлов | 2048 | 16384 |
| `condition-work` | Работу при обходе выражения или совместной проверке группы условий | 100000 | 1000000 |
| `condition-depth` | Глубину обхода выражения | 64 | 128 |
| `outcome-work` | Шаги анализа исхода операции из состояния, включая проверку охран. Также ограничивает работу на операцию в `feasibility` и `changes` | 50000 | 1000000 |

`--limit` доступен на `check`, в [точечном запуске](focus.md), на `strong`
и других этапах, которым нужен `check`. На `compile` и `structural`
без `--require-formalization`, на `gherkin` и при `--clear-cache` параметр
недопустим. В `strong` любому ключу можно задать значение от его значения
по умолчанию до максимума. Для намеренно малого лимита выберите `check`
или обычный режим `all`. Независимые пределы поиска путей, мутаций и
[проверки переходов](../graphs/guards.md) настраиваются по своим правилам.

Пределы `condition-*` применяются после извлечения правил из TypeSpec.
При `contract-argument` проверьте размер и глубину аргумента. При
`condition.limit` смотрите счётчик и путь из `conditionLimit`. Повторно
посещённое вхождение совместно хранимого условия расходует шаг обхода.
[Пределы извлечения и пример](../conditions/large.md#пределы)

Команда проверяет [пример заявки](../../../tools/contracts/examples/approval/)
со всеми четырьмя настройками. Ожидается код `0` и переданные значения
в `limits`. `spec-validate` помещает их в `report.limits` у `contracts`.

```sh
root=tools/contracts/examples/approval
node tools/contracts/src/cli.mjs --root "$root" --stage check --format json \
  --limit condition-nodes=4096 --limit condition-work=200000 \
  --limit condition-depth=80 --limit outcome-work=60000 --timeout check=30
```

[`--timeout check=30`](timeouts.md) отдельно отводит 30 секунд на фазу
проверки. Увеличение времени сохраняет вычислительные пороги. При остановке
таймером ожидается код `1` и `TIMEOUT` с `phase` и `timeoutSeconds`. Если
замер не успел завершиться, `limits` могут присутствовать без `usage`.

## Как измерить расход

`limits` показывает действовавшие пороги, `usage` содержит замер
статического прохода по каждому из четырёх имён. В текстовом отчёте есть
порог, максимум, сумма и число отсечённых проверок. Полные примеры доступны
с `--format json` и в [API](api.md).

- `max` — максимальный наблюдённый расход одного обхода или проверки исхода.
- `total` — сумма наблюдений. Для глубины складываются максимумы отдельных
  обходов. Сумма может быть больше порога одного обхода.
- `hits` — число обходов или проверок исхода, остановленных пределом.
  Если `hits` положителен, смотрите диагностику вместе с примерами.
- `expensive` — до восьми самых затратных целей для каждого счётчика.
  У каждой указаны `used` и `limited`, а также `rule` для выражений или
  `operation`, `state`, `outcome` для исходов. Скопируйте идентификаторы
  в [селекторы](focus.md) и измерьте тот же случай отдельно.

Сравнивайте расход запусков с одинаковыми точками входа и областью.
`usage` не является замером времени или расходом всей цепочки анализа.
При повторном использовании результатов `check` с теми же лимитами
замер берётся из [кеша](cache.md).

## Что делать при отсечке

```sh
root=tools/contracts/examples/approval
exit_code=0
node tools/validators/validate.mjs --root "$root" --stage check \
  --limit condition-nodes=1 --format json || exit_code=$?
printf 'Код выхода %s, ожидается 1\n' "$exit_code"
node tools/validators/validate.mjs --root "$root" --stage check \
  --limit condition-nodes=4096 --format json
```

Первая команда завершается с кодом `1`. У `condition.limit` в
`report.diagnostics` ожидаются `conditionLimit.kind: "nodes"` и `threshold: 1`.
`report.usage["condition-nodes"].hits` положителен. `rule` и `source` указывают
место проверки, `conditionLimit.path` — непроверенный фрагмент. При отсечке
совместной проверки условий для предела `work` путь может быть `group`.
У `report.summary.verification.checks.check` ожидается `status: "partial"`.
Вторая команда возвращает код `0` с новым порогом. Если расход остаётся
высоким, проверьте наиболее затратные правила и упростите связанные условия.

## Как повторить анализ исхода

При `transition.outcome-limit` или `transition.missing` с `reason: "limit"`
откройте `transitionOutcomes` и `summary.verification.limits`. Для
конкретного исхода повторите запуск с `--operation`, `--state`, `--outcome`.
При отсечке по числу шагов увеличьте `outcome-work` и сравните `usage`.
Положительный `usage["outcome-work"].hits` также возможен при глубине разбора
условия больше 96 или исчерпании общего бюджета индекса меток типов
в 50 000 шагов. Смотрите причину в `transition.outcome-limit`. При превышении
глубины упростите вложенные условия, при пределе индекса проверьте типы
результата и их разветвлённость. Эти два предела сохраняются при повышении
`outcome-work`.

В широкой таблице `reason: "limit"` возможна при нулевом `hits`, если часть
проверок пропущена из-за размера таблицы. Отдельная декларация запрета сама
по себе отсечки не вызывает. Если выбранный исход доказанно запрещён,
анализ может проверить соседние исходы, чтобы определить, исключена ли вся
сигнатура. Если такая проверка достигнет предела, появится
`transition.outcome-limit`, а выбранный исход может остаться `forbidden`.
Открытый исход с `reason: "no-proof"` разбирается отдельно.
[Руководство по исходам](focus-outcomes.md)

Создайте [временный пример Review](focus-outcomes.md#пример-с-четырьмя-статусами)
и сохраните переменную `review`. Запустите ту же проверку с двумя порогами.

```sh
cli=tools/contracts/src/cli.mjs
node "$cli" --root "$review" --entry main.tsp --operation Review.excludes \
  --state Review.Phase.Pending --outcome Review.Blocked --limit outcome-work=1 --format json
node "$cli" --root "$review" --entry main.tsp --operation Review.excludes \
  --state Review.Phase.Pending --outcome Review.Blocked --limit outcome-work=50000 --format json
```

При пороге `1` ожидаются код `0`, предупреждение `transition.missing` с
`reason: "limit"`, `summary.scope.outcome.status: "unknown"`, положительный
`usage["outcome-work"].hits` и `summary.verification.checks.check.status: "partial"`.
При пороге `50000` ожидаются код `0`, `scope.outcome.status: "forbidden"` в
`summary`, причина `contract-excludes-outcome`, отсутствие `transition.missing`
и ноль отсечек в `usage["outcome-work"].hits`. После запуска уберите
временную модель по командам примера, если она больше не нужна.

## Ошибки параметров

Команды ниже проверяют ошибочные настройки. Обе дают код `2` и `INPUT`.
Первая передаёт глубину выше максимума, вторая снижает порог `strong`.
Повтор имени в одной команде, неизвестное имя, ноль, отрицательное или
дробное значение также дают ошибку параметров.

```sh
root=tools/contracts/examples/counters
exit_code=0
node tools/contracts/src/cli.mjs --root "$root" --stage check --limit condition-depth=129 --format json || exit_code=$?
printf 'Код выхода %s, ожидается 2\n' "$exit_code"
exit_code=0
node tools/contracts/src/cli.mjs --root "$root" --strong --limit outcome-work=49999 --format json || exit_code=$?
printf 'Код выхода %s, ожидается 2\n' "$exit_code"
```

[Тайм-ауты](timeouts.md) · [Лимиты в JSON-наборе](suite.md#лимиты-в-наборе) · [Отчёт](report.md)
