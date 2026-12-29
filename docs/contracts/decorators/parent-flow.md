# Передача между родителем и дочерним шагом

`@inputFlow(source, site, parameter[, rule])` требует прямой ссылки на
аргумент родителя. `@returnFlow(site, result, outcome[, rule])` требует
вернуть результат дочернего шага, когда родитель выбирает исход `outcome`.
Модель опций принимает путь `field` и условие `when`. Для пути через
объединение действуют те же [правила общего обязательного поля](calls.md),
что и для `@flow`.

```typespec
import "@spec-validation/contracts";
using Spec;
namespace App;
model Request { id: string; }
model Response { token: string; }
enum S { read }
op read(id: string): Response;

@call(S.read, read)
@inputFlow(run::parameters.request, S.read, read::parameters.id, {field: "id"})
@returnFlow(S.read, Response, string, {field: "token"})
op run(request: Request): string;
```

```gherkin
Feature: Transfer
  Scenario: Parent
    When I call App.run(request={"id":"x"}) as p
    And I call App.read(id=$p::arg.request.id) as x at p.App.S.read
    Then x is App.Response = {"token":"ok"}
    And p is string = $x.token
```

Аргумент `$p::arg.request.id` доступен непосредственному дочернему вызову.
При возврате по ссылке `$x.token` результат `$p` доступен только после
подтверждения возврата. Источник должен принадлежать этому же родителю.
Подстановка равного литерала или псевдонима другого шага даёт `FLOW_ORIGIN`.

Для ответа с литералом JSON сохраняется ранний доступ из других ветвей
с момента вызова. Внутри своей ветви потомок может ссылаться на ответ
предка только после его явного подтверждения в `Then`. Например, передача
`$p` в аргумент вызова `at p.App.S.read` до подтверждения `p` замкнула бы
причинную цепочку и даёт `INVALID_REFERENCE`. Для передачи исходных данных
используйте `$p::arg.request.id`.

Для ссылки в снимке и ключе проверяемого состояния важно, был ли ответ
подтверждён **к моменту наблюдения**. Условие или лимит времени читает
`vars.p` на момент вызова потомка. Поздний `Then` не открывает задним
числом ни значение, ни тип, ни источник. При нехватке данных вычислитель
возвращает `CONDITION_UNKNOWN`. Измерение времени не подтверждает ответ.

При обходе `forEach: "arg.ids"` с `@inputFlow` из того же массива в тот же
параметр нужны ссылки `$p::arg.ids.0`, `$p::arg.ids.1` и далее. Для
фиксированного числа повторов передать элементы по порядку позволяет
`{each: true}`. Для возврата с повторного места обязателен номер вызова
с нуля, например `{index: 1, field: "token"}` для второго вызова.
Оба направления входят в метрику `flows` и подтверждаются рёбрами `dataFlow`.

[Повторы](iterations.md) · [Словарь шагов](../gherkin/vocabulary.md)
