# Передача снимка с выбранным отказом

Две пробы могут вернуть одинаковые данные отказа. Если журнал и получатель
хранят копии снимка с полем `returned`, равенство копий пропустит одновременную
подмену метки. Получатель при этом исключит из записи другой отказ.

В `main.tsp` две пробы занимают отдельные места вызова. `capture` проверяет
поля снимка и сопоставляет происхождение своего результата с результатом
шага, названного в `returned`.

```typespec
import "@spec-validation/contracts";
using Spec;
namespace Survey;

@error model Blocked { code: "blocked"; detail: string; }
alias Side = "east" | "west";
model Reading { east: Blocked; west: Blocked; returned: Side; }
model Ledger { reading: Reading; }
model Entry { kept: Side; }

op probe(): Blocked;
enum ProbeSite { east, west }
const east = #{path: "steps.Survey.ProbeSite.east.result"};
const west = #{path: "steps.Survey.ProbeSite.west.result"};
const returned = #{path: "new.data.returned"};
const result = #{path: "result"};

@snapshot(Reading)
@call(ProbeSite.east, probe)
@call(ProbeSite.west, probe, {after: ProbeSite.east, always: true})
@ensures(#{and: #[
  #{eq: #[#{path: "new.data.east"}, east]},
  #{eq: #[#{path: "new.data.west"}, west]}
]})
@ensures(#{`if`: #[
  #{eq: #[returned, "east"]},
  #{sameOrigin: #[result, east]},
  #{sameOrigin: #[result, west]}
]})
op capture(): Blocked;

@ensures(#{eq: #[#{path: "result.kept"}, #{`if`: #[
  #{eq: #[#{path: "arg.reading.returned"}, "east"]}, "west", "east"
]}]})
op fileReading(reading: Reading, failure: Blocked): Entry;
```

Добавьте в тот же файл `archive`. `@flow` проверяет передачу отказа
из `capture` в `fileReading`. Внешние `let` сохраняют результат и обе копии
из контекста `archive`. Внутри `eventually` выберите запись `capture`
с тем же источником результата и сравните все поля обеих копий
со снимком после этого вызова, включая `returned`.

```typespec
enum ArchiveSite { capture, fileReading }
const delivered = #{path: "steps.Survey.ArchiveSite.fileReading.arg.reading"};
const stored = #{path: "new.data.reading"};

@snapshot(Ledger)
@call(ArchiveSite.capture, capture)
@call(ArchiveSite.fileReading, fileReading, {after: ArchiveSite.capture, always: true})
@flow(ArchiveSite.capture, Blocked, ArchiveSite.fileReading, fileReading::parameters.failure)
@ensures(#{let: #["captured", #{path: "steps.Survey.ArchiveSite.capture.result"},
  #{let: #["stored", stored, #{let: #["delivered", delivered,
    #{eventually: #{and: #[
      #{eq: #[#{path: "event"}, "Survey.capture"]},
      #{sameOrigin: #[result, #{path: "captured"}]},
      #{eq: #[#{path: "new.data"}, #{path: "stored"}]},
      #{eq: #[#{path: "new.data"}, #{path: "delivered"}]}
    ]}}
  ]}]}
]})
op archive(): void;
```

Если несколько вызовов возвращают результат из одного и того же источника,
добавьте в условие наблюдаемый признак конкретного вызова, например
уникальный ключ попытки в его аргументах. `sameOrigin` сверяет метаданные
происхождения, а `eq` подтверждает равенство данных. Вывод относится
к наблюдениям, заданным в трассе.

## Проверка сценария

Сохраните рядом `archive.feature`. Обе пробы возвращают `Blocked`
с одинаковым содержимым. Ссылка `$west` указывает конкретный вызов.

```gherkin
Feature: A record of two probes
  Scenario: Keep the other failure
    Given snapshot before job = {"reading":{"east":{"code":"blocked","detail":"ice"},"west":{"code":"blocked","detail":"ice"},"returned":"west"}}
    When I call Survey.archive() as job
    Given snapshot before scan = {"east":{"code":"blocked","detail":"ice"},"west":{"code":"blocked","detail":"ice"},"returned":"west"}
    When I call Survey.capture() as scan at job.Survey.ArchiveSite.capture
    And I call Survey.probe() as east at scan.Survey.ProbeSite.east
    Then east is Survey.Blocked = {"code":"blocked","detail":"ice"}
    When I call Survey.probe() as west at scan.Survey.ProbeSite.west
    Then west is Survey.Blocked = {"code":"blocked","detail":"ice"}
    And scan is Survey.Blocked = $west
    And snapshot after scan = {"east":{"code":"blocked","detail":"ice"},"west":{"code":"blocked","detail":"ice"},"returned":"west"}
    When I call Survey.fileReading(reading={"east":{"code":"blocked","detail":"ice"},"west":{"code":"blocked","detail":"ice"},"returned":"west"}, failure=$scan) as entry at job.Survey.ArchiveSite.fileReading
    Then entry is Survey.Entry = {"kept":"east"}
    And job is void
    And snapshot after job = {"reading":{"east":{"code":"blocked","detail":"ice"},"west":{"code":"blocked","detail":"ice"},"returned":"west"}}
```

Из корня инструментария запустите проверку, указав каталог с двумя файлами.

```sh
node tools/contracts/src/cli.mjs --root /path/to/project --stage scenarios
```

- Для второго допустимого исхода укажите `$east` вместо `$west` в результате
  `scan` и `"returned":"east"` в снимке после `scan` и в обеих копиях.
  Результат `entry` тогда содержит `"kept":"west"`.
- Для контрольной подмены поменяйте `returned` только в аргументе `fileReading`
  и снимке после `job`. Обновите `kept` по новой метке. С полным контрактом
  это даёт `POSTCONDITION_FAILED` у `archive`. Если заменить его постусловие
  на `@ensures(#{eq: #[stored, delivered]})`, сценарий с подменой проходит.
- Отдельно замените `failure=$scan` на `failure=$east` в исходном сценарии.
  Равный по данным отказ приходит из другого шага, поэтому `@flow` даёт
  `FLOW_ORIGIN`.

[Снимки в сценариях](snapshots.md) · [Конечные трассы](../conditions/temporal.md)
