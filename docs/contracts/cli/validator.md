# Выбор проверок через общий CLI

В [Python CLI](../../../tools/validators/README.md) параметр `--check`
выбирает проверку верхнего уровня, а `--stage` — один из [21 этапа](stages.md)
внутри `contracts`. Команды используют те же [параметры анализа](README.md),
что и Node.js. Для одного этапа достаточно `--root` и `--stage`.

```sh
python3 tools/validators/validate.py --root tools/contracts/examples/dispatch \
  --stage impact --target Parcel.Label.id --format json
```

В текстовом отчёте `impact` показывает до 20 строк с целями, затронутыми
операциями и цепочками передачи данных. Для полного результата используйте
`--format json`.

Если выбрана только проверка `contracts`, подходят маски Node.js, например
`--strong --entry 'main.*'`. Для смешанного запуска указывайте расширения
`.tsp` и `.dsl`, чтобы CLI мог распределить входы между проверками.

## Как работает выбор с набором

| Параметры с `--suite` | Что запускается |
|---|---|
| `--prepare FILE` | Только `contracts` на этапе `check`, даже при `strong` в наборе |
| `--stage NAME` без `--strong` | Только выбранный этап `contracts` с его зависимостями. Это относится и к `--stage strong` |
| `--prepared FILE` без выбора этапа или проверки | Проверки набора и `contracts` с подготовленной моделью |
| `--strong` | Все проверки набора и [строгая проверка](strong.md) контрактов. Допустимы `--prepared FILE` и `--stage strong` или `--stage all` |

При выборе `--stage` или `--prepare` без `--strong` указывайте только входы
контрактов. Файлы DSL и `--check` для других проверок здесь недопустимы.
Без набора один `--prepared FILE` запускает `contracts`. Кеш относится
только к этой проверке. Типы и примеры раздела `typespec`, Structurizr
и ссылки проверяются по исходникам.

## Подготовка и последующие запуски

В [примере заявки](../../../tools/contracts/examples/approval/suite.json)
уже включён строгий режим. Подготовьте модель, проверьте отдельно влияние
операции и затем запустите весь набор.

```sh
set -eu
cli=tools/validators/validate.py
root=tools/contracts/examples/approval
work=$(mktemp -d)
file="$work/approval.cache"

python3 "$cli" --root "$root" --suite suite.json --prepare "$file"
python3 "$cli" --root "$root" --suite suite.json --prepared "$file" \
  --stage impact --target Approval.approve
python3 "$cli" --root "$root" --suite suite.json --prepared "$file" --strong --format json
python3 "$cli" --root "$root" --clear-cache "$file"
rmdir "$work"
```

В JSON найдите в `results` элемент с `id: "contracts"`.
Фактический этап указан в `report.stage`, изменённые настройки набора —
в `report.overrides`, если они есть. Сведения о [кеше](cache.md) находятся
в `report.cache`. Правила замены параметров приведены в [справке набора](suite.md).
