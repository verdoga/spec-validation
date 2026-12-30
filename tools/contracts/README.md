# Проверка контрактов

`spec-contracts` проверяет формальные контракты TypeSpec и оценивает покрытие
сценариями Gherkin без запуска приложения. Используйте доверенные проекты.
Импорт TypeSpec может загрузить JavaScript.

После [установки](../../docs/install.md) запустите проверку из корня инструментария.

```sh
npm run --silent contracts -- --root tools/contracts/examples/counters
npm run --silent contracts -- --root tools/contracts/examples/dispatch --stage check
npm run --silent contracts -- --root tools/contracts/examples/dispatch --stage all --graphs --format json
npm run --silent contracts -- --root tools/contracts/examples/counters --stage feasibility --format json
```

Первая команда запускает полный [строгий режим](../../docs/contracts/cli/strong.md).
Вторая проверяет правила и связи без сценариев. Третья выполняет обычный анализ
с Gherkin и включает графы в JSON. Чтобы проверить также модели Structurizr,
ссылки или ожидания к типам, используйте [общий CLI](../validators/README.md).
Четвёртая команда ищет допустимые примеры исходов по TypeSpec.

- [Язык контрактов](../../docs/contracts/README.md) и [справочник декораторов](../../docs/contracts/decorators/README.md).
- [Словарь Gherkin RU / EN](../../docs/contracts/gherkin/vocabulary.md) и [покрытие](../../docs/contracts/gherkin/coverage.md).
- [Команды](../../docs/contracts/cli/README.md), [этапы](../../docs/contracts/cli/stages.md) и [отключения](../../docs/contracts/cli/skips.md).
- [Точечные проверки](../../docs/contracts/cli/focus.md), [анализ исхода](../../docs/contracts/cli/focus-outcomes.md) и [вычислительные лимиты](../../docs/contracts/cli/limits.md).
- [Подготовка модели](../../docs/contracts/cli/cache.md), [тайм-ауты](../../docs/contracts/cli/timeouts.md) и [API Node.js](../../docs/contracts/cli/api.md).
- [Выполнимость исходов](../../docs/contracts/design/feasibility.md), [сохранность снимков](../../docs/contracts/design/changes.md) и [план исправлений](../../docs/contracts/cli/priorities.md).
- [Частичный анализ](../../docs/contracts/cli/partial-analysis.md) и [офлайн-сравнение JSON](../../docs/contracts/cli/compare.md).
