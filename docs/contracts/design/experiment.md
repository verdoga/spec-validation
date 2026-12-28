# Как обнаружить и закрыть пробелы на границах

Выполните блоки в одной оболочке из корня инструментария. Работа идёт с копиями
в `.tools`. Две первые проверки дают код выхода 1 и ошибку `BOUNDARIES_LOW`.

```sh
mkdir -p .tools
work=$(mktemp -d .tools/boundaries.XXXXXX)
cp -R tools/contracts/examples/bulletin tools/contracts/examples/dispatch "$work/"
node tools/contracts/src/cli.mjs --root "$work/bulletin" --strong || test "$?" -eq 1
node tools/contracts/src/cli.mjs --root "$work/dispatch" --strong || test "$?" -eq 1
```

Все восемь метрик покрытия уже равны 100%. Сценарии обнаруживают все применимые
мутации, но часть граничных значений не встречается.

| Пример | Мутации | Точки до → после | Трассы до → после | Оставляет минимизация |
|---|---:|---:|---:|---:|
| Bulletin | 15/15 | 2/3 → 3/3 | 3 → 4 | 3 |
| Parcel | 12/12 | 8/14 → 14/14 | 5 → 7 | 7 |

Для [публикации](../../../tools/contracts/examples/bulletin/main.tsp) проверим
отрицательное значение рядом с нулём.

```sh
cat >> "$work/bulletin/release.feature" <<'GHERKIN'

  Сценарий: Отклонить отрицательный номер версии
    Когда вызываю Bulletin.publish(slug="news", version={"revision":-1}) как article
    Тогда нарушение PRECONDITION_FAILED
GHERKIN
node tools/contracts/src/cli.mjs --root "$work/bulletin" --strong
```

Для [доставки](../../../tools/contracts/examples/dispatch/main.tsp) один успешный
сценарий проверяет вес 9 кг и длину идентификатора 2 сразу в четырёх местах.
Ещё один сценарий проверяет отказ при весе −1.

```sh
cat >> "$work/dispatch/rejection.feature" <<'GHERKIN'

  Scenario: Dispatch just below the limit
    When I call Parcel.dispatch(id="p2", weight=9) as delivery
    And I call Parcel.prepare(id="p2", weight=9) as ticket at delivery.Parcel.Step.prepare
    Then ticket is Parcel.Label = {"id":"p2"}
    And state Parcel.Phase.Ready
    When I call Parcel.send(id="p2", label=$ticket) as sent at delivery.Parcel.Step.send
    Then sent is void
    And state Parcel.Phase.Sent
    And delivery is void

  Scenario: Reject negative weight
    When I call Parcel.dispatch(id="p", weight=-1) as delivery
    Then violation PRECONDITION_FAILED
GHERKIN
node tools/contracts/src/cli.mjs --root "$work/dispatch" --strong
```

Обе проверки теперь проходят. [Минимизация](minimize.md) сохраняет новые примеры,
поскольку каждый подтверждает хотя бы одну уникальную [точку](boundaries.md).
