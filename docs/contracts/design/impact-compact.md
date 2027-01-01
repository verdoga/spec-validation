# Компактный отчёт о влиянии

Когда у многих полей общий тип, одинаковые пути до потребителей
повторились бы в каждой строке. В режиме `compact` анализ охватывает
все цели, а ориентированные рёбра хранятся один раз в `impact.dependencies`.
Подробности можно получить из сохранённого JSON без TypeSpec и Gherkin.

## Восстановление строки

Из корня инструментария передайте JSON из CLI в скрипт на TypeScript.

```sh
node tools/contracts/src/cli.mjs --root tools/contracts/examples/dispatch \
  --stage impact --format json | node --input-type=module-typescript -e '
import { text } from "node:stream/consumers";
import { expandImpact, type ValidationReport } from "@spec-validation/contracts";
const { impact }: ValidationReport = JSON.parse(await text(process.stdin));
if (!impact || !("mode" in impact)) throw new Error("Нет результатов анализа влияния");
const row = expandImpact(impact, "Parcel.Label.id");
console.log(row.direct, row.indirect, row.chains);
'
```

В [примере доставки](impact.md) скрипт покажет `prepare`, `send`, `dispatch`
и подтверждённую передачу наклейки. Небольшой отчёт хранит подробные строки
сразу. Для цели вне отчёта функция выбрасывает `RangeError`.

## Поля JSON

- В `results[]` есть строка на каждую известную цель. При `mode: "compact"`
  поле `target` содержит запрошенное имя, а `key` при наличии — разрешённый
  псевдоним операции. Числа в `counts` соответствуют длинам списков подробной
  строки, включая прямые и косвенные операции, правила, пути и сценарии.
  Правило `@flow` с несколькими исходами даёт одну запись в каждом из списков
  `flows` и `chains`. Варианты восстанавливаются из рёбер общего `impact.flows`,
  а общий `origin` использует идентификатор объединения из `resultGroup` в `impact.rules`.
- Для восстановления сохраните **весь раздел** `impact`. Функция использует
  также `operations`, `rules`, `flows` и `invocations`. Порядок рёбер влияет
  на выбор одного из равных по длине путей.
- `mode` описывает форму отчёта. Полноту проверки показывают `status` и
  `processed` относительно `total`. Неизвестные имена остаются в диагностике.

Чтобы запросить подробности, укажите `--stage impact --target Parcel.Label.id`.
Даже для отдельной цели возможен компактный формат, если пути очень длинны.
Раскрывайте такие строки по одной с помощью `expandImpact`.

[Влияние изменения](impact.md) · [API Node.js](../cli/api.md)
