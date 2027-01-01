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
Сравнение обязательного поля-дискриминатора со строковым литералом в `if`
уточняет варианты объединения в обеих ветвях. Если поле `mode` имеет только
значения `"direct"` и `"steps"`, можно прочитать `answers` в первой ветви,
а `steps` во второй.

```json
{"if": [
  {"eq": [{"path": "arg.content.mode"}, "direct"]},
  {"path": "arg.content.answers"},
  {"path": "arg.content.steps"}
]}
```

Уточнение сохраняется при чтении через `let` и обходе выбранного массива.
В `flatMap` условие `if` уточняет варианты текущего элемента. После
`filter` такое сравнение уточняет варианты каждого отобранного элемента
в последующем обходе. Для члена строкового `enum` сравнивайте со значением
члена. Например, для `Article: "article"` используйте `"article"`.
Читаемое поле должно быть доступно во всех оставшихся вариантах.
Локальная функция, введённая через `define`, использует схему аргумента
из `call`. Если ветви `if` возвращают массивы, элементы обеих ветвей
должны подходить параметру вызываемой операции. Типы элементов сохраняются
при `slice`, `filter`, `sortBy` и `map`.

Набор допустимых значений дискриминатора можно задать в предикате `filter`
через `contains`. Первый операнд должен быть известным непустым массивом
строк, в том числе привязанным через `let`. Второй операнд должен обращаться
к полю текущего элемента.

```json
{"map": [
  {"filter": [{"path": "arg.records"}, "record",
    {"contains": [["created", "renamed"], {"path": "record.kind"}]}]},
  {"path": "item.key"}
]}
```

При [снимке](snapshots.md) доступны `"old.data.ids"` и выражения с
`{path: "old.data.ids"}` или `{old: "data.ids"}`. Обход берёт данные до
операции. В [сценарии](../gherkin/snapshots.md) нужны оба снимка.

В `forEach` необязательное поле можно проверить прямым обращением
в `exists` или `absent`. Например, `{absent: {path: "old.data.disabled"}}`
истинно при отсутствии поля и ложно при значении `false`. Поле должно быть
объявлено. Для чтения необязательного поля требуется доказательство
наличия в текущей ветви `if` или охране `@call`. Проверка `exists` разрешает
читать значение также внутри созданного массива.

```json
{"if": [
  {"exists": {"path": "old.data.mode"}},
  [{"path": "old.data.mode"}],
  []
]}
```

В объединении весь проверяемый путь должен быть объявлен хотя бы в одном
варианте. При чтении этого пути после `exists` учитываются только варианты,
в которых он доступен. Тип значения должен подходить во всех этих вариантах.
Так можно выбрать поле входа, снимка или результата шага, которое есть лишь
в части вариантов, либо отобрать такие элементы через `filter`.
Если у варианта поле может появиться через `$type` зарегистрированного
подтипа, анализ сообщает `call.collection` для проверяемого пути.

Проверка `exists` для `old.data.settings` разрешает чтение обязательного
`old.data.settings.mode`. Для необязательного `mode` нужна проверка
самого `old.data.settings.mode`. Тот же порядок действует для полей
`item` и именованных элементов. Например, если `filter` проверяет
`{exists: {path: "item.settings"}}`, следующий `map` может читать
`item.settings.mode`, когда `mode` обязателен.

Оба способа обойти необязательный массив с `map` показаны в разделе
[«Проекция необязательного массива»](optional-array-projection.md).

Если проверка `absent` входит в `and`, для чтения в ветви «иначе» остальные
части должны следовать из условий вызова или его предшественника `after`.
Учитываются проверки наличия и равенства строк для `arg` и `old.data`
одного родителя.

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

## Остановка по исходу

`stopOn` завершает `forEach` на первом вызове с указанным исходом **включительно**.
Укажите один исход дочерней операции или непустой список разных исходов.
Без такого исхода требуется весь массив. Для фиксированного `count`
остановка недопустима (`call.stopOn`).

```typespec
import "@spec-validation/contracts";
using Spec;
namespace Check;
enum S { read }
model Failure { reason: string; }
op read(id: int32): string | false | Failure;

@call(S.read, read, {
  forEach: "arg.ids", parameter: read::parameters.id, stopOn: [false, Failure]
})
@inputFlow(run::parameters.ids, S.read, read::parameters.id)
op run(ids: int32[]): void;
```

```gherkin
# language: ru
Функция: Чтение записей
  Сценарий: Вторая запись отсутствует
    Когда вызываю Check.run(ids=[7,8,9]) как p
    И вызываю Check.read(id=$p::arg.ids.0) как a на p.Check.S.read
    Тогда a имеет тип string = "OK"
    Когда вызываю Check.read(id=$p::arg.ids.1) как b на p.Check.S.read
    Тогда b имеет тип false
    И p имеет тип void
```

Здесь третий вызов дал бы `CALL_COUNT`. Если следующий шаг с `after: S.read`
обходит тот же массив, ему остаются позиции 0 и 1. С дополнительным
`on: string` останется только позиция 0. За точные ссылки по исходным
индексам отвечает [`@inputFlow`](parent-flow.md).

Для чередования разных действий используйте [общий план `sequence`](sequence.md).

[Шаги и потоки](calls.md) · [Границы симуляции](../gherkin/limits.md)
