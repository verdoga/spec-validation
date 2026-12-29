# Как расширять проверки

Для нового правила подготовьте два случая с одинаковыми входными данными
кроме одного условия. Проверьте успех первого, код и место нарушения
во втором. Ожидания конкретного проекта задавайте в его наборе.

## Новая проверка общего валидатора

Простой образец — [проверка ссылок](../../tools/validators/spec_validation/checks/links.mts).

1. Добавьте имя и описание в `CHECKS` в [options.mts](../../tools/validators/spec_validation/options.mts).
   Из ключей выводится тип `Check`, формируются списки для `--check` и `--skip`.
2. В [plan.mts](../../tools/validators/spec_validation/plan.mts) расширьте `Config`
   и `PlannedCheck`. В `selection` определите, когда проверка применима,
   в `plan` сопоставьте её имени уже проверенные параметры. Учтите автопоиск,
   явный выбор, отключение и запуск по набору.
3. Реализуйте проверку в [checks](../../tools/validators/spec_validation/checks/)
   и вызовите её в `perform` из [runner.mts](../../tools/validators/spec_validation/runner.mts).
   Для путей и обхода используйте [files.mts](../../tools/validators/spec_validation/checks/files.mts).
   Возвращайте данные результата. Выводом занимается родительский CLI.
4. Согласуйте имя лимита в [timeout-options.mts](../../tools/validators/spec_validation/timeout-options.mts)
   с [схемой набора](../../tools/validators/spec_validation/schemas/suite.schema.json).
   При изменении формата обновите [загрузку набора](../../tools/validators/spec_validation/suite.mts),
   [описание входов](../inputs.md) и [нейтральный пример](../../tools/validators/examples/inventory/).
5. В [тестах валидатора](../../tools/validators/tests/) проверьте само правило,
   выбор через CLI, отказ на неверном наборе и остановку по лимиту.

## Декоратор и шаг Gherkin

Путь правила удобно проследить на `@timeout`. Оно сравнивает длительность
из сценария с пределом в миллисекундах. Таймеры процесса работают отдельно.

1. Опишите цель и аргументы декоратора в [lib/main.tsp](../../tools/contracts/lib/main.tsp).
   Зарегистрируйте имя в [decorators.mts](../../tools/contracts/src/decorators.mts).
   Вызов сохраняет применение в `program.stateMap(ruleKey)`.
2. В [extractor-rules.mts](../../tools/contracts/src/extractor-rules.mts)
   проверьте разрешение ссылок, владельца и порядок аргументов.
   Если модель в аргументе описывает параметры правила, укажите её позицию
   в `optionIndex`. В [Rule](../../tools/contracts/src/model.mts) нужны
   устойчивый идентификатор и координаты исходного применения.
3. Подключите статическую проверку и связи графа в [analysis.mts](../../tools/contracts/src/analysis.mts).
   Для `@timeout` функция `checkTiming` проверяет выражение и возвращает пути,
   а `verifyTiming` проверяет конкретный вызов в [timing.mts](../../tools/contracts/src/timing.mts).
4. Если нужны новые наблюдения, расширьте тип `Step` в [scenario-model.mts](../../tools/contracts/src/scenario-model.mts),
   разбор обеих языковых форм в `readStep` из [gherkin.mts](../../tools/contracts/src/gherkin.mts)
   и примеры в [vocabulary.mts](../../tools/contracts/src/vocabulary.mts).
   Добавьте обработку шага в [trace.mts](../../tools/contracts/src/trace.mts).
5. Определите, как правило влияет на [формализацию](../../tools/contracts/src/formalization.mts)
   и [покрытие](../../tools/contracts/src/coverage.mts). В [timing.test.mts](../../tools/contracts/test/timing.test.mts)
   длительность на границе проходит, превышение даёт `TIMEOUT_EXCEEDED`,
   а отсутствие обязательного измерения — `CONDITION_UNKNOWN`.

## Отдельный этап анализа контрактов

- Задайте имя и потребность в сценариях в [stages.mts](../../tools/contracts/src/stages.mts).
  Проверьте допустимые параметры в [pipeline-options.mts](../../tools/contracts/src/pipeline-options.mts),
  наследование настроек в [contract-options.mts](../../tools/validators/spec_validation/contract-options.mts)
  и ограничения [схемы набора](../../tools/validators/spec_validation/schemas/suite.schema.json).
- В [runValidation](../../tools/contracts/src/index.mts) укажите, когда запускать
  анализ, какие графы загрузить через `needsGraph` и как поступить при ошибке
  предыдущего этапа. Поставьте вызов `phase` перед самой работой.
  Если этап можно отключить, добавьте имя и зависимости в [skip-plan.mts](../../tools/contracts/src/skip-plan.mts).
- Расширьте [тип отчёта и recordSkips](../../tools/contracts/src/validation-report.mts).
  Задайте критерий успеха для `strong` в [quality.mts](../../tools/contracts/src/quality.mts).
  Проверьте [обмен отчётами и лимиты](runtime.md) и [тесты](testing.md)
  для отдельного этапа, полного запуска, пропуска и чтения из кеша.

[К руководству разработчика](README.md)
