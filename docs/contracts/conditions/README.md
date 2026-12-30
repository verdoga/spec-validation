# Формальные условия в TypeSpec

Выражение вычисляет значение. Условие — выражение с логическим результатом.
В TypeSpec задавайте объекты через `#{…}`, списки через `#[…]`.
В [API Node.js](../cli/api.md) той же структуре соответствуют объекты
и массивы JSON.

## От спецификации к проверке

Касса выдаёт от одного до десяти билетов за вызов. В ответе должно
быть указано заказанное количество.

```typespec
import "@spec-validation/contracts";
using Spec;
namespace Shop;

model TicketBatch { quantity: int32; }

@requires(#{and: #[
  #{gt: #[#{path: "arg.quantity"}, 0]},
  #{le: #[#{path: "arg.quantity"}, 10]}
]})
@ensures(#{eq: #[#{path: "result.quantity"}, #{path: "arg.quantity"}]})
op issue(quantity: int32): TicketBatch;
```

```gherkin
# language: ru
Функция: Выдача билетов
  Сценарий: Предельное количество
    Когда вызываю Shop.issue(quantity=10) как batch
    Тогда batch имеет тип Shop.TicketBatch = {"quantity":10}
  Сценарий: Превышение лимита
    Когда вызываю Shop.issue(quantity=11) как batch
    Тогда нарушение PRECONDITION_FAILED
```

Сохраните фрагменты как `main.tsp` и `tickets.feature` и укажите путь
к их каталогу из корня инструментария.

```sh
node tools/contracts/src/cli.mjs --root /path/to/project --stage scenarios
```

В [отчёте по сценариям](../gherkin/coverage.md) первый сценарий получит
статус `passed`, второй — `negative`. Для проверки `result.quantity`
нужен образец ответа. Указания одного типа `Shop.TicketBatch` недостаточно.

Если имя оператора совпадает с ключевым словом TypeSpec, например `is` или
`if`, заключите его в обратные кавычки. В JSON ключ записывается как
`"is"` или `"if"`. Каждый объект выражения задаёт один оператор.
Условие можно вынести в константу и сослаться на неё из нескольких декораторов.
Для разных имён аргументов подойдёт [функция с параметрами](bindings.md).

```typespec
const positive = #{gt: #[#{path: "arg.quantity"}, 0]};
@requires(positive)
op check(quantity: int32): void;
```

- `@requires` проверяет состояние перед вызовом.
- `@ensures` проверяет результат и состояние после вызова.
- На операции `@invariant` действует до и после вызова.
  На [модели, свойстве или параметре](../decorators/invariants.md)
  он проверяет переданное значение.
- Для [`@call`](../decorators/calls.md) и [`@transition`](../decorators/protocol.md)
  условие выбирает применимую ветвь. У перехода дополнительно учитывается
  возвращённый тип или литерал.

Условие на данных другого действия связывают через `steps`. Для потока конкретного
результата между аргументами также указывают `@flow`. Равенство значений само по себе
не доказывает происхождение.

## Разделы

- [Операнды и контекст](context.md)
- [Операторы и метаданные](operators.md)
- [Переменные, ветвление и функции](bindings.md)
- [Большие условия с повторяющимися частями](large.md)
- [Точные числа](numbers.md)
- [Строки и координаты Unicode](strings.md)
- [Коллекции и словари](collections.md)
- [Графы данных и назначения](data-graphs.md)
- [Конечные трассы](temporal.md)
- [Применение в декораторах](../decorators/README.md)
- [Семантические проверки](../graphs/diagnostics.md)

[Все разделы](../README.md)
