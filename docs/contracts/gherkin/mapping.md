# От шага до графа и обратно

Проследим отправку посылки весом 1 кг. Откройте рядом
[основной контракт](../../../tools/contracts/examples/dispatch/main.tsp)
и [сценарий](../../../tools/contracts/examples/dispatch/dispatch.feature).

```gherkin
Когда вызываю Parcel.dispatch(id=$parcel, weight=1) как delivery
И вызываю Parcel.prepare(id=$parcel, weight=1) как ticket на delivery.Parcel.Step.prepare
Тогда ticket имеет тип Parcel.Label = {"id":"p"}
И состояние Parcel.Phase.Ready
Когда вызываю Parcel.send(id=$parcel, label=$ticket) как sent на delivery.Parcel.Step.send
Тогда sent имеет тип void
И состояние Parcel.Phase.Sent
И delivery имеет тип void
```

1. **Структура.** Компилятор знает сигнатуры `Parcel.prepare` и `Parcel.send`.
   В `graphs.structural` первое объявление возвращает `Parcel.Label` или `"heavy"`.
   Параметр `Parcel.send::parameters.label` имеет тип `Parcel.Label`.
   Одной совместимости типов недостаточно для установления источника значения.
2. **Допустимый поток.** Строка 33 в `main.tsp` задаёт `@flow`. В `graphs.data`
   ребро `flow` идёт от `Parcel.dispatch#Parcel.Step.prepare` к
   `Parcel.dispatch#Parcel.Step.send`. Его атрибуты `origin` и `target`
   показывают `Parcel.prepare::result:Parcel.Label` и `Parcel.send::parameters.label`.
3. **Поведение.** Строки 31–32 задают `@call` и порядок. Шаг отправки разрешён после
   выдачи наклейки и обязателен ровно один раз при этом исходе. В `graphs.behavior`
   дуги `transition` ведут из `Queued` в `Ready` и затем в `Sent`. Альтернативная
   ветвь с результатом `"heavy"` ведёт в `Rejected` без отправки.
4. **Трасса.** В строке 12 сценария `label=$ticket` даёт фактическое для сценария
   ребро `dataFlow` от `dispatch.feature:18/ticket` к `dispatch.feature:18/sent`
   с `parameter="label"` в `graphs.scenarios`. Число 18 обозначает строку данных
   в `Примеры`. Исходная координата вызова остаётся в `source` узла.
5. **Покрытие.** Поле `attributes.rule` у ребра `flow` из пункта 2 является ключом
   в `coverage.flows.evidence`. Находим оба сценария, а по их `id` —
   `scenarios[].steps[].source` с адресом каждого шага. В обратном направлении
   `scenarios[].hits.flows` содержит идентификатор правила в TypeSpec.

Правило `Parcel.dispatch@flow:main.tsp:33:1` покрывают `dispatch.feature:18` и `dispatch.feature:19`.

При переносе строк пересоберите отчёт. Чтобы найти правило по типу ребра,
сохраните пример как `flows.mts` в корне инструментария и выполните `node flows.mts`.

```ts
import { runValidation } from "@spec-validation/contracts";

const report = await runValidation({
  root: "tools/contracts/examples/dispatch",
  stage: "scenarios",
  graphs: true
});
if (!report.ok || !report.graphs?.data || report.coverage.status !== "evaluated") {
  throw new Error(JSON.stringify(report.diagnostics));
}
for (const {attributes} of report.graphs.data.edges) {
  if (attributes?.kind === "flow" && typeof attributes.rule === "string") {
    console.log(attributes.rule, report.coverage.flows.evidence[attributes.rule] ?? []);
  }
}
```

В успешной трассе `attributes.rule` у ребра `step` ведёт к `@call`, у
подтверждённого `dataFlow` к `@flow`, `@derive`, [`@inputFlow` или
`@returnFlow`](../decorators/parent-flow.md) или к [`@call` с `sequence`](../decorators/sequence.md#графы-и-диагностика).
У `beforeState` и `afterState` это ссылка на `@transition`. Подстановка литерала вместо ссылки разобрана
[в примерах нарушений](errors.md).

[К началу раздела](README.md)
