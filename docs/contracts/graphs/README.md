# Графы спецификации и сценариев

В [примере доставки](../../../tools/contracts/examples/dispatch/main.tsp)
операция `Parcel.prepare` возвращает наклейку или отказ. Чтобы понять,
кому передают наклейку и как меняется состояние посылки, сопоставьте три
[графа спецификации](projections.md) с данными из Gherkin.

| Вопрос | Поле отчёта | Что найти |
|---|---|---|
| Какие типы связывают операции? | `graphs.structural` | Модель `Parcel.Label` среди исходов `prepare` и в параметре `send` |
| Откуда берётся значение? | `graphs.data` | Ребро `flow` от шага подготовки к шагу отправки |
| Когда разрешена отправка? | `graphs.behavior` | Переход `Ready → Sent` у `Parcel.send` |
| Какие сценарии подтверждают правило? | `graphs.scenarios` | [Вызовы, состояния и передачу по ссылке](../gherkin/mapping.md) |

## Экспорт

Выполните из корня инструментария после [установки](../../install.md).

```sh
node tools/contracts/src/cli.mjs --root tools/contracts/examples/dispatch --stage graphs --format json
node tools/contracts/src/cli.mjs --root tools/contracts/examples/dispatch --stage all --graphs --format json
```

`graphs` проверяет TypeSpec и выдаёт три графа без чтения Gherkin.
`all --graphs` добавляет граф сценариев при наличии трасс.
Для [метрик](metrics.md) и [диагностики](diagnostics.md) спецификации
достаточно `--stage check`.

Экспорт `--graphs` записывает условия в развёрнутом виде. Каждое вхождение
остаётся на своей позиции, в том числе при чтении подготовленной модели.
[Пример большого условия](../conditions/large.md#пример-проверки)

## Как получить переходы в Node.js

В [API](../cli/api.md) передайте экспортированный граф в `importGraph`.
Операции в разных графах сопоставляйте по полному имени. Между двумя
узлами может быть несколько рёбер с разными условиями и исходами.

```ts
import { importGraph, runValidation } from "@spec-validation/contracts";

const report = await runValidation({
  root: "tools/contracts/examples/dispatch",
  stage: "graphs"
});
if (!report.ok || !report.graphs?.behavior) {
  throw new Error(JSON.stringify(report.diagnostics));
}

const machine = importGraph(report.graphs.behavior);
machine.forEachEdge((key, attrs, from, to) => {
  if (attrs.kind === "transition") {
    console.log(from, "→", to, attrs.operation, attrs.outcome);
  }
});
```

| Из | В | Операция | Исход |
|---|---|---|---|
| `Parcel.Phase.Queued` | `Parcel.Phase.Ready` | `Parcel.prepare` | `Parcel.Label` |
| `Parcel.Phase.Queued` | `Parcel.Phase.Rejected` | `Parcel.prepare` | `"heavy"` |
| `Parcel.Phase.Ready` | `Parcel.Phase.Sent` | `Parcel.send` | `void` |

[Условия переходов](guards.md) · [Чувствительность](sensitivity.md) · [Руководство](../README.md)
