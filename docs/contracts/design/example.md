# Как проверить контракт заявки

В [контракте заявки](../../../tools/contracts/examples/approval/main.tsp)
`Approval.process` запрашивает сумму и независимую оценку, передаёт
запрошенную сумму в `Approval.approve` и отправляет уведомление.
Сопоставьте [сценарии](../../../tools/contracts/examples/approval/approval.feature)
с тремя требованиями.

| Требование | Правило TypeSpec | Наблюдение в Gherkin |
|---|---|---|
| Подтвердить запрошенную сумму | `@flow` от `Step.request` к `Step.approve` | Ссылка `amount=$request` отличает запрос от `$estimate`, даже когда обе суммы равны 1 |
| Принимать только положительную сумму | `@requires` на `approve` | Сумма 1 допустима, для −1 и 0 ожидается `PRECONDITION_FAILED` |
| Уведомить после подтверждения | `@call` с `after: Step.approve` | Шаг `notify` следует за `approve` и проверкой состояния `Approved` |

## Как прочитать результат

```sh
node tools/contracts/src/cli.mjs --root tools/contracts/examples/approval
```

Команда возвращает код 1. Сценарии покрывают все восемь метрик на 100%.
Для трёх операций не заданы собственные правила. Каждая даёт ошибку
`formalization.missing`. Подробнее об [оценке формализации](../cli/formalization.md)
и [правилах для отдельных операций](../decorators/formalization.md).

Чтобы оценить остальные требования отдельно, выполните команду ниже.
Она возвращает код 0 и сохраняет сводку о формализации.

```sh
node tools/contracts/src/cli.mjs --root tools/contracts/examples/approval --skip require-formalization
```

| Показатель | Результат |
|---|---|
| Сценарии | Две успешные трассы и два ожидаемых отказа |
| [Граничные значения](boundaries.md) | Подтверждены все три суммы |
| [Мутации](../mutations/README.md) | Обнаружены 12 из 12, задействованы все шесть видов |
| [Достижимость](reachability.md) | Подтверждены `Pending` и `Approved` |
| [Минимизация](minimize.md) | Для сохранения всех наблюдений достаточно трёх трасс из четырёх |

[Строгий режим](../cli/strong.md) · [Проектирование](README.md)
