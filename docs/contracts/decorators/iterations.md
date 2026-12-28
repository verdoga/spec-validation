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

Путь от `arg` или результата одиночного шага можно записать строкой.
Для `arg.value.ids` при `value: A | B` обе модели должны иметь обязательное
поле `ids` с массивом. Отсутствие поля хотя бы в одном варианте даёт
`call.collection`, несовместимый с параметром тип элемента — `call.element`.
При [снимке](snapshots.md) доступны `"old.data.ids"` и выражения с
`{path: "old.data.ids"}` или `{old: "data.ids"}`. Обход берёт данные до
операции. В [сценарии](../gherkin/snapshots.md) нужны оба снимка.

У одиночного шага `after` с `on` выбирают тип результата. В истории повторов
`history.App.S.load` остаются все записи. Если `load` возвращает `Row | false`,
передайте в `map` только записи с исходом `App.Row`.

```typespec
forEach: {map: [
  {filter: [{path: "history.App.S.load"}, {eq: [{path: "item.type"}, "App.Row"]}]},
  {path: "item.result"}
]}
```

Сравнение с полным именем исхода уточняет тип только после этого `filter`.
Без отбора `{map: [{path: "history.App.S.load"}, {path: "item.result"}]}`
собирает все результаты. `{cartesian: [{path: "arg.names"}, {path: "arg.ids"}]}`
даёт пары.
Чтение шага задаёт зависимость. Весь источник должен быть получен до первого
потребителя. Цикл даёт `call.cycle`.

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
