# Gherkin, проверка сценариев и покрытие

Сценарий задаёт входные данные, последовательность вызовов и ожидаемые исходы.
Валидатор проверяет, допускает ли такую последовательность модель TypeSpec.
Код приложения не запускается. Ожидаемые данные в сценарии — примеры, с которыми
должны согласоваться типы, переходы, условия и происхождение значений.

- [Полный словарь RU / EN](vocabulary.md) и машинно-читаемые примеры.
- [Запись шагов](steps.md) и [параметризация](outlines.md).
- [От шага до графа и обратно](mapping.md) с адресами кода и сценария.
- [Контролируемые нарушения](errors.md) и [отрицательные сценарии](negative.md).
- [Критерии покрытия](coverage.md) и [проверка силы ожиданий](quality.md).
- [Границы симуляции](limits.md).

## Первый запуск

В корне инструментов установите зависимости через `npm ci --ignore-scripts --no-audit --no-fund`.
Воспроизведите проверку [посылки](../../../tools/contracts/examples/dispatch/main.tsp).

```sh
npm run --silent contracts -- --root tools/contracts/examples/dispatch --stage gherkin
npm run --silent contracts -- --root tools/contracts/examples/dispatch --stage coverage
npm run --silent contracts -- --root tools/contracts/examples/dispatch --graphs --format json
```

Первая команда проверяет Gherkin и словарь автономно. Вторая компилирует TypeSpec,
проверяет формальные контракты и сопоставляет с ними сценарии. Третья включает
графы в JSON. При отсутствии `.feature` удобны этапы `compile`, `check`, `graphs`
или `all` без порогов. Подробности в [руководстве CLI](../cli/README.md).

Настройка словаря и сценарии пишутся независимо от приложения. Входные проекты
должны быть доверенными, поскольку TypeSpec может импортировать модули JavaScript.

[Все разделы](../README.md)
