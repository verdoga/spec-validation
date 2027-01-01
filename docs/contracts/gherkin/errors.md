# Как исправить ошибку сценария

Для диагностики передайте путь к проекту и запросите JSON.

```sh
node tools/contracts/src/cli.mjs --root /path/to/project --stage scenarios --format json
```

В `diagnostics[]` найдите код ошибки `code` и место шага `source`.
Поле `scenario` различает строки `Примеры` одного шаблона. Если ошибка
связана с правилом, `rule` указывает объявление в TypeSpec.

Например, в [сценарии отправки](../../../tools/contracts/examples/dispatch/dispatch.feature)
обе строки таблицы используют `label=$ticket` на шаге `send`. Если передать
`label={"id":"p"}`, значение совпадёт с выданной наклейкой, но исчезнет
ссылка на источник. Для обеих трасс возникнет `FLOW_ORIGIN` на строке
12 сценария. Правило `@flow` находится в [контракте](../../../tools/contracts/examples/dispatch/main.tsp)
на строке 33.

| Код | Что проверить в примере |
|---|---|
| `UNKNOWN_ALIAS` | Псевдоним должен быть объявлен раньше. У `$unused` нет источника |
| `TYPE_MISMATCH` | Для `label` требуется наклейка. В `$parcel` хранится только идентификатор |
| `UNBOUND_CALL` | На месте `Parcel.Step.prepare` вызывайте `Parcel.prepare` |
| `CALL_COUNT` | После выдачи наклейки должен быть один вызов `send` |
| `STATE_MISMATCH` | После `send` ожидается `Parcel.Phase.Sent` |
| `INVALID_OUTCOME` | У `prepare` допустимы `Parcel.Label` и литерал `"heavy"`. Тип `string` в список исходов не входит |
| `CONDITION_UNKNOWN` | Если указаны `reason` и `limit`, проверьте достигнутый предел. Если нужны данные, проверьте пути условия. Для `result.id` дополните тип наклейки образцом результата |

Трассы со статусом `invalid` или `unknown` остаются вне [покрытия](coverage.md).
Чтобы проверить намеренный отказ, используйте [шаг нарушения](negative.md).

[Правила записи](steps.md) · [Сценарии](README.md)
