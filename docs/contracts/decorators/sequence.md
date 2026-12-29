# Разные действия по общему плану

Для повторения одной операции по элементам массива подходит
[`forEach`](iterations.md). Если в списке чередуются разные действия,
укажите один путь `sequence` у нескольких `@call` родителя. Поле `key`
выбирает место вызова, `args` задаёт его аргументы. Порядок и число
вызовов задаёт план. Итоговый журнал служит отдельной проверкой.

Сохраните каждую пару примеров в отдельном каталоге как `main.tsp`
и `calls.feature`. Из корня инструментария выполните команду с путём
к этому каталогу.

```sh
node tools/contracts/src/cli.mjs --root /path/to/project --stage scenarios --graphs --format json
```

## План во входном аргументе

В примере можно записать текст или скрыть запись. Обе операции участвуют
в одном плане. Для каждой команды `args` повторяет параметры своей операции.

```typespec
import "@spec-validation/contracts";
using Spec;
namespace Edit;

enum S { put, hide }
model Failure { reason: string; }
model Pending { index: uint32; }
op put(id: int32, text: string): string | Failure;
op hide(id: int32): void;
model Put { key: "put"; args: put::parameters; }
model Hide { key: "hide"; args: hide::parameters; }
model Written extends Put { reply: string | Failure; }
model Log { events: (Written | Hide)[]; }

@snapshot(Log)
@call(S.put, put, {
  sequence: "arg.list", key: "put", stopOn: Failure,
  pauseOn: Pending, observed: "new.data.events"
})
@call(S.hide, hide, {
  sequence: "arg.list", key: "hide",
  pauseOn: Pending, observed: "new.data.events"
})
op run(list: (Put | Hide)[]): void | Pending | Failure;
```

```gherkin
# language: ru
Функция: Изменение записей
  Сценарий: Ожидаем разрешения на третье действие
    Дано снимок до p = {"events":[]}
    Когда вызываю Edit.run(list=[{"key":"put","args":{"id":7,"text":"А"}},{"key":"hide","args":{"id":7}},{"key":"put","args":{"id":7,"text":"Б"}}]) как p
    И вызываю Edit.put(id=$p::arg.list.0.args.id, text=$p::arg.list.0.args.text) как a на p.Edit.S.put
    Тогда a имеет тип string = "OK"
    Когда вызываю Edit.hide(id=$p::arg.list.1.args.id) как b на p.Edit.S.hide
    Тогда b имеет тип void
    И p имеет тип Edit.Pending = {"index":2}
    И снимок после p = {"events":[{"key":"put","args":{"id":7,"text":"А"},"reply":"OK"},{"key":"hide","args":{"id":7}}]}
```

Все индексы начинаются с нуля. Для каждого аргумента нужна ссылка на его
поле в текущей строке плана. В вызове `hide` и литерал `7`, и ссылка
`$p::arg.list.0.args.id` дадут `FLOW_ORIGIN`, хотя значения совпадают.
Передайте ровно те параметры, которые есть в `args`, включая указанные
необязательные. Для операции без параметров укажите `"args":{}`.

## Где закончить обход

- Без остановки или паузы выполните весь план. Пустой план даёт ноль вызовов.
- `stopOn` задаёт один исход дочерней операции или список разных исходов.
  Первый такой вызов завершает всю группу **после** этого действия.
  При `Edit.Failure` на первом шаге в журнал попадёт только этот шаг.
- `pauseOn` задаёт исход родителя с обязательным целочисленным полем `index`.
  При этом исходе выполните действия **до** позиции `result.index`.
  Индекс должен указывать на существующее действие. При 0 ещё ничего
  не выполнено. Остановка по `stopOn` до паузы противоречит ожиданию.
- `observed` указывает массив в [снимке](snapshots.md) `new.data`.
  Запишите в порядке вызовов `key`, все `args` и фактический ответ `reply`.
  Для `void` поле `reply` запрещено, даже со значением `null`. В самом
  плане ожидаемый `reply` необязателен. Если в плане или журнале есть
  `type`, он должен совпасть с полным именем исхода, например `Edit.Failure`.

У всех мест одного плана должны совпадать настройки `pauseOn` и `observed`.
Ключи мест уникальны в группе, в списке действий они могут повторяться.
Если условия `when`, ограничения `after` и `on` отключили всю группу
и вызовов нет, план и журнал этой группы не сверяются. В активной группе
для каждого выполняемого действия нужен доступный шаг с его ключом.

## План после подготовки

Если аргументы нужно нормализовать, выделите отдельный одиночный шаг.
Его результат должен быть доступен до первого действия. Здесь
[`@inputFlow`](parent-flow.md) передаёт исходные строки, а
[`@ensures`](../conditions/collections.md) сверяет все тексты плана
с входными строками в нижнем регистре, сохраняя длину и порядок.

```typespec
import "@spec-validation/contracts";
using Spec;
namespace Tags;
enum S { prepare, add }
op add(text: string): void;
model Action { key: "add"; args: add::parameters; }

@ensures(#{eq: #[
  #{map: #[#{path: "result"}, #{path: "item.args.text"}]},
  #{map: #[#{path: "arg.lines"}, #{lower: #{path: "item"}}]}
]})
op prepare(lines: string[]): Action[];

@call(S.prepare, prepare)
@inputFlow(run::parameters.lines, S.prepare, prepare::parameters.lines)
@call(S.add, add, {sequence: "steps.Tags.S.prepare.result", key: "add"})
op run(lines: string[]): void;
```

```gherkin
# language: ru
Функция: Подготовка меток
  Сценарий: Два одинаковых текста после нормализации
    Когда вызываю Tags.run(lines=["A","a"]) как p
    И вызываю Tags.prepare(lines=$p::arg.lines) как q на p.Tags.S.prepare
    Тогда q имеет тип Tags.Action[] = [{"key":"add","args":{"text":"a"}},{"key":"add","args":{"text":"a"}}]
    Когда вызываю Tags.add(text=$q.0.args.text) как a на p.Tags.S.add
    И вызываю Tags.add(text=$q.1.args.text) как b на p.Tags.S.add
    Тогда p имеет тип void
```

Если подготовка возвращает модель с массивом `items`, допишите `.items`
к пути `sequence` и используйте `$q.items.0.args.text`. Когда план есть
только у успешного исхода подготовки, у каждого места укажите
`after: S.prepare` и `on` с этим исходом. Если несколько исходов содержат
разные планы, ключи каждого плана должны соответствовать доступным для
этого исхода шагам. Для общего шага без `on` достаточно, чтобы его ключ
встречался хотя бы в одном из этих планов.

Обоснуйте ожидаемое число действий независимо от журнала. Без отдельного
правила для подготовки укороченный план и такой же журнал могут совпасть.
Правила `stopOn` и `pauseOn` проверяют границу обхода. Условия, при которых
нужно ждать, и связь исхода родителя с ответами дочерних шагов задавайте
отдельными [условиями](../conditions/README.md) или [переходами](protocol.md).

## Графы и диагностика

В [графе данных](../graphs/README.md) рёбра `sequence` ведут от источника
плана к параметрам или к месту без параметров. Рёбра `observed` ведут
от мест вызова к полю снимка. В графе поведения `precedes` связывает
подготовку с потребителями плана.

В успешной трассе `planIndex` на рёбрах `step` и `dataFlow` даёт общую
позицию. Поле `iteration` на `step` считает повторы одного места.
Для `put, hide, put` это соответственно `0, 1, 2` и `0, 0, 1`.
В [`@returnFlow`](parent-flow.md) используйте местный номер `iteration`.

| Код | Что проверить |
|---|---|
| `call.sequence`, `call.key` | Обязательный путь к массиву, совместимость `args` с параметрами и уникальность непустых ключей. Исключите `count`, `forEach`, `parameter` у того же места |
| `call.stopOn`, `call.pauseOn`, `call.observed` | Допустимые исходы, поле `index`, путь и форму журнала, общие настройки группы |
| `CALL_COUNT`, `CALL_ORDER`, `CALL_FORBIDDEN` | Число действий, порядок вызовов и доступность шага |
| `CALL_ELEMENT`, `FLOW_ORIGIN` | Ключ, набор аргументов и точные ссылки на текущую позицию |
| `CALL_PAUSE`, `CALL_REPLY`, `CALL_OBSERVED` | Индекс паузы, ожидаемый ответ в плане и записи журнала |
| `CONDITION_UNKNOWN` | Наличие образцов данных плана, ответа и снимка, лимит сравнения |

[Повторные вызовы](iterations.md) · [Правила записи Gherkin](../gherkin/steps.md)
