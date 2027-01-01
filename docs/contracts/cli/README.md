# Команды проверки контрактов

После [установки](../../install.md) выполните из корня инструментария

```sh
node tools/contracts/src/cli.mjs --root tools/contracts/examples/counters
```

Команда проверяет все выбранные точки входа как одну программу. По умолчанию
действует [строгая проверка](strong.md) с обязательными правилами у операций.
При наличии сценариев добавляются моделирование вызовов, проверка покрытия
и [мутаций](../mutations/README.md). Итог виден в [сводке проверки](summary.md).

## Выбор объёма

| Что нужно | Параметр |
|---|---|
| Полная проверка с обязательной формализацией | Без параметра режима или `--strong` |
| Полная проверка с исключениями | Один или несколько [`--skip NAME`](skips.md) |
| Обычный анализ с информационной оценкой формализации | `--stage all` или `--skip strong` |
| Один [этап](stages.md) и его зависимости | `--stage NAME` |
| Выполнимость исходов и сохранность полей снимка | [`--stage feasibility`](../design/feasibility.md), [`--stage changes`](../design/changes.md) |
| Причины пропусков и эффект одной правки | [`--stage priorities`](priorities.md) |
| Проверка отдельной операции, состояния, исхода или правила | [Селекторы `--operation`, `--state`, `--outcome`, `--rule`](focus.md) |
| Обычный анализ без чтения сценариев | `--spec-only` |
| Потребовать правило или обоснованное исключение на этапе с TypeSpec | [`--require-formalization`](formalization.md) |
| Сопоставить сохранённые отчёты | [`--compare BEFORE AFTER --format json`](compare.md) |

```sh
npm run --silent contracts -- --root tools/contracts/examples/dispatch --stage check --entry main.tsp
npm run --silent contracts -- --root tools/contracts/examples/dispatch --stage gherkin --feature '*.feature'
npm run --silent contracts -- --root tools/contracts/examples/approval --skip require-formalization
npm run --silent contracts -- --root tools/contracts/examples/dispatch --stage impact --target Parcel.Label.id
```

Без `--root` доступны `--help`, `--list-stages`, `--list-skips` и
[`--vocabulary`](../gherkin/vocabulary.md). Для машинного списка добавьте
`--format json`. В `spec-contracts` команда `--list` выводит этапы,
в [общем валидаторе](validator.md) — проверки верхнего уровня.

## Пути, время и отчёт

- `--entry` и `--feature` принимают пути или маски с разделителем `/` от
  корня проекта. Повторите параметр для нескольких масок, каждую заключите
  в кавычки. Каждая маска должна найти хотя бы один файл.
- `--fixture NAME=FILE` задаёт [именованную JSON-фикстуру](../gherkin/named-fixtures.md)
  от корня проекта. Повторите параметр для разных имён.
- Автопоиск выбирает все `main.tsp`, при их отсутствии все `.tsp`, и все
  `.feature`. Обход пропускает символические ссылки, `.git`, `.hg`, `.svn`,
  `.venv`, `__pycache__`, `node_modules` и `.tools`.
- `--spec-only` доступен на этапах `all`, `impact`, `dataflow`, `resources`, `system`,
  `completeness`, `boundaries`, `reachability`, `counterexamples` и `priorities`
  без `--feature`. Этапы `feasibility` и `changes` и так читают только TypeSpec.
  Для строгой проверки без сценариев используйте `--skip gherkin`.
- `--graphs` добавляет [экспорты графов](../graphs/README.md). В `spec-contracts`
  этот флаг и графовые этапы выбирают JSON. Формат можно задать явно
  через `--format text` или `--format json`.
- [`--prepare FILE`](cache.md) сохраняет проверенную модель. С `--stage compile`
  можно сохранить модель, если проверку правил нужно провести позже.
  `--prepared FILE` использует модель повторно, `--clear-cache FILE` удаляет кеш.
- [`--limit NAME=INTEGER`](limits.md) задаёт вычислительный порог для
  логической проверки. Измеренный расход доступен в `usage`.
- [`--timeout NAME=SECONDS`](timeouts.md) ограничивает время фазы. Для разных
  имён повторите параметр.

При ошибках статической проверки смотрите [доступную область и причины
пропуска](partial-analysis.md) в отчёте. Сравнить прогоны после исправления
можно отдельно через [`--compare`](compare.md) без `--root`.

## Настройка обычного анализа

При выборе конкретных целей, глубины, бюджетов, части видов мутаций или
порогов ниже 100% используйте `--stage all`, `--skip strong` или подходящий этап.

| Параметр | Применение |
|---|---|
| `--target NAME` | Цель [анализа влияния](../design/impact.md) на этапах `impact` и `all`. Можно повторять. Без фильтра доступны все объявления |
| `--depth N`, `--exploration-budget N` | Длина пути и число попыток для `reachability`, `counterexamples`, `all`. Обычные значения 6 и 500 |
| `--mutation-kind NAME` | Вид [мутаций](../mutations/operators.md) для `coverage`, `mutations`, `minimize`, `all`. Можно повторять. Без фильтра включены все шесть |
| `--mutation-budget N` | Лимит повторов для `mutations`, обычно 1000 |
| `--threshold METRIC=PERCENT` | [Порог](report.md) для поддерживаемой метрики. Можно повторять для разных имён |

Для глубины и бюджетов допустимы целые числа от 0 до 9007199254740991.
При `TYPESPEC_DEPTH` разбейте длинную цепочку вложенных типов и повторите
проверку. Допустимая глубина зависит от версии Node.js и структуры модели.

[Общий CLI](validator.md) · [Набор JSON](suite.md) · [API Node.js](api.md) · [Исходы из состояния](focus-outcomes.md)
