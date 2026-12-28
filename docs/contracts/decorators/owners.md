# Владелец правила

В отчёте поле `owner` показывает, к какому типу, полю или операции
относится правило. Координаты `source` указывают, где оно объявлено.

```typespec
import "@spec-validation/contracts";
using Spec;
namespace Notes;

model Entry {
  @invariant(#{ne: #[#{path: "self"}, ""]}) title: string;
  @invariant(#{gt: #[#{path: "self"}, 0]}) rank: int32;
}
model Header { ...PickProperties<Entry, "title">; }

enum Site { send }
op send(text: string): void;
@call(Site.send, send)
@inputFlow(publish::parameters.title, Site.send, send::parameters.text)
op publish(title: string): void;
op repeat is publish;
```

- У `Header.title` действует проверка непустой строки. Проверка `rank`
  остаётся у `Entry.rank`. То же верно для `OmitProperties<Entry, "rank">`.
  Если выборка сама служит типом параметра, её поля проверяются и там.
- В `repeat` источником [передачи](parent-flow.md) становится
  `Notes.repeat::parameters.title`. Получателем остаётся
  `Notes.send::parameters.text`. Ссылка на параметр посторонней операции
  даёт `flow.parameter`, даже если имена параметров совпадают.

В `alias Page<T> = Box<Row<T>>` инвариант `Box` проверяется после
подстановки, например на `Box<Row<string>>` для `Page<string>`.
Если открытая модель наследует уже конкретный тип `Box<string>`,
его правила проверяются сразу. Для `op saveText is save<string>`
правила шаблона, в том числе [исключения](formalization.md), относятся
к `saveText`. Открытая операция не добавляет отдельного правила.
Если у метода `save<T>` есть свой параметр типа, подстановка аргументов
интерфейса оставляет метод открытым. В [расчёт полноты](../cli/formalization.md)
входит конкретная операция, например `op put is First.save<int32>;`.

[Каталог декораторов](README.md) · [Структурная проекция](structure.md)
