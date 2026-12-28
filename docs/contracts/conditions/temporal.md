# Конечные трассы

```js
import { evaluateCondition } from "@spec-validation/contracts/src/conditions.mjs";

const trace = [{event: "start", time: 20}, {event: "finish", time: 60}];
evaluateCondition({within: ["start", "finish", 40]}, {trace}); // true
evaluateCondition({next: {eq: [{path: "event"}, "finish"]}}, {trace, index: 0}); // true
evaluateCondition({next: true}, {trace, index: 1, complete: false}); // null
```

`trace` — массив контекстов. `index` по умолчанию равен 0. Для `always`, `eventually`,
`until` учитывается и текущая позиция. Вложенное условие получает снимок конкретной
записи. В завершённой трассе `next` из последней позиции ложно. В незавершённой трассе
указывают `complete: false`. Тогда отсутствие следующего шага, отсутствие ожидаемого
события и выполнение `always` только на известном префиксе пока не дают ответа.
Если у одной из наблюдаемых записей нет времени, `within` не подтверждается.
Операторы порядка используют всю переданную трассу. Для проверки конкретной попытки
передайте её границы в виде отдельного массива.

Для сценария событием служит полное имя вызванной операции. При анализе TypeSpec
литеральные имена событий в `before`, `after` и `within` сверяются с реестром
операций. Для автономного вызова `evaluateCondition` подходят любые имена, совпадающие
с полем `event` записей трассы.

[Формальные условия](README.md) · [Сценарии](../gherkin/README.md)
