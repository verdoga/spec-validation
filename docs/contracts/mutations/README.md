# Мутационный анализ контрактов

Мутация — это подмена одного правила контракта. Валидатор повторяет
подходящие сценарии и показывает, какие изменения остались незамеченными.
Файлы проекта сохраняются без изменений.

## Проверка источника и числа вызовов

В [контракте публикации](../../../tools/contracts/examples/bulletin/main.tsp)
у рабочей и утверждённой версий одинаковый тип. В [сценарии](../../../tools/contracts/examples/bulletin/release.feature)
обе содержат `{"revision":1}`. Ссылка `version=$checked` указывает
на утверждённую версию. Если в `@flow` подменить источник на рабочую
версию, сценарий обнаружит ошибку `FLOW_ORIGIN`.

После [установки](../../install.md) выполните команды из корня инструментария.

```sh
node tools/contracts/src/cli.mjs --root tools/contracts/examples/bulletin --stage mutations
node tools/contracts/src/cli.mjs --root tools/contracts/examples/bulletin --stage mutations \
  --mutation-kind replaceSource --mutation-kind changeCount --mutation-budget 100 \
  --threshold mutations=100 --format json
```

Первая команда проверяет [все шесть видов подмен](operators.md).
Вторая выбирает два вида и допускает 100 повторов. В `mutations.byKind`
видна одна обнаруженная подмена источника и пять изменений кратности.
Порог `mutations=100` требует обнаружить все учитываемые подмены.
При отсутствии оценок любой явно заданный порог даёт ошибку.

## Как найти недостающие наблюдения

В `mutations.results` сравните `before` и `after`. По `rule` и `source`
найдите правило TypeSpec, а по `scenarios[].id` — соответствующие трассы.

- Для `survived` проверьте, действительно ли контракт должен исключать
  изменённое поведение. Уточните ожидания или само правило.
- Для `untested` смотрите `reason`. При `uncovered` нужен сценарий,
  при `budget` увеличьте `--mutation-budget` или сузьте выбор видов.
- Для `skipped` подходящей подмены нет. [Причины и расчёт](semantics.md)
  помогут отличить этот случай от нехватки наблюдений.

Фильтр и лимит доступны на этапах `mutations`, `coverage`, `minimize` и `all`.
По умолчанию [строгий режим](../cli/strong.md) проверяет все виды.
У [чувствительности переходов](../graphs/sensitivity.md) отдельная оценка
и собственный лимит.

[Отказы с одним кодом](rejections.md) · [Порядок повторов](order.md) · [Руководство](../README.md)
