# Contracts

[Руководство](../../docs/contracts/README.md) · [Словарь шагов Gherkin RU / EN](../../docs/contracts/gherkin/vocabulary.md)

Модуль Node.js проверяет формальные контракты TypeSpec и оценивает покрытие
сценариями. Он работает локально, без языковой модели и запуска приложения.
Проверяйте доверенные исходники. Импорт TypeSpec может загрузить JavaScript.

Из корня инструментов после `npm ci --ignore-scripts --no-audit --no-fund` запустите
[пример отправки посылки](examples/dispatch/main.tsp). Нужен Node.js 22.18+
в ветке 22 либо 24.11+.

```sh
npm run --silent contracts -- --vocabulary
npm run --silent contracts -- --root tools/contracts/examples/dispatch --stage check
npm run --silent contracts -- --root tools/contracts/examples/dispatch --stage all --graphs --format json
```

Без Gherkin этап `all` проверяет типы, формальные условия и связи. Если сценарии
есть, он дополнительно проверяет допустимость шагов, покрытие и чувствительность
к [мутациям](../../docs/contracts/mutations/README.md) состояний, условий, источников
данных и вызовов. Автономные этапы описаны в [справке CLI](../../docs/contracts/cli/README.md).

- [Объявления TypeSpec](lib/main.tsp) и [каталог](../../docs/contracts/decorators/README.md).
- [Модуль ESM](src/index.mjs) и [API](../../docs/contracts/cli/api.md).
- [21 этап](../../docs/contracts/cli/stages.md), [анализ модели](../../docs/contracts/design/README.md) и [строгая проверка](../../docs/contracts/cli/strong.md).
- [Подготовка графов и очистка кеша](../../docs/contracts/cli/cache.md) через `--prepare`, `--prepared` и `--clear-cache`.
- [Время на каждую фазу](../../docs/contracts/cli/timeouts.md) через `--timeout` или `timeouts`.
- [Полнота формализации](../../docs/contracts/cli/formalization.md) и флаг `--require-formalization`.
- [Пример набора](examples/dispatch/suite.json) для [общего CLI](../validators/README.md).
- [Тесты](test/) запускаются через `npm test --workspace @spec-validation/contracts`.
