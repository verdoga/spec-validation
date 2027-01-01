# Раздел contracts в наборе v1

В [наборе](../../inputs.md) раздел `typespec` проверяет каждую точку входа
отдельно с линтером и ожиданиями проекта. Раздел `contracts` объединяет
их для проверки правил, связей и сценариев. Если проект содержит файлы
`.tsp`, при полном запуске набора с `typespec` доступны обе проверки даже
без отдельного раздела `contracts`.

## Выбор режима

| Настройка внутри `contracts` | Действие |
|---|---|
| Пустой объект `{}` | [Строгая проверка](strong.md) и обязательная формализация операций |
| `"stage": "strong"` или `"strong": true` | Явный строгий режим |
| `"requireFormalization": false` | В строгом режиме сведения о правилах операций остаются информационными |
| `"stage": "all"` или `"strong": false` | Обычный анализ без автоматических строгих порогов |
| `"stage": "check"` | Только статическая проверка правил и связей внутри `contracts` |
| `"stage": "dataflow"`, `"stage": "resources"` или `"stage": "system"` | Отдельный [анализ данных, ресурсов или состояния](report.md#данные-и-состояние-системы). Сценарии необязательны |
| `"stage": "completeness"` | [Оценка полноты проверок](report.md#полнота-проверок). Допустимы `"specOnly": true` и таймер `completeness` в корне набора |
| `"stage": "feasibility"` или `"stage": "changes"` | [Выполнимость исходов](../design/feasibility.md) или [сохранность полей снимков](../design/changes.md). Этапы читают только TypeSpec. Поля `features` и `specOnly` опустите |
| `"stage": "priorities"` | [План исправлений](priorities.md). Сценарии необязательны, допустимо `"specOnly": true` |
| `"specOnly": true` | Для подходящих [этапов](stages.md) исключает Gherkin. Без этапа выбирает `all` |

Настройка `stage` **в наборе** относится к разделу `contracts`. Параметр
`--stage` **в команде** оставляет только контракты. Явные `--stage all`
и `--skip strong` сохраняют требование `requireFormalization: true`, если
оно задано в наборе.

В разделе `contracts` допустимо сочетание `{"stage":"all","strong":true}`.
Оно включает строгий режим. В командной строке `--stage all --strong`
даёт ошибку параметров. Для строгого режима используйте `--strong`.

## Пример

Для своих бюджетов и порогов укажите обычный этап явно.

```json
{
  "version": 1,
  "typespec": {"entries": ["main.tsp"], "allSources": true},
  "contracts": {
    "stage": "all",
    "requireFormalization": true,
    "features": ["*.feature"],
    "mutationKinds": ["transitionTarget", "changeCount"],
    "mutationBudget": 100,
    "thresholds": {"operations": 100, "transitions": 100, "sensitivity": 90, "mutations": 90}
  }
}
```

В [готовом наборе доставки](../../../tools/contracts/examples/dispatch/suite.json)
используется `all` с порогами покрытия. Первая команда выполняет весь набор,
вторая проверяет только влияние одного поля.

```sh
node tools/validators/validate.mjs --root tools/contracts/examples/dispatch --suite suite.json --format json
node tools/validators/validate.mjs --root tools/contracts/examples/dispatch --suite suite.json \
  --stage impact --target Parcel.Label.id
```

## Поля и замены

- `entries` и `features` — непустые списки путей или масок от `--root`.
  При отсутствии `contracts.entries` используются `typespec.entries`, затем
  автопоиск. Этап `gherkin` не принимает `entries` и требование формализации.
- `fixtures` сопоставляет имена [JSON-фикстур](../gherkin/named-fixtures.md)
  с путями от каталога набора. Например, `"fixtures": {"sample-parcel": "fixtures/parcel.json"}`.
  При наличии поля `fixtures` указывать `--fixture` в команде нельзя.
  При запуске с `--prepared` фикстуры сценариев читаются заново.
- `graphs: true` добавляет [экспорт графов](../graphs/README.md).
  `targets`, `depth`, `explorationBudget` задают [цели и пределы поиска](README.md).
- `thresholds` — непустой объект [порогов](report.md). `mutationKinds` —
  непустой список [видов мутаций](../mutations/operators.md) без повторов.
  `mutationBudget` ограничивает число повторов. Настройки зависят от этапа.
- `limits` — непустой объект [вычислительных лимитов](limits.md) с целыми
  значениями. Допустимость настройки зависит от этапа.
- [`timeouts`](../../timeouts.md) задаются в корне набора, рядом с `version`.
  Для отдельных этапов используйте, например, `"timeouts": {"changes": 30}`.
  [Селекторы](focus.md), [кеш](cache.md) и [отключения](skips.md) указываются
  в команде.

Списки из CLI заменяют соответствующие списки набора целиком, пороги
и таймеры — по ключу. Унаследованные параметры, неприменимые на выбранном
этапе или после отключений, исключаются из запуска. Явный конфликт параметров
CLI даёт ошибку. Перечень изменённых настроек контрактов доступен в
`report.overrides`. При полном запуске строгого набора используйте заданные
в нём сценарии без дополнительного `--feature`.

При `--spec-only`, `--skip gherkin` и `--skip scenarios` сценарии не
исполняются. CLI снимает унаследованные настройки мутаций и пороги набора,
включая `thresholds.boundaries`. Сами граничные точки по-прежнему строятся.
При `--skip scenarios` маски `features` сохраняются для разбора Gherkin.
Отдельный `--skip coverage` сохраняет порог границ.
Явный `--threshold` проверяется даже без наблюдений. Например, сочетание
`--spec-only --threshold boundaries=100` на этапе `all` даёт `BOUNDARIES_MISSING`.

## Лимиты в наборе

`--limit` меняет значения из `contracts.limits` по ключам. В примере
`condition-nodes` переопределяется, `outcome-work` сохраняет значение из набора,
два остальных ключа получают значения по умолчанию. Файл набора размещён вне
[примера заявки](../../../tools/contracts/examples/approval/). Выполните блок
из корня инструментария.

```sh
root=tools/contracts/examples/approval
cli=tools/validators/validate.mjs
work=$(mktemp -d)
suite="$work/suite.json"
cat > "$suite" <<'JSON'
{
  "version": 1,
  "contracts": {
    "stage": "check",
    "entries": ["main.tsp"],
    "limits": {"condition-nodes": 1, "outcome-work": 60000}
  },
  "timeouts": {"check": 30}
}
JSON

exit_code=0
node "$cli" --root "$root" --suite "$suite" --format json || exit_code=$?
printf 'Код выхода %s, ожидается 1\n' "$exit_code"
node "$cli" --root "$root" --suite "$suite" --limit condition-nodes=4096 --format json
rm "$suite"
rmdir "$work"
```

Первая команда даёт код `1` и `condition.limit`. Вторая даёт код `0`.
У элемента `results` с `id: "contracts"` ожидаются
`report.limits["condition-nodes"]: 4096`, `report.limits["outcome-work"]: 60000`
и `report.overrides: ["limits.condition-nodes"]`.

В наборе этапы `compile` и `structural` допускают `limits` только вместе с
`"requireFormalization": true`. Этап `gherkin` запрещает `limits`. Если
команда выбирает этап без логической проверки, например `--stage compile`
без требования формализации или `--stage gherkin`, унаследованные лимиты
исключаются. Явный `--limit` в такой команде даёт код `2`.

Значения ниже порогов по умолчанию дают ошибку параметров в `strong`,
в том числе при усилении набора через `--strong`. Переопределите такие
ключи через `--limit` или выберите обычный этап. При пустом объекте `limits`,
неизвестном имени, неверном типе или значении за границами схемы отклоняется
весь набор. В JSON общего CLI это `ok: false` и поле `error`.

[Выбор проверок](validator.md) · [Схема JSON](../../../tools/validators/spec_validation/schemas/suite.schema.json)
