# Как проверить ожидание состояния

В [сценарии отказа](../../../tools/contracts/examples/dispatch/rejection.feature)
есть два наблюдения для посылки весом 11 кг.

```gherkin
Then ticket is "heavy"
And state Parcel.Phase.Rejected
```

Первый шаг выбирает результат `"heavy"`. Второй требует, чтобы посылка
перешла из `Queued` в `Rejected`. Если оставить только первый шаг,
переход будет покрыт даже в сценарии, который пропустит ошибку в целевом
состоянии.

## Как найти слабое ожидание

```sh
node tools/contracts/src/cli.mjs --root tools/contracts/examples/dispatch \
  --stage sensitivity --threshold sensitivity=100 --format json
```

В готовом примере `coverage.transitions.covered` и `sensitivity.detected`
равны 3. Первое число показывает, сколько переходов пройдено, второе —
для скольких обнаружена подмена цели.

В своём отчёте найдите в `sensitivity.results` записи со статусом `survived`.
По `rule` и `source` откройте переход в TypeSpec. По `scenarios[].id`
найдите сценарии, где подмена осталась незамеченной. Добавьте проверку
ожидаемого состояния сразу после вызова. Для [нескольких экземпляров](snapshots.md)
укажите ключ. Затем повторите команду для своего проекта.

Если статус `untested`, проверьте `reason`. Например, `uncovered` означает,
что нужен сценарий, проходящий через этот переход.

[Как считается чувствительность](../graphs/sensitivity.md) · [Покрытие](coverage.md) · [Сценарии](README.md)
