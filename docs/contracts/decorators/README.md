# Каталог декораторов Spec

Библиотека [@spec-validation/contracts](../../../tools/contracts/lib/main.tsp) добавляет
в TypeSpec 1.19.0 связи между существующими объявлениями. Структурные компоненты
API извлекаются из сигнатур. Обычные документационные комментарии остаются
человеческим пояснением и не нужны для вычисления графов.

## Подключение

Выполните `npm ci --ignore-scripts --no-audit --no-fund` в корне инструментария.
Для проверки внешнего проекта через команду `contracts` и существующий валидатор
`typespec` достаточно импорта в его TypeSpec. Обе команды подключают каталог
из инструментария в памяти при разрешении пакета в корне проверяемого проекта.
Зависимости в этом проекте при проверке не устанавливаются.
Для работы редактора или отдельной команды `tsp compile` установите в проверяемый
проект локальную библиотеку из `/path/to/spec-validation/tools/contracts` и
`@typespec/compiler@1.19.0` по правилам вашего менеджера пакетов. Сама по себе
компиляция TypeSpec проверяет ссылки и сигнатуры декораторов. Проверка согласованности
связей выполняется на стадии `check` или в полной цепочке.

## Пример

Пример задаёт один протокол выдачи и погашения билета. Публичная операция
`run` вызывает две операции кассы и передаёт билет между ними.

```typespec
import "@spec-validation/contracts";
using Spec;
namespace Booth;

scalar SessionId extends string;
@protocol(Phase.Idle, SessionId, {terminal: [Phase.Done]})
enum Phase { Idle, Issued, Done }

model Ticket { id: string; }
interface Register {
  @transition(Phase.Idle, Phase.Issued, Ticket)
  issue(): Ticket;

  @transition(Phase.Issued, Phase.Done, void)
  redeem(ticket: Ticket): void;
}

enum Site { issue, redeem }
@requires(#{gt: #[#{path: "arg.quantity"}, 0]})
op run(quantity: int32): void;

@@call(run, Site.issue, Register.issue);
@@call(run, Site.redeem, Register.redeem, {
  after: Site.issue, on: Ticket, count: 1
});
@@flow(run, Site.issue, Ticket, Site.redeem, Register.redeem::parameters.ticket);
```

В форме `@name(...)` цель — следующее объявление. В форме `@@name(target, ...);`
цель указывается явно. В таблицах ниже цель опущена. Обычно это операция.
`@protocol` относится к перечислению, `@invariant` применим также к модели,
её полю или параметру операции. `@formalizationException` применим к операции
или модели. Квадратные скобки в описании сигнатур обозначают необязательную часть.

## Разделы

- [Протоколы и условия](protocol.md)
- [Снимки данных и атомарный отказ](snapshots.md)
- [Инварианты моделей и полей](invariants.md)
- [Владелец правила при выборе полей, подстановке типа и копировании операции](owners.md)
- [Инварианты пересечений](intersections.md)
- [Обязательства и исключения](formalization.md)
- [Шаги, порядок и происхождение](calls.md)
- [Повторные вызовы](iterations.md)
- [Передача между родителем и дочерним шагом](parent-flow.md)
- [Дополнительные связи](effects.md)
- [Структурная проекция](structure.md)
- [Команды проверки](../cli/README.md)
