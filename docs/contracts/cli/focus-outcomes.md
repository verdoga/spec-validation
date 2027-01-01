# Исход операции из состояния

После [точечной проверки](focus.md) с `--operation`, `--state` и `--outcome`
ищите `summary.scope.outcome` и соответствующую запись `transitionOutcomes`.
`rules` перечисляет основания вывода, `transition` указывает пригодный
переход, если он найден. `applicable` показывает, установлена ли применимость
операции в состоянии для проверки пропусков. Вывод об исходе может
отсутствовать, например если ошибка в охране исключила единственную дугу.
Тогда смотрите `diagnostics`. В полном `--stage check` обычные переходы
без отдельного вывода могут присутствовать только в графе.

| Статус и причина | Что установлено |
|---|---|
| `forbidden` / `contract-excludes-outcome` | Проверенные условия исключают этот исход из указанного состояния. В `rules` видны основания запрета. |
| `forbidden` / `declared-forbidden` | Запрет задан и проверен через `@outcome`. |
| `forbidden` / `requires-excludes-state` | Предусловия исключают вызов из этого состояния. `applicable` равно `false`, а `rules` указывает предусловия, использованные в проверке. |
| `allowed` / `declared-allowed` | `@outcome` явно разрешает исход. Если дуги нет, нужен переход к целевому состоянию. |
| `unknown` / `no-proof` | Доказательства запрета нет. Даже при наличии `transition` выполнимость исхода для реального входа остаётся открытым вопросом. |
| `unknown` / `limit` или `invalid-condition` | Выводу мешают предел анализа или ошибка условия. |
| `contradiction` / `conflicting-outcome` или `inconsistent-contract` | Декларации, условия или переходы несовместимы. Например, переход объявлен для запрещённого результата или исключены все исходы сигнатуры. |

Сверьте вывод с `diagnostics`. Для применимого исхода `transition.missing`
указывает отсутствие пригодного перехода или доказанного запрета. В обычном
`check` это предупреждение, при котором возможен код `0`. Переход,
противоречащий запрету, даёт `transition.outcome-conflict` и код `1`.
Предупреждение `transition.outcome-redundant` указывает на объявление
избыточного запрета и на другое состояние с подтверждённым входом.
`diagnostics[].rules` содержит запреты и предусловия.
Если конфликтуют сами аннотации, вывод `inconsistent-contract` может
сопровождаться `condition.contradiction` без `transition.outcome-conflict`.
При `unknown` и пределе откройте
[счётчики и диагностику](limits.md). При `unknown` без предела проверьте
ветвь по правилам и добавьте [сценарий](../gherkin/README.md) с подходящим
входом и ожидаемым состоянием, если исход должен быть выполним.

## Пример с четырьмя статусами

В [доставке](../../../tools/contracts/examples/dispatch/main.tsp) результат
`Parcel.Label` из `Parcel.Phase.Queued` имеет переход и даёт
`status: "unknown"`, `reason: "no-proof"`.

```sh
node tools/contracts/src/cli.mjs --root tools/contracts/examples/dispatch \
  --operation Parcel.prepare --state Parcel.Phase.Queued --outcome Parcel.Label --format json
```

Чтобы увидеть разные выводы об одном исходе без редактирования рабочего
проекта, создайте модель во временном каталоге. В каждой операции исход
`void` имеет переход. Операции различаются правилами для исхода `Review.Blocked`.
Оставьте каталог до конца примеров или до завершения [подготовки модели
с нарушением](cache.md#если-правила-пока-не-проходят-check).

```sh
review=$(mktemp -d)
cat > "$review/main.tsp" <<'TSP'
import "@spec-validation/contracts";
using Spec;
namespace Review;

@protocol(Phase.Pending)
enum Phase { Pending, Ready }
model Blocked { reason: string; }

@ensures(#{not: #{`is`: #[#{path: "result"}, "Review.Blocked"]}})
@transition(Phase.Pending, Phase.Ready, void)
op excludes(): void | Blocked;

@transition(Phase.Pending, Phase.Ready, void)
@transition(Phase.Pending, Phase.Pending, Blocked)
op declared(): void | Blocked;

@outcome(Phase.Pending, Blocked, "allowed")
@transition(Phase.Pending, Phase.Ready, void)
@transition(Phase.Pending, Phase.Pending, Blocked)
op allows(): void | Blocked;

@transition(Phase.Pending, Phase.Ready, void)
op missing(): void | Blocked;

@outcome(Phase.Pending, Blocked, "forbidden")
@transition(Phase.Pending, Phase.Ready, void)
@transition(Phase.Pending, Phase.Pending, Blocked)
op clashes(): void | Blocked;
TSP

cli=tools/contracts/src/cli.mjs
for operation in excludes declared allows missing clashes; do
  exit_code=0
  node "$cli" --root "$review" --entry main.tsp --operation "Review.$operation" \
    --state Review.Phase.Pending --outcome Review.Blocked --format json || exit_code=$?
  printf '%s — код выхода %s\n' "$operation" "$exit_code"
done
```

- `excludes` даёт код `0`, `forbidden` и `contract-excludes-outcome`.
  В `rules` есть идентификатор постусловия `@ensures`.
- `declared` даёт код `0`, `unknown` и `no-proof` с полем `transition`.
- `allows` даёт код `0`, `allowed` и `declared-allowed` с полем `transition`.
  В `rules` есть идентификатор разрешающей декларации `@outcome`.
- `missing` даёт код `0`, `unknown` и `no-proof` без `transition`.
  В предупреждении `transition.missing` ожидается `transitionMissing.unknown: 1`.
- `clashes` даёт код `1`, `contradiction` и `conflicting-outcome`.
  `transition.outcome-conflict` указывает правила перехода и запрета.

Если модель больше не нужна, удалите созданный файл и пустой каталог.

```sh
rm "$review/main.tsp"
rmdir "$review"
```

[Переходы и охраны](../graphs/guards.md) · [Декораторы протокола](../decorators/protocol.md) · [Сводка проверки](summary.md)
