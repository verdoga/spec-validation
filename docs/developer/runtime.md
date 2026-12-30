# Процессы, отчёты и кеш

## Где исполняется проверка

В [общем CLI](../../tools/validators/spec_validation/cli.mts) проверки идут
по плану последовательно. Проверка схем через Ajv запускается при загрузке
набора. Для `typespec`, `links` и `structurizr` [runner.mts](../../tools/validators/spec_validation/runner.mts)
передаёт запрос и получает результаты по IPC. Родитель создаёт временный
каталог и закрывает его в `finally`. На Unix [runNode](../../tools/validators/spec_validation/process.mts)
останавливает группу процессов, включая Java. При доработке изоляции
проверьте очистку после остановки и запуск следующей проверки.

У контрактов свой [дочерний процесс](../../tools/validators/spec_validation/checks/contract-runner.mts).
Для активных лимитов фаз или подготовки кеша он создаёт один
[рабочий поток](../../tools/contracts/src/validation-worker.mts) на запуск.
Поток передаёт момент начала и номер каждой фазы по [протоколу](../../tools/contracts/src/worker-protocol.mts).
Родитель следит за временем даже при синхронной работе компилятора.
Повторный вход в фазу расходует остаток её лимита.

Без активного таймера и подготовки `compileSpec` и `runValidation` начинают
компиляцию в вызывающем потоке. При первом импорте JavaScript за пределами
компилятора и встроенных декораторов загрузка останавливается до исполнения
модуля. [Отдельный поток](../../tools/contracts/src/compile-worker.mts)
заново компилирует точки входа со свежим кешем ES-модулей и CommonJS.
Поток компиляции передаёт модель и список корней совместно хранимых
условий. Родитель восстанавливает типы, структурный граф и метки условий
по этим корням. При запуске с таймером или подготовкой весь анализ уже
изолирован и второй поток не требуется.
[Передача модели](condition-dag.md#передача-и-кеш-v5)

При добавлении фазы согласуйте `phase(...)` в [index.mts](../../tools/contracts/src/index.mts),
`timeoutPhases` и группы имён в [timeouts.mts](../../tools/contracts/src/timeouts.mts),
`CONTRACT_PHASES` в [timeout-options.mts](../../tools/validators/spec_validation/timeout-options.mts)
и поле `timeouts` [схемы набора](../../tools/validators/spec_validation/schemas/suite.schema.json).
Проверьте, что отключённый этап не сокращает время общей фазы.
[Лимит процесса](../timeouts.md) охватывает и вывод отчёта.

## Как передаётся результат

| Получатель | Что проверить при изменении формата |
|---|---|
| Вызывающий код через API | После `postMessage` [report-transfer.mts](../../tools/contracts/src/report-transfer.mts) восстанавливает словари без прототипа, точные числа и типы данных сценария. Сравните отчёты с таймером и без него через `assert.deepEqual`. |
| Самостоятельный CLI | Рабочий поток передаёт части отчёта по протоколу и возвращает `rendered: true`. Родитель подтверждает каждую запись в stdout. Для большого JSON [json-report.mts](../../tools/contracts/src/json-report.mts) формирует части по мере готовности получателя. |
| Общий CLI | [cli-report.mts](../../tools/contracts/src/cli-report.mts) составляет сводку для [summary.mts](../../tools/validators/spec_validation/checks/summary.mts). В режиме JSON за строкой со сводкой идёт полный отчёт. Общий CLI читает его из временного файла с байтового смещения `reportOffset`. |

Метки совместного хранения условий остаются в `validation-worker`.
При передаче отчёта для API `postMessage` сохраняет общие ссылки в данных
графов. JSON раскрывает все вхождения условий.

Вывод импортированного JavaScript в `console.log` и `process.stdout`
[родитель направляет в stderr](../../tools/contracts/src/start-worker.mts).
Канал отчёта остаётся отдельным до завершения потока. При проверке изменений
запустите [js-imports.test.mts](../../tools/contracts/test/js-imports.test.mts).
Для наблюдения за фазами можно включить внутренний канал прогресса.
Метки попадут в stderr, JSON останется в stdout.

```sh
SPEC_VALIDATION_PHASE_PROGRESS=1 node tools/contracts/src/cli.mjs \
  --root tools/contracts/examples/counters --format json >/dev/null
```

## Что сохраняет подготовка

[Компилятор](../../tools/contracts/src/compiler.mts) строит `CompiledSpec`
с обязательным графом `structural`. Статический анализ добавляет `data`
и `behavior`. В [prepared-cache.mts](../../tools/contracts/src/prepared-cache.mts)
записи модели, диагностики и метрики отделены от секций графов. При чтении
[needsGraph](../../tools/contracts/src/index.mts) выбирает нужные графы,
поэтому у восстановленного `Spec` поле `structural` необязательно.
Сценарии перечитываются при каждом запуске с Gherkin.

Формат v5 сохраняет помеченные аргументы условий отдельными таблицами
и связывает их с атрибутами графов. При чтении кеша метки восстанавливаются
из таблиц. [Совместное хранение условий](condition-dag.md#передача-и-кеш-v5)

При изменении модели проверьте обе стороны формата — `records` и `restore`,
а для графов — `graphRecords` и `restoreGraph`. В случае несовместимости
обновите `version`. Функция `fingerprint` учитывает собранные модули
контрактов, а `trackImports` фиксирует обращения компилятора к файлам.
Для прямого импорта `.js` он также фиксирует ближайший `package.json`
и отсутствие манифестов на пути к нему. Поиск от каталога модуля идёт
вверх по реальному пути до первого манифеста, `node_modules` или корня.
Перед сравнением [актуальности кеша](../contracts/cli/cache-validity.md)
пересоберите исходники.

Временный файл для записи открывает родитель потока. Сохраните сверку
входов и подтверждение `cacheCommit` перед публикацией через `link` или
очисткой через `unlink`. После прерывания можно удалить только временный
файл с теми же `dev` и `ino`.

Для создания графов используйте `contractGraph()` из [contract-graph.mts](../../tools/contracts/src/contract-graph.mts),
для восстановления из отчёта — `importGraph` из `@spec-validation/contracts`.
Настройка экземпляра `MultiDirectedGraph` зависит от устройства индексов
соседей в Graphology 0.26. При обновлении запустите [graph-keys.test.mts](../../tools/contracts/test/graph-keys.test.mts).
Тесты проверяют имена `__proto__`,
`constructor` и `hasOwnProperty`, параллельные рёбра, копирование,
`clearEdges()`, экспорт и чтение из кеша.

[К руководству разработчика](README.md) · [Тесты и профилирование](testing.md)
