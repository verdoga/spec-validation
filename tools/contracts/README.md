# Проверка контрактов

`spec-contracts` проверяет формальные контракты TypeSpec и оценивает покрытие
сценариями Gherkin без запуска приложения. Используйте доверенные проекты.
Импорт TypeSpec может загрузить JavaScript.

После [установки](../../docs/install.md) запустите проверку из корня инструментария.

```sh
npm run --silent contracts -- --root tools/contracts/examples/counters
npm run --silent contracts -- --root tools/contracts/examples/dispatch --stage check
npm run --silent contracts -- --root tools/contracts/examples/dispatch --stage all --graphs --format json
```

Первая команда запускает полный [строгий режим](../../docs/contracts/cli/strong.md).
Вторая проверяет правила и связи без сценариев. Третья выполняет обычный анализ
с Gherkin и включает графы в JSON. Чтобы проверить также модели Structurizr,
ссылки или ожидания к типам, используйте [общий CLI](../validators/README.md).

- [Язык контрактов](../../docs/contracts/README.md) и [справочник декораторов](../../docs/contracts/decorators/README.md).
- [Словарь Gherkin RU / EN](../../docs/contracts/gherkin/vocabulary.md) и [покрытие](../../docs/contracts/gherkin/coverage.md).
- [Команды](../../docs/contracts/cli/README.md), [этапы](../../docs/contracts/cli/stages.md) и [отключения](../../docs/contracts/cli/skips.md).
- [Точечные проверки](../../docs/contracts/cli/focus.md), [анализ исхода](../../docs/contracts/cli/focus-outcomes.md) и [вычислительные лимиты](../../docs/contracts/cli/limits.md).
- [Подготовка модели](../../docs/contracts/cli/cache.md), [тайм-ауты](../../docs/contracts/cli/timeouts.md) и [API Node.js](../../docs/contracts/cli/api.md).
