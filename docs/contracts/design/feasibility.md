# Выполнимость исходов операций

Этап `feasibility` проверяет альтернативы результата каждой операции. Он ищет
допустимый пример и проверяет, исключают ли исход правила. Достаточно
скомпилированного TypeSpec. Сценарии Gherkin на этом этапе не читаются.

Из корня инструментария после [установки](../../install.md) запустите
проверку [модели счётчиков](../../../tools/contracts/examples/counters/main.tsp).

```sh
node tools/contracts/src/cli.mjs --root tools/contracts/examples/counters --stage feasibility
node tools/validators/validate.mjs --root tools/contracts/examples/counters \
  --stage feasibility --timeout feasibility=30 --format json
```

Первый отчёт показывает счётчики и до пяти примеров исходов. Во втором
откройте `results[].report.feasibility` у `id: "contracts"`. Смотрите
`operation`, `outcome`, `error`, `status` и `reason` в `results`.

| Статус исхода | Как читать |
|---|---|
| `possible` | `witness` содержит проверенные значения аргументов `arg` и результата `result`. При наличии протокола или снимка смотрите также `states`, `afterStates`, `guards` и `snapshot` с `old` и `new` |
| `impossible` | Достаточное основание исключения в поддерживаемой части условий. `rules` указывает правила и координаты. При `all-states-exclude-outcome` смотрите `states` с причинами запрета по состояниям |
| `unknown` | Причина в `reason`. Например, `no-witness`, `no-values`, `condition-unknown`, `missing-transition`, `conflicting-outcome`, `additional-obligations`, `invalid-condition`, `invalid-model` или `limit` |

Пример подтверждает один модельный вызов. Проверка учитывает типы и
инварианты значений, предусловия, постусловия, инварианты операции и
применимые переходы. Если для подтверждения нужны события, дочерние вызовы,
сроки или другие недоступные наблюдения, исход может остаться `unknown`.
Например, поле `origin` в значении результата само по себе не подтверждает
происхождение для `sameOrigin`. Для этого нужна наблюдаемая связь вызовов.
Если прямое предусловие требует неконечного состояния, а переход для
исхода из него отсутствует, возможен `unknown` с причиной `missing-transition`.
Для вывода `impossible` требуется доказанный запрет.
Достижимость состояния от начального проверяйте отдельно на этапе
[`reachability`](reachability.md). Для наблюдений последовательности вызовов
используйте [Gherkin](../gherkin/README.md).

## Постусловие исключает объявленный отказ

Поместите этот фрагмент в `main.tsp` доверенного проекта, где доступен
`@spec-validation/contracts`. Запустите `--stage feasibility --format json`
с `--root` этого проекта.

```typespec
import "@spec-validation/contracts";
using Spec;
namespace Review;

@error model Refused { reason: string; }

@ensures(#{not: #{`is`: #[#{path: "result"}, "Review.Refused"]}})
op submit(): true | Refused;
```

У `Review.submit` исход `Review.Refused` получает `impossible` с причиной
`postcondition-excludes-outcome`. В `diagnostics` появится предупреждение
`feasibility.impossible`. Если переход или явное разрешение из состояния
объявляет тот же исключённый исход, диагностика получает уровень `error`.
Для сравнения уберите `@ensures` и повторите запуск. Смотрите, исчезло ли
доказательство запрета и появился ли `witness` для отказа.

## Статус и границы этапа

`total`, `possible`, `impossible` и `unknown` учитывают все рассмотренные
исходы. `evaluated` означает, что среди них нет открытых исходов, `partial`
означает `unresolved-outcomes` или `limit`, а `not-evaluated` с причиной
`empty` означает, что подходящих исходов нет. При `examplesTruncated: true`
список `results` сокращён до 10 000 записей или примерно 8 миллионов
символов JSON. Счётчики сохраняются.

Поиск примеров использует конечные выборки, в том числе логические значения,
члены перечислений и значения рядом с границами условий. Отсутствие примера
оставляет `unknown`. Действуют [`outcome-work`](../cli/limits.md) и общий
бюджет. На одну операцию анализ допускает до 256 применимых правил,
64 параметров и 12 протоколов. Проверяются до 96 исходов одной операции,
остальные учитываются как `unknown` с причиной `limit`. Для исхода проверяется
до 64 состояний на протокол и до 192 комбинаций для поиска примера.
При глубоком построении примеров длина массива или кортежа ограничена
32 элементами, а глубина — 20 уровнями.
При исчерпании предела исход может остаться `unknown` с причиной `limit`.
Больший `--limit outcome-work=60000` повышает бюджет работы, фиксированные
пределы числа состояний и размера примеров действуют и при этом запуске.
[`--timeout feasibility=30`](../cli/timeouts.md) отдельно ограничивает время.

[Этапы](../cli/stages.md) · [Область после статической ошибки](../cli/partial-analysis.md)
