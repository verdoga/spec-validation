# Сценарии Gherkin

Каждый сценарий задаёт одну последовательность вызовов, или трассу.
Валидатор сверяет входы, результаты, состояния и порядок вызовов с TypeSpec.
Код приложения не запускается.

## Как записать вызов

В [контракте доставки](../../../tools/contracts/examples/dispatch/main.tsp)
операция `Parcel.prepare` отклоняет посылку тяжелее 10 кг. Сохраните сценарий
в файле с расширением `.feature` рядом с `main.tsp` своего проекта доставки.

```gherkin
# language: ru
Функция: Приём посылки
  Сценарий: Вес выше предела
    Дано значение Parcel.Id "p" как parcel
    Когда вызываю Parcel.prepare(id=$parcel, weight=11) как ticket
    Тогда ticket имеет тип "heavy"
    И состояние Parcel.Phase.Rejected
```

Здесь `parcel` именует вход, `$parcel` передаёт его значение, `ticket`
именует вызов. Два последних шага проверяют исход операции и состояние
протокола. Для связывания шагов используйте [встроенный словарь](vocabulary.md).

## Как проверить

После [установки](../../install.md) выполните из корня инструментария
команды для готовых [русских](../../../tools/contracts/examples/dispatch/dispatch.feature)
и [английских](../../../tools/contracts/examples/dispatch/rejection.feature) сценариев.

```sh
node tools/contracts/src/cli.mjs --root tools/contracts/examples/dispatch --stage gherkin
node tools/contracts/src/cli.mjs --root tools/contracts/examples/dispatch --stage scenarios
node tools/contracts/src/cli.mjs --root tools/contracts/examples/dispatch --stage coverage
```

`gherkin` проверяет синтаксис и словарь без TypeSpec. `scenarios` сверяет
сценарии с контрактом и рассчитывает восемь метрик покрытия. `coverage`
добавляет проверку чувствительности и мутации. Для фрагментов TypeSpec
и Gherkin из справочника используйте `--stage scenarios`. При запуске
без `--stage` действуют [строгие требования ко всему проекту](../cli/strong.md).

## Справочник

- [Словарь RU / EN](vocabulary.md), [правила записи шагов](steps.md) и [параметризация](outlines.md).
- [Типизированные значения](fixtures.md), [именованные JSON-фикстуры](named-fixtures.md), [состояния и снимки](snapshots.md), [время и повторы](timing.md).
- [Остановка обхода массива](../decorators/iterations.md#остановка-по-исходу), [план действий, пауза и журнал](../decorators/sequence.md).
- [Ожидаемые нарушения](negative.md), [разбор ошибок](errors.md) и [границы симуляции](limits.md).
- [Связь шага с правилом](mapping.md), [покрытие](coverage.md) и [проверка ожиданий](quality.md).

[Руководство по контрактам](../README.md)
