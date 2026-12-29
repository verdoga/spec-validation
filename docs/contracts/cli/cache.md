# Подготовка модели и графов

Чтобы повторно проверять сценарии без компиляции TypeSpec, сначала
запустите `--prepare FILE`, затем указывайте `--prepared FILE`.
Команды поддерживают `spec-contracts` и [общий валидатор](validator.md).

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
node "$cli" --root "$root" --prepared "$file" --format json
node "$cli" --root "$root" --clear-cache "$file"
rmdir "$work"
```

1. `--prepare` выполняет `check` без Gherkin. Только после успеха создаётся
   файл с моделью и результатами проверки. Можно добавить `--stage check`
   и `--require-formalization`.
   При подготовке нельзя передавать `--strong` и `--skip`.
2. `--prepared` проверяет [актуальность файла](cache-validity.md) и берёт
   результаты компиляции и проверки связей из кеша. Сценарии читаются
   заново. Можно менять `--feature`, цели и бюджеты анализа в пределах
   выбранного [этапа](stages.md).
   Без выбора этапа действуют [полные проверки](strong.md) или настройки
   набора. На этапах `all` и `strong` доступны [отключения](skips.md).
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
При `condition.limit` во время подготовки команда выдаёт [детали предела](report.md)
и завершает работу с ошибкой до записи файла.

Экспорт `--graphs` предназначен для [Graphology](../graphs/README.md).
Входом `--prepared` служит только файл, созданный командой `--prepare`.
