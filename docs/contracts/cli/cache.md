# Подготовка модели и графов

При одном запуске `all` или `strong` модуль `contracts` компилирует входы
TypeSpec один раз. Чтобы использовать эту работу в разных процессах,
сначала запустите `--prepare FILE`, затем указывайте `--prepared FILE`.
Команды доступны в Node.js и в [общем CLI Python](validator.md).

## От проверки связей до строгого режима

Из корня инструментов запустите команды на [модели счётчиков](../../../tools/contracts/examples/counters/).

```sh
set -eu
cli=tools/contracts/src/cli.mjs
root=tools/contracts/examples/counters
work=$(mktemp -d)
file="$work/counters.cache"

node "$cli" --root "$root" --prepare "$file" --timeout cache=30
node "$cli" --root "$root" --prepared "$file" --stage impact --target Meter.Reading.total
node "$cli" --root "$root" --prepared "$file" --stage mutations \
  --feature meters.feature --mutation-budget 100
node "$cli" --root "$root" --prepared "$file" --strong --require-formalization --format json
node "$cli" --root "$root" --clear-cache "$file"
rmdir "$work"
```

1. `--prepare` выполняет `check` без Gherkin. Только после успеха создаётся
   файл с промежуточной моделью (IR), правилами, диагностикой, метриками
   и тремя графами. Совместимы `--stage check` и `--require-formalization`.
   Сочетание `--prepare` и `--strong` недопустимо.
2. `--prepared` проверяет [актуальность файла](cache-validity.md) и берёт
   результаты компиляции и проверки связей из кеша. В памяти восстанавливаются
   только [нужные этапу графы](stages.md). Сценарии читаются заново. Можно
   менять `--feature`, цели и бюджеты анализа в пределах выбранного этапа.
3. `--clear-cache` удаляет один указанный файл. При необходимости повторите
   подготовку на том же пути. Автоматической перезаписи и очистки нет.

## Пути и результат

Путь кеша отсчитывается от текущего каталога. Укажите свободное имя в уже
существующем личном каталоге вне исходников. Повторяйте тот же `--root`
и выбор точек входа через `--entry`, набор или автопоиск. Для отдельного
`--stage gherkin` пропустите `--entry`. Этот этап обходит кеш.

В [отчёте](report.md) поле `cache.file` содержит абсолютный путь, а
`cache.status` — `created`, `reused` или `cleared`. Для решения об успехе
проверяйте также `ok`. Показатель `reused` подтверждает загрузку модели,
сами сценарии или анализ могут завершиться с ошибкой.

Экспорт `--graphs` предназначен для [Graphology](../graphs/README.md).
Входом `--prepared` служит только файл, созданный командой `--prepare`.
