# Язык контрактов и проверка спецификаций

Декораторы `Spec` добавляют к типам и операциям TypeSpec проверяемые правила.
В сценариях Gherkin можно задать входные значения, порядок вызовов, конечные
состояния и ожидаемые нарушения. Валидатор сравнивает эти наблюдения с правилами
без запуска приложения.

## Первый запуск

После [установки](../install.md) выполните команды из корня инструментария.

```sh
npm run --silent contracts -- --root tools/contracts/examples/dispatch --stage check
npm run --silent contracts -- --root tools/contracts/examples/dispatch --stage all
```

Первая команда проверяет [TypeSpec](../../tools/contracts/examples/dispatch/main.tsp)
без сценариев. Вторая добавляет [русские](../../tools/contracts/examples/dispatch/dispatch.feature)
и [английские](../../tools/contracts/examples/dispatch/rejection.feature) сценарии.
Получится пять трасс. В режиме по умолчанию для этого примера действует
дополнительное требование к [граничным значениям](design/boundaries.md).
Сообщение `BOUNDARIES_LOW` покажет, каких наблюдений недостаёт.

## Описание поведения

| Задача | Инструкция |
|---|---|
| Подключить `Spec` к проекту | [Декораторы TypeSpec](decorators/README.md) |
| Задать ограничения на входы и результаты | [Формальные условия и выражения](conditions/README.md) |
| Задать переходы и допустимые исходы из состояния | [`@transition`](decorators/protocol.md) и [`@outcome`](decorators/protocol.md#какие-исходы-возможны-из-состояния) |
| Проверить происхождение данных, переданных через снимок | [`@stateFlow`](decorators/state-flow.md) |
| Проверить публикацию, откат и восстановление при сбое | [`@recoveryPlan`](decorators/recovery.md) |
| Проверить повторы, остановку и сверку с журналом | [`forEach` и `stopOn`](decorators/iterations.md), [общий план `sequence`](decorators/sequence.md) |
| Проверить наличие правил у операций | [Формализация](cli/formalization.md), [матрица свидетельств](cli/formalization.md#свидетельства-по-операциям) и [обоснованные исключения](decorators/formalization.md) |
| Найти пробелы в проверках структуры, данных и поведения | [Полнота проверок](design/completeness.md) |
| Проверить выполнимость исхода операции и получить допустимый пример | [Выполнимость исходов](design/feasibility.md) |
| Узнать, сохраняется ли поле снимка в заданной ветви | [Изменения и сохранность полей](design/changes.md) |
| Объяснить связи между типами, действиями и данными | [Графы и диагностика](graphs/README.md) |
| Проследить передачу значений и изменения состояния | [Потоки данных](design/dataflow.md), [ресурсы](design/resources.md) и [журнал состояний](design/system.md) |
| Написать сценарий | [Руководство Gherkin](gherkin/README.md) и [словарь RU / EN](gherkin/vocabulary.md) |
| Найти пробелы в наблюдениях | [Покрытие](gherkin/coverage.md), [чувствительность](graphs/sensitivity.md) и [мутации](mutations/README.md) |
| Оценить влияние изменений, достижимость и завершение | [Анализ проекта](design/README.md) |

## Запуск и автоматизация

- [Команды](cli/README.md), [этапы проверки](cli/stages.md), [строгая проверка](cli/strong.md) и [отключения](cli/skips.md).
- [Точечная проверка](cli/focus.md), [анализ исхода из состояния](cli/focus-outcomes.md) и [вычислительные лимиты](cli/limits.md).
- [Общий валидатор](cli/validator.md), [набор JSON](cli/suite.md) и [API Node.js](cli/api.md).
- [Заключение и сводка проверки](cli/summary.md), [отчёт и пороги](cli/report.md), [подготовка модели](cli/cache.md) и [тайм-ауты](cli/timeouts.md).
- [Частичная проверка после ошибки](cli/partial-analysis.md), [план исправлений](cli/priorities.md) и [сравнение отчётов](cli/compare.md).

[К началу](../../README.md)
