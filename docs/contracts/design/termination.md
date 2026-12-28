# Завершимость протокола

Проверьте, может ли процесс из каждого достижимого состояния попасть хотя бы
в одно объявленное конечное состояние. Добавьте список `terminal` в
[`@protocol`](../decorators/protocol.md). Пример с повторной попыткой
содержит путь к завершению и отдельный цикл.

```typespec
import "@spec-validation/contracts";
using Spec;
namespace App;

@protocol(P.New, string, {terminal:[P.Done]})
enum P { New, Waiting, Retry, Done }

@transition(P.New,P.Done,void) op accept():void;
@transition(P.New,P.Waiting,void) op defer():void;
@transition(P.Waiting,P.Retry,void) op repeat():void;
@transition(P.Retry,P.Waiting,void) op again():void;
```

Сохраните пример как `main.tsp` и передайте путь к его каталогу из корня инструментов.

```sh
node tools/contracts/src/cli.mjs --root /path/to/project --stage termination --format json
```

В `termination.protocols["App.P"]` смотрите следующие группы.

| Поле | Результат |
|---|---|
| `reachable`, `unreachable` | Вершины, достижимые по рёбрам из начала, и оставшиеся |
| `canFinish` | Вершины, найденные обратным обходом от всех конечных |
| `withoutExit` | Достижимые вершины вне `canFinish`. Здесь это Waiting и Retry |
| `deadEnds` | Достижимые вершины без исходящих рёбер вне списка конечных |
| `closedCycles` | Достижимые циклические компоненты сильной связности без исходящих рёбер наружу |
| `openCycles` | Циклические компоненты с выходом. Повторы могут продолжаться бесконечно |

В примере тупиков нет. Добавление `@transition(P.Retry,P.Done,void) op complete():void;`
даёт выход из цикла. При отсутствии `terminal` список `withoutExit` пуст,
оценка завершимости пропускается с причиной `no-terminal`.

Анализ топологии учитывает все объявленные переходы. Для проверки охран
и поиска фактических путей используйте [достижимость](reachability.md).
При самостоятельном запуске `termination.no-exit` обозначает риск по графу.
В [контрпримеры](counterexamples.md) попадают только подтверждённые состояния.

[Все проверки](README.md) · [Реализация](../../../tools/contracts/src/termination.mjs)
