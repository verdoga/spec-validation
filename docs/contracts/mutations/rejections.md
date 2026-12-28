# Две причины отказа с одним кодом

При заказе печати число страниц и число копий должны быть положительными.
В `main.tsp` каждому требованию соответствует отдельное правило.

```typespec
import "@spec-validation/contracts";
using Spec;
namespace Print;

@requires(#{gt: #[#{path:"arg.pages"}, 0]})
@requires(#{gt: #[#{path:"arg.copies"}, 0]})
op order(pages:int32, copies:int32): void;
```

Для первого опыта в `order.feature` обе величины равны нулю.

```gherkin
Feature: Print order
  Scenario Outline: Reject invalid quantity
    When I call Print.order(pages=<p>, copies=<c>) as job
    Then violation PRECONDITION_FAILED
    Examples:
      | p | c |
      | 0 | 0 |
```

Из корня инструментария укажите каталог с этими двумя файлами.

```sh
npm run --silent contracts -- --root /path/to/print --stage mutations --mutation-kind invertCondition
```

Сценарий проходит. После инверсии первого правила заказ отклоняется по второй
причине с тем же кодом. Подмена первого правила получает `survived`, второго —
`untested`, поскольку исходная проверка остановилась на первой ошибке.
Итог — 0 обнаруженных подмен из 2.

Теперь замените строку данных `| 0 | 0 |` двумя строками `| 0 | 1 |` и `| 1 | 0 |`.
В каждом примере нарушается одно требование. При инверсии соответствующего
условия отказ исчезает, сценарий замечает `VIOLATION_MISSING`. Итог — 2 из 2.
Так можно проверить каждую причину отдельно ещё до выбора публичных кодов ошибок.

[Тесты движка](../../../tools/contracts/test/mutations.test.mjs) · [Мутационный анализ](README.md)
