# Изменения и сохранность полей снимка

Этап `changes` проверяет [снимок `@snapshot`](../decorators/snapshots.md)
для каждого исхода операции и распознанной ветви условий. Он сопоставляет
значения `old.data` и `new.data`, включая вложенные поля. Сценарии Gherkin
на этом этапе не читаются.

```sh
node tools/contracts/src/cli.mjs --root tools/contracts/examples/counters --stage changes
node tools/validators/validate.mjs --root tools/contracts/examples/counters \
  --stage changes --timeout changes=30 --format json
```

Проверьте `Meter.start` на [модели счётчиков](../../../tools/contracts/examples/counters/main.tsp).
Поле `new.data.unit` получает `preserved` благодаря `unchanged`, а
`new.data.total` получает `allowed` благодаря явному правилу записи. Для
`Meter.finish` на исходе `Meter.Refused` сохранность следует из `@atomic`.
Если удалить защиту `unchanged` для `data.unit` у `Meter.start`, эта
строка станет `unknown` с причиной `no-preservation-proof`.

| Статус поля | Как читать |
|---|---|
| `preserved` | Доказано равенство старого и нового значения. Причина `equality` или `atomic-error` |
| `allowed` | Объявлена запись, задано `changed` для точного пути или поле исключено из ограничения сохранности. Причина `explicit-write-or-exclusion`. Для наблюдения изменения смотрите конкретную трассу |
| `unknown` | Доказательства сохранности нет (`no-preservation-proof`) или проверка достигла предела (`analysis-limit`) |

Например, для вложенного поля `note` можно объявить
`#{unchanged: "data.entry.note"}` или равенство путей
`old.data.entry.note` и `new.data.entry.note`. Равенство всего `data.entry`
также защищает данные его полей. `eq` сравнивает данные. Для сохранности
меток типа полиморфного значения и его вложенных значений используйте
`unchanged` или, для отказа, `@atomic`. При единственном основании `eq`
сохранность такого значения может остаться `unknown`.

Форма `#{not: #{changed: "data.entry.note"}}` тоже утверждает сохранность.
Если для одного пути в той же ветви действуют и `changed`, и основание
сохранности, вывод по пути — `unknown` с причиной `no-preservation-proof`.
Так бывает и при `changed` для вложенного поля под защитой всего снимка.
Изменение сложного значения указывается по точному пути. Его вложенным
полям нужны свои основания. Выводы могут сочетать поддерживаемые условия,
включая локальные выражения, известные охраны и структурно распознаваемые
предикаты. Имя предиката и одинаковый размер коллекций сами по себе
оставляют сохранность открытой. Конкретные изменения по наблюдениям
показывает [журнал `system`](system.md).

## Отчёт и пределы

В JSON откройте `changes`, в общем CLI — `results[].report.changes` у
`id: "contracts"`. `branch` указывает `outcome` и логические `guards`,
`oldPath` и `newPath` — пути, `optional` — возможность отсутствия поля.
`basis` хранит до 12 оснований с идентификатором `rule`, координатами
`source`, положением `expressionPath` и, когда доступно, `origin` определения
и применения условия. `omittedBasis` сообщает число остальных оснований.

`totals.fields` считает поля по ветвям. Смотрите также `totals.snapshots`,
`branches`, `excludedBranches` и `limitedOperations`. Статус этапа
`evaluated` допускает строки `unknown`. Их отмечают предупреждения
`changes.unknown` и `changes.unknown-fields`. При `partial` или `not-evaluated`
смотрите `reason`, например `analysis-limit`, `unsupported-snapshot`,
`no-snapshots` или `no-applicable-branches`. `changes.limit` указывает
операцию, анализ которой был ограничен.

На один исход рассматривается до 32 ветвей условий. На обход влияют
[`outcome-work` и `condition-depth`](../cli/limits.md) и общий бюджет этапа.
Текст отдельного этапа показывает до пяти примеров полей. В JSON при числе
строк больше 2048 используется `mode: "compact"` с `tables` и `results`.
[Генератор `expandChanges`](../cli/api.md#выполнимость-снимки-и-сравнение) читает
оба формата и может выбрать одну операцию. Компактная запись сохраняет
опубликованные строки по полям и ветвям. Смотрите `status` и `reason`,
чтобы узнать, какую часть модели удалось проверить.

В компактном JSON запись операции хранит `fields` с индексами в
`tables.fields` и `branches` в виде `[outcome, guards, profile]`. Первые
два значения — индексы в `tables.outcomes` и `tables.guards`. `profile`
выбирает запись в `profiles` той же операции. У профиля `default` указывает
обычный вывод для его полей. Необязательный `extraFields` добавляет индексы
в `tables.fields` для этой ветви, например для составного значения с `changed`.
В `alternatives` пары `[verdict, fieldIndexes]` задают остальные выводы по
позициям в объединённом списке. Сначала идут базовые `fields` операции,
затем `extraFields` профиля. В `tables.verdicts`
указаны причина, источник, ссылка на список оснований и, при наличии,
число остальных оснований. Индексы начинаются с нуля, `-1` обозначает
отсутствующую ссылку.

[Этапы](../cli/stages.md) · [Область после статической ошибки](../cli/partial-analysis.md)
