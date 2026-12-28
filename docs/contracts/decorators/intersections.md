# Инварианты пересечений

Значение типа `A & B` должно удовлетворять [инвариантам](invariants.md)
обеих моделей, их предков и полей. В примере у записи должна быть
положительная версия и непустая подпись.

```typespec
import "@spec-validation/contracts";
using Spec;
namespace App;

@invariant(#{gt: #[#{path: "self.rev"}, 0]})
model Revision<T> { rev: int32; data: T; }
model Note {
  @invariant(#{ne: #[#{path: "self"}, ""]}) text: string;
}
alias Entry = Revision<string> & Note;
op save(x: Entry): void;
```

```gherkin
# language: ru
Функция: Сохранение записи
  Сценарий: Первая версия
    Когда вызываю App.save(x={"rev":1,"data":"x","text":"a"}) как s
    Тогда s имеет тип void
  Сценарий: Нулевая версия
    Когда вызываю App.save(x={"rev":0,"data":"x","text":"a"}) как s
    Тогда нарушение INVARIANT_FAILED
```

В [графе](structure.md) от `App.Entry` идут рёбра `intersection`
к `App.Revision<string>` и `App.Note`. При проверке пути `self.rev`
валидатор ищет поле у `App.Revision<string>`. То же правило действует
при прямом использовании этой специализации. В [покрытии](../cli/report.md)
оно учитывается один раз. Правило поля принадлежит `App.Note.text`.

Псевдонимы и вложенные пересечения сохраняют эти связи. В объединении
учитываются подходящие варианты. При копировании полей через `...` или
`PickProperties` сохраняются декораторы выбранных полей. Такое копирование
не переносит инвариант всей исходной модели.

[Полнота формализации](../cli/formalization.md) · [Каталог декораторов](README.md)
