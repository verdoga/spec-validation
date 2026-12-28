# Повторные вызовы

У `@call` опция `count` задаёт точное число вызовов. Вместо неё можно
задать `forEach` и ссылку `parameter`. Шагу с номером 0 передают первый
элемент, шагу с номером 1 второй. Повторы сохраняются.

```typespec
import "@spec-validation/contracts";
using Spec;
namespace App;
enum S { load, save }
model Row { active: boolean; items: string[]; }
model Batch { rows: Row[]; }
op load(): Batch | false;
op save(key: string): void;

@call(S.load, load)
@call(S.save, save, {
  after: S.load, on: Batch,
  forEach: {flatMap: [
    {filter: [{path: "steps.App.S.load.result.rows"}, {path: "item.active"}]},
    {path: "item.items"}
  ]},
  parameter: save::parameters.key
})
op run(): void;
```

```gherkin
Feature: Batch
  Scenario: Active rows
    When I call App.run() as p
    And I call App.load() as x at p.App.S.load
    Then x is App.Batch = {"rows":[{"active":true,"items":["A","B"]}]}
    When I call App.save(key="A") as a at p.App.S.save
    And I call App.save(key="B") as b at p.App.S.save
    Then p is void
```

В опциях TypeSpec используйте модель выражения. Простой путь можно
записать строкой. Путь от `arg` или результата одиночного шага проходит
по обязательным полям. Для разных исходов укажите `after` с `on`.
Выражение может использовать `history.App.S.load` как массив записей.
Например, `{map: [{path: "history.App.S.load"}, {path: "item.result"}]}`
собирает результаты. `{cartesian: [{path: "arg.names"}, {path: "arg.ids"}]}`
даёт пары. Чтение шага задаёт зависимость. Весь источник должен быть
получен до первого потребителя. Цикл даёт `call.cycle`.

При двух повторяющихся местах `after`, `@flow` и `@derive` связывают
вызовы по номеру. Отбор `on` нумерует только подходящие исходы. Если два
шага обходят один и тот же массив, отбор сохраняет соответствующие элементы.
Один источник может питать несколько вызовов. Одиночный потребитель может
использовать любой подходящий более ранний результат. Равные данные
двух вызовов не делают их псевдонимы взаимозаменяемыми.

В дочернем вызове `iteration.index` даёт номер на этом месте с нуля.
У родителя `history.App.S.save.0.arg.key` хранит аргумент первого вызова.
Доступны также `result` и `type`. В `steps.App.S.save` виден последний вызов.

[Шаги и потоки](calls.md) · [Границы симуляции](../gherkin/limits.md)
