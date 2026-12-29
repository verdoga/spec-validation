# Графы, семантические проверки и чувствительность сценариев

В [примере доставки](../../../tools/contracts/examples/dispatch/main.tsp) одна и та же операция
`Parcel.prepare` связывает тип возвращаемого значения, передачу наклейки и состояние посылки.
Постройте три представления спецификации из корня инструментария.

```sh
node tools/contracts/src/cli.mjs --root tools/contracts/examples/dispatch --stage graphs --format json
```

Этап `graphs` не читает Gherkin. Этап `check` запускает те же проверки, сохраняя
в отчёте метрики без подробного экспорта графов. На этапе `all` передайте `--graphs`,
чтобы при наличии сценариев дополнительно получить граф наблюдений `graphs.scenarios`.
Для чистого TypeSpec достаточно одного `main.tsp`. Операции, параметры, варианты
возврата появятся в отчёте и без дополнительных декораторов. Утверждения о порядке
вызовов и происхождении данных появятся после добавления [контрактов](../decorators/README.md).

## Как прочитать граф

Все три графа спецификации — ориентированные мультиграфы Graphology. Операции в них
связаны по одному и тому же полному имени. Один узел может иметь несколько рёбер
к одной цели с разными условиями и исходами. Графы в JSON получены через `export()`.
Загрузить их в Graphology можно через `MultiDirectedGraph.from`.
Для повторного запуска валидатора сохраните [модель вместе с графами](../cli/cache.md).

```js
import { MultiDirectedGraph } from "graphology";
import { runValidation } from "./tools/contracts/src/index.mjs";

const result = await runValidation({
  root: "tools/contracts/examples/dispatch",
  stage: "graphs"
});
if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));

const machine = MultiDirectedGraph.from(result.graphs.behavior);
machine.forEachEdge((key, attrs, from, to) => {
  if (attrs.kind === "transition") {
    console.log(from, "→", to, attrs.operation, attrs.outcome);
  }
});
```

Пример выдаёт три перехода.

| Из | В | Операция | Исход |
|---|---|---|---|
| `Parcel.Phase.Queued` | `Parcel.Phase.Ready` | `Parcel.prepare` | `Parcel.Label` |
| `Parcel.Phase.Queued` | `Parcel.Phase.Rejected` | `Parcel.prepare` | `"heavy"` |
| `Parcel.Phase.Ready` | `Parcel.Phase.Sent` | `Parcel.send` | `void` |

При прямой работе с API вызов `compileSpec({root, entries})` возвращает IR и
`structural`. Убедитесь в отсутствии ошибок компиляции до передачи IR в
`analyzeSpec(ir)`. Ответ этого вызова содержит экземпляры графов `data` и
`behavior`, а также `metrics` и отдельный список `diagnostics`.

[Проекции](projections.md) · [Проверки](diagnostics.md) · [Метрики](metrics.md) · [Чувствительность](sensitivity.md)

[Запуск](../cli/README.md) · [Все разделы](../README.md)
