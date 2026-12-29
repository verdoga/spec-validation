# Состояние системы в сценарии

Этап `system` показывает, какие состояния протоколов и какие полученные
ресурсы действуют после выбранного вызова. Каждый сценарий начинается
заново. Команда из корня инструментария строит журнал для
[примера со счётчиками](../../../tools/contracts/examples/counters/meters.feature).

```sh
node tools/contracts/src/cli.mjs --root tools/contracts/examples/counters --stage system --format json
```

Поле `system.initial` содержит начальные состояния из `@protocol`.
В `system.scenarios` для каждого вызова записаны его изменения. В [API](../cli/api.md)
функция `systemStateAt(system, scenarioId, position)` восстанавливает
снимок из журнала, в том числе после чтения отчёта из JSON.

```ts
import { runValidation, systemStateAt } from "@spec-validation/contracts";

const { system } = await runValidation({ root: "tools/contracts/examples/counters", stage: "system" });
if (system && "scenarios" in system && system.scenarios.length) {
  const state = systemStateAt(system, system.scenarios[0].id, 4);
  console.log(state?.protocols, state?.resources);
}
```

После четвёртого вызова первый счётчик находится в `Meter.Phase.Done`,
второй остаётся в `Meter.Phase.Active`. Позиция 0 означает момент до
первого вызова. Считаются только вызовы, включая дочерние. Неизвестный
сценарий и позиция за границами журнала дают `undefined`.

## Как читать снимок и журнал

- В `protocols` область `shared` означает одно состояние на протокол
  в сценарии. При `instances: true` начальное состояние задаётся для любого
  ключа, а в снимке запись `instance` появляется с первым переходом.
  Номер экземпляра начинается с 0 и относится к паре протокола и сценария.
- В `resources` видны активные [ресурсы](resources.md). Именованный
  ресурс имеет область `system`, типизированный — `instance` со своим
  строковым ключом. Поле `alias` указывает, какой вызов получил ресурс.
- В `steps` указаны позиция, псевдоним вызова и операция. В `transitions`
  видны состояния `from`, `to` и сработавшее правило `rule`. В `resources`
  видны также неудачные попытки. Счётчик `changes` складывает переходы,
  включая петли, и события ресурсов с `applied: true`. Повторное
  освобождение не снимает другой активный ресурс.

## Границы наблюдений

При `negative` журнал заканчивается перед отклонённым вызовом `rejected`.
Вызовы до него проверяются отдельно. Если сценарий получил статус
`invalid` или `unknown`, его исключают из журнала. При несогласованности
графа с вызовами выдаётся `system.trace`. В обоих случаях статус раздела
будет `partial`. Без сценариев видны объявления в `initial`, статус —
`not-evaluated` с причиной `no-scenarios`.

Для прямого вызова `analyzeSystem(ir, { scenarios, graph })` используйте
результат `runScenarios`. Если граф опущен, симулятор строит его заново.
События ресурсов вычисляются автоматически. Можно передать готовые
`events` и `eventsPartial` из `analyzeResources`. При неполных сведениях
поле `resourceEvents` равно `partial`. При явном `events: undefined`
или `--skip resources` в полном запуске там `skipped`. В этих случаях
пустой список не подтверждает освобождение всех ресурсов.

[Проектирование](README.md) · [Отчёт](../cli/report.md)
