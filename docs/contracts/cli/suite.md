# Раздел contracts в наборе v1

Раздел необязателен. Пустой объект `"contracts": {}` запускает этап `all`.
Существующие параметры [набора v1](../../inputs.md) сохраняются. Оба раздела
`typespec` и `contracts` можно запрашивать вместе. Первый проверяет каждый
вход отдельно с линтером и ожиданиями проекта, второй объединяет входы
в одну программу для проверки связей.
Для [ограничения времени](../../timeouts.md) поместите `timeouts` в корень
набора на одном уровне с `contracts`. [Команды кеша](cache.md)
передаются при запуске, в схеме набора таких полей нет.

```json
{
  "version": 1,
  "typespec": {"entries": ["main.tsp"], "allSources": true},
  "contracts": {
    "stage": "all",
    "requireFormalization": true,
    "entries": ["main.tsp"],
    "features": ["*.feature"],
    "graphs": false,
    "mutationKinds": ["transitionTarget", "changeCount"],
    "mutationBudget": 100,
    "thresholds": {"operations": 100, "transitions": 100, "sensitivity": 90, "mutations": 90}
  }
}
```

- `stage` выбирает [этап](README.md). Параметры `entries` и `features` —
  непустые массивы путей или масок относительно `--root`. Для автопоиска
  пропустите соответствующий параметр. `gherkin` не принимает `entries`,
  а `compile`, `check` и `graphs` не принимают `features`.
- `graphs: true` добавляет графы. Этап `graphs` включает экспорт без флага.
- `requireFormalization: true` добавляет [требование поведенческих правил](formalization.md).
  По умолчанию оно отключено. Этап `gherkin` не допускает это требование.
- `thresholds` — непустой объект [порогов](report.md) для `all`, `coverage` и `mutations`.
- На этих же этапах `mutationKinds` задаёт непустой список [видов](../mutations/operators.md)
  без повторов. `mutationBudget` задаёт целый лимит повторов от 0 до 9007199254740991.
  Стандартные настройки включают все виды и 1000 повторов на весь отчёт `mutations`.
  Все параметры проверяет [схема](../../../tools/validators/spec_validation/schemas/suite.schema.json).

```sh
python3 tools/validators/validate.py --root tools/contracts/examples/dispatch --suite suite.json --format json
python3 tools/validators/validate.py --root tools/contracts/examples/dispatch --check contracts --entry main.tsp
python3 tools/validators/validate.py --root tools/contracts/examples/bulletin --suite suite.json
```

Для [отдельного запуска](validator.md) укажите `--stage`. С ним и при
`--prepare` без `--strong` можно дополнить `--suite` параметром `--entry`.
Если раздел `contracts` отсутствует, используются `typespec.entries`.
Если раздел есть без `entries`, действует автопоиск.
При отдельной установке Python-пакета укажите `SPEC_VALIDATION_HOME`
на каталог инструментария с установленными npm-зависимостями.

При явном выборе этапа CLI отбрасывает настройки набора, неприменимые
к нему. Например, `--stage gherkin` игнорирует унаследованные `entries`
и `requireFormalization`. Явно передавать их этому этапу нельзя. Списки
из CLI заменяют соответствующие списки набора целиком. Пороги и тайм-ауты
заменяются по ключу. Изменения относятся только к текущему запуску.

## Дополнительные параметры анализа

Список [этапов](stages.md) одинаков для Node.js и общего CLI. Поля
`targets`, `depth`, `explorationBudget`, `specOnly` соответствуют параметрам
`--target`, `--depth`, `--exploration-budget`, `--spec-only`. Для `targets`
нужен непустой массив разных имён. Например,
`{"version":1,"contracts":{"stage":"impact","targets":["Parcel.Label.id"]}}`.

Этап `minimize` принимает параметры мутаций и пороги, включая `boundaries`.
Для `boundaries` и `sensitivity` предусмотрен только одноимённый порог.
[Набор строгой проверки](../../../tools/contracts/examples/approval/suite.json)
задаёт `"strong": true`. Правила совмещения с `--strong` описаны
[отдельно](strong.md).
