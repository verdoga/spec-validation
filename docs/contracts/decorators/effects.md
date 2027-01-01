# Дополнительные связи

Следующие обозначения сохраняют отношения для анализа зависимостей.
В этом разделе `resource` и `event` — ссылки на тип, член перечисления или
литерал. Идентификатор ресурса должен быть единым для всех его пользователей.
Аргумент `guard` задаёт условие применимости.

| Сигнатура | Заявленное свойство |
|---|---|
| `@reads(resource[, guard])` | Чтение |
| `@writes(resource[, guard])` | Запись |
| `@creates(resource[, guard])` | Создание значения или ресурса |
| `@consumes(resource[, guard])` | Однократное использование |
| `@invalidates(resource[, guard])` | Потеря актуальности |
| `@acquires(resource[, guard])` | Получение права |
| `@releases(resource[, guard])` | Освобождение права |
| `@exclusive(resource[, guard])` | Исключительный доступ |
| `@atomic(resource[, guard])` | [Сохранение данных при отказе](snapshots.md) для модели из `@snapshot`, иначе декларация атомарности |
| `@authorizedBy(resource[, guard])` | Необходимое разрешение |
| `@emits(event[, guard])` | Публикация |
| `@handles(event[, guard])` | Обработка |
| `@trigger(event[, guard])` | Событие запуска |
| `@delivers(event, count)` | Ожидаемая кратность доставки |
| `@finally(operation[, guard])` | Завершающее действие, в том числе при отказе |
| `@compensates(operation[, guard])` | Компенсация действия |
| `@waitsFor(operation[, guard])` | Ожидание |
| `@parallel(left, right)` | Пара независимых шагов |
| `@join(left, right)` | Синхронизация двух шагов |
| <code>@&#96;async&#96;</code> | Асинхронный вызов. Ключевое слово TypeSpec требует обратных кавычек |
| `@idempotent` | Допустим повтор с тем же эффектом |
| `@cancellable` | Поддержка отмены |
| `@timeout(ms)` | Ограничение времени в миллисекундах |
| `@retry(attempts)` | Предел повторов после первой попытки |
| `@scheduled(ms)` | Период в миллисекундах |

`left` и `right` ссылаются на члены перечисления шагов. Для `@delivers`
передают `int32`. В `@timeout`, `@retry` и `@scheduled` допустимы положительные
`int32` и выражения с таким результатом, например `@retry(#{path: "arg.limit"})`.
Как задать обязательную проверку и измерения конкретного вызова, показано
на странице [«Период, длительность и повторы»](../gherkin/timing.md).
Сохранение декларации и проверка ссылок не доказывают реальную семантику
планировщика, транзакций, контроля доступа, каналов или конкуренции.
Для вывода о реализации нужны наблюдения и отдельные тесты исполнения.
Для `@finally` укажите соответствующий шаг `@call` у того же владельца.
Например, для проверки вызова очистки на каждой ветви передайте шаг
`@call(..., {after: Site.action, always: true, count: 1})` и соответствующие
шаги сценария. Один маркер `@finally` не создаёт сценарий.

## Охрана записи по итоговому снимку

Если операция объявляет [`@snapshot`](snapshots.md), охрана `@writes` может
читать `old.data` и `new.data`. Симулятор вычисляет её по снимкам сценария,
в том числе при результате с `@error`. Истинная ветвь означает, что
декларация записи применима к указанным наблюдениям.

Операция пытается получить исключительный доступ к файлу и в трёх разных
ситуациях возвращает одинаковый отказ. В итоговом снимке сохранены наблюдения
непосредственно до и после попытки открыть файл. Охрана истинна, если до
открытия файла не было, а после открытия он наблюдался. В начальном снимке
наблюдений этой попытки ещё нет.

Сохраните спецификацию в `writes-example/main.tsp`.

```typespec
import "@spec-validation/contracts";
using Spec;

namespace CacheFile;

@error model Refused { reason: "unavailable"; }
model FileEntry { name: string; }
model OpenObservation {
  beforeOpen?: FileEntry;
  afterOpen?: FileEntry;
}

@snapshot(OpenObservation)
@writes("cache-file", #{and: #[
  #{absent: #{path: "new.data.beforeOpen"}},
  #{exists: #{path: "new.data.afterOpen"}}
]})
op claim(): Refused;
```

Сохраните сценарии в `writes-example/claim.feature`.

```gherkin
Feature: Conditional file write
  Scenario Outline: <case>
    Given snapshot before attempt = {}
    When I call CacheFile.claim() as attempt
    Then attempt is CacheFile.Refused = {"reason":"unavailable"}
    And snapshot after attempt = <observation>

    Examples:
      | case                 | observation                                                         |
      | File created         | {"afterOpen":{"name":"cache.tmp"}}                                  |
      | File already existed | {"beforeOpen":{"name":"cache.tmp"},"afterOpen":{"name":"cache.tmp"}} |
      | Open failed          | {}                                                                  |
```

После [установки](../../install.md) выполните из корня инструментария

```sh
node tools/contracts/src/cli.mjs --root writes-example --stage scenarios \
  --entry main.tsp --feature claim.feature --format json
```

Все три сценария имеют статус `passed`. В `scenarios[].hits.branches`
идентификатор правила `@writes` получает суффикс ` = true` для `File created`
и ` = false` для `File already existed` и `Open failed`. Если итоговый
снимок пропущен, сценарий получает `CONDITION_UNKNOWN`, и ветвь не засчитывается.
Переданные снимки позволяют проверить применимость охраны. Фактическую запись
на диске и то, какой вызов создал файл при гонке, по этим снимкам установить
нельзя.

[Каталог декораторов](README.md)
