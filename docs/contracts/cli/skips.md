# Как отключить часть проверки

Для полного запуска передайте `--skip NAME` по одному разу для каждого
отключаемого имени. Список доступен без `--root`. В JSON каждая запись
содержит `id`, `description` и `alsoSkips` со всеми зависимыми проверками.

```sh
node tools/validators/validate.mjs --list-skips
node tools/contracts/src/cli.mjs --list-skips --format json
```

Следующий пример оставляет строгие требования к контрактам, пропускает
отдельную компиляцию TypeSpec с линтером, мутации и зависящую от них минимизацию.

```sh
node tools/validators/validate.mjs --root tools/contracts/examples/counters \
  --skip typespec --skip mutations --format json
```

## Что можно отключить

Только [общий валидатор](validator.md) поддерживает отключение целых проверок
`typespec`, `contracts`, `structurizr` и `links`. Список формируется из всех
применимых проверок проекта или набора. Если не осталось ни одной, команда
завершается с кодом 2. Отключение `typespec` сохраняет компиляцию, нужную
для самих контрактов.

Имена из таблицы работают в обоих CLI и в поле `skip` [API](api.md)
на этапах `strong` и `all`.

| Имя | Что изменится |
|---|---|
| `strong` | Обычный режим `all` без строгих порогов и автоматического требования правил у операций |
| `require-formalization` | Подсчёт формализации сохраняется. Отсутствие правила у операции само по себе допустимо |
| `formalization` | Отключаются оценка формализации и требование к операциям |
| `gherkin` | Сценарии не читаются. Отключаются `scenarios`, `coverage`, `sensitivity`, `mutations` и `minimize` |
| `scenarios` | Остаются синтаксис и словарь Gherkin. Отключаются исполнение, `coverage`, `sensitivity`, `mutations` и `minimize` |
| `coverage`, `sensitivity`, `mutations` | Отключается выбранная оценка и зависящая от неё `minimize` |
| `dataflow` | Отключается проверка связей входов и результатов. Граф `data` и покрытие `coverage.flows` остаются доступны |
| `resources` | Отключается проверка ресурсов. Журнал `system` содержит только изменения протоколов |
| `system` | Журнал состояний системы не строится. Проверка ресурсов сохраняется |
| `completeness` | Отключается только [оценка полноты проверок](../design/completeness.md) |
| `boundaries` | Отключаются граничные точки и зависящие от них `reachability`, `counterexamples`, `minimize` |
| `feasibility`, `changes` | Отключается выбранный этап [выполнимости исходов](../design/feasibility.md) или [анализа снимков](../design/changes.md) |
| `termination`, `reachability`, `counterexamples` | Можно по отдельности отключить оценку завершения, достижимости или поиск контрпримеров |
| `impact`, `complexity`, `minimize` | Отключается только указанный вид анализа |
| `priorities` | Отключается [план исправлений](priorities.md) |

`--skip gherkin` и `--skip scenarios` сохраняют статическую часть
[`dataflow`, `resources` и `system`](report.md#данные-и-состояние-системы), а также
статические оценки `completeness`. Если отключить `dataflow` или `resources`,
`completeness` пропустит зависимые оценки.
`--skip gherkin` сохраняет строгий режим, если он выбран. Для обычного анализа
без Gherkin есть `--spec-only`. Чтобы попросить только один этап, используйте
[`--stage NAME`](stages.md).

## Как увидеть результат

В общем JSON верхние поля `skipped` и `skipReasons` перечисляют отключённые
проверки проекта. Отключения внутри контрактов смотрите в `results[].report`
у элемента с `id: "contracts"`. Команда `spec-contracts` выдаёт этот отчёт
напрямую. В примере выше соответствующий фрагмент выглядит так.

```json
{
  "skipped": ["mutations", "minimize"],
  "skipReasons": {"mutations": "skip:mutations", "minimize": "skip:mutations"},
  "minimize": {"status": "not-evaluated", "reason": "skip:mutations"}
}
```

`skipped` включает и зависимые отключения. В `skipReasons` указана причина
для каждого имени. В разделах с собственной оценкой она повторяется в `reason`.
Успех относится только к оставшимся проверкам.
Отключённые этапы не дают прироста в `priorities`.

Например, полный обычный анализ может исключить все три оценки.

```sh
node tools/contracts/src/cli.mjs --root tools/contracts/examples/counters \
  --stage all --skip feasibility --skip changes --skip priorities --format json
```

У каждого из этих разделов ожидается `status: "not-evaluated"`, а `reason`
указывает соответствующее `skip:feasibility`, `skip:changes` или `skip:priorities`.

## Несовместимые параметры

- Отключение целой проверки верхнего уровня несовместимо с `--check`,
  `--stage` и отдельным запуском по `--prepared`.
- Внутри `contracts` параметр `--skip` применим к полным этапам `all` и
  `strong`. Для `--prepare`, `--clear-cache` и узких этапов он недоступен.
- Нельзя одновременно требовать и отключать одну проверку. Например,
  `--skip mutations` несовместим с `--mutation-budget`, `--skip gherkin` —
  с `--feature`, `--skip strong` — с `--strong` или `--stage strong`.
- Неизвестное имя, повтор одного имени или конфликт параметров дают код 2.

[Выбор проверок](validator.md) · [Тайм-ауты](timeouts.md) · [API](api.md)
