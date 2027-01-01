# Проекция необязательного массива

Если из каждого элемента необязательного массива нужно передать одно
значение в дочерний вызов, задайте проекцию через `map` в опции `forEach`.
Проверка `exists` позволяет прочитать массив в ветви, где он есть.
При его отсутствии верните пустой массив. Обе операции ниже вызывают
`save` для каждого `payload.id` в исходном порядке и сохраняют повторы.

```typespec
import "@spec-validation/contracts";
using Spec;
namespace Archive;

enum Site { save }
model Payload { id: string; label?: string; }
model Row { payload: Payload; }
model Batch { rows?: Row[]; }
op save(id: string): void;

const rows = #{path: "arg.batch.rows"};
const present = #{exists: rows};
const id = #{path: "row.payload.id"};

const inBranch = #{`if`: #[present, #{map: #[rows, "row", id]}, #[]]};
@call(Site.save, save, {forEach: typeof inBranch, parameter: save::parameters.id})
op saveInBranch(batch: Batch): void;

const rowsOrEmpty = #{`if`: #[present, rows, #[]]};
const afterChoice = #{map: #[rowsOrEmpty, "row", id]};
@call(Site.save, save, {forEach: typeof afterChoice, parameter: save::parameters.id})
op saveAfterChoice(batch: Batch): void;
```

В `inBranch` проекция выполняется внутри ветви с массивом. В `afterChoice`
сначала выбирается массив, а затем выполняется проекция. В обоих случаях
`row` сохраняет тип элемента `Row`, поэтому доступно вложенное обязательное
поле `row.payload.id`. Для поля `row.payload.label` нужна своя проверка
наличия внутри `map`. Проверка другого массива не даёт доступа к `rows`.
Недоступный путь даёт `call.collection`, а несовместимость
типа проекции с параметром — `call.element`.

```gherkin
# language: ru
Функция: Сохранение записей
  Сценарий: Поле с массивом отсутствует
    Когда вызываю Archive.saveInBranch(batch={}) как p
    Тогда p имеет тип void

  Сценарий: Идентификаторы передаются по порядку
    Когда вызываю Archive.saveAfterChoice(batch={"rows":[{"payload":{"id":"b"}},{"payload":{"id":"a"}},{"payload":{"id":"b"}}]}) как p
    И вызываю Archive.save(id="b") как b1 на p.Archive.Site.save
    И вызываю Archive.save(id="a") как a на p.Archive.Site.save
    И вызываю Archive.save(id="b") как b2 на p.Archive.Site.save
    Тогда p имеет тип void
```

Те же выражения работают с путём `old.data` при
[обходе снимка](iterations.md).
