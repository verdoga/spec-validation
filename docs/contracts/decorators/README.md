# Каталог декораторов Spec

Декораторы `Spec` задают проверяемые правила для объявлений TypeSpec.
Типы параметров и результатов уже есть в сигнатурах. Добавьте условия,
переходы и связи вызовов, которые должны соблюдаться при работе с ними.
Обычные комментарии служат пояснениями.

## Подключение

После [установки](../../install.md) добавьте в файл TypeSpec две строки
из начала примера, `import "@spec-validation/contracts";` и `using Spec;`.
Для обеих [команд проверки](../cli/README.md) этого достаточно.
Валидатор не устанавливает зависимости в проверяемом проекте.

Для редактора или самостоятельного `tsp compile` подключите в проекте
локальный пакет из `/path/to/spec-validation/tools/contracts` и
`@typespec/compiler@1.19.0`. Компиляция проверяет ссылки и сигнатуры.
Для проверки согласованности правил используйте `--stage check`.

## Пример

В протоколе выдачи и погашения билета публичная операция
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
цель указывается явно. В таблицах справочника цель опущена. Обычно это операция.
`@protocol` относится к перечислению, `@invariant` применим также к модели,
её полю или параметру операции. `@formalizationException` применим к операции
или модели. Квадратные скобки в описании сигнатур обозначают необязательную часть.

## Как выбрать декоратор

| Задача | Декораторы |
|---|---|
| Ограничить входы и результаты | [`@requires`, `@ensures`, `@invariant`](../conditions/README.md) |
| Задать ключ получателя операции | [`@receiver`](protocol.md#получатель-операции) |
| Задать допустимые изменения состояния | [`@protocol`, `@transition`](protocol.md) |
| Разрешить или запретить исход из конкретного состояния | [`@outcome`](protocol.md#какие-исходы-возможны-из-состояния) |
| Проверить изменение данных или их сохранность при отказе | [`@snapshot`, `@atomic`](snapshots.md) |
| Проверить сбои до и после фиксации, откат и восстановление | [`@recoveryPlan`](recovery.md) |
| Проверить значение модели, свойства или параметра | [`@invariant`](invariants.md), [наследование и выбор полей](owners.md), [пересечения](intersections.md) |
| Указать, кто, кого и когда вызывает | [`@call`, `@forbids`](calls.md), [кратность и `forEach`](iterations.md) |
| Проверить порядок разных действий, остановку, паузу и журнал | [Общий план `sequence`](sequence.md) |
| Проследить происхождение данных | [`@flow`, `@derive`](calls.md), [`@inputFlow`, `@returnFlow`](parent-flow.md) |
| Проследить передачу через снимок между вызовами | [`@stateFlow`](state-flow.md) |
| Описать ресурсы, события, сроки и параллельность | [Дополнительные связи](effects.md) |
| Обосновать исключение из оценки | [`@formalizationException`](formalization.md) |

[Структурный граф](structure.md) · [Шаги Gherkin](../gherkin/README.md) · [Руководство](../README.md)
