# Отрицательные сценарии

Операция [`Parcel.dispatch`](../../../tools/contracts/examples/dispatch/main.tsp)
принимает только положительный вес. Для нуля ожидайте нарушение предусловия.

```gherkin
# language: ru
Функция: Проверка веса
  Сценарий: Нулевой вес
    Когда вызываю Parcel.dispatch(id="p", weight=0) как delivery
    Тогда нарушение PRECONDITION_FAILED
```

Код нарушения завершает сценарий. Его указывают сразу за отклонённым вызовом
или его [снимком](snapshots.md) и [измерениями](timing.md). При наличии `@snapshot` нужны оба снимка.
Положительная часть до этого вызова проверяется независимо. Ошибка в ней
сохраняется, даже когда последний шаг действительно нарушает заданное условие.
Поддерживаются только `PRECONDITION_FAILED`, `POSTCONDITION_FAILED`,
`INVARIANT_FAILED`, `TRANSITION_FORBIDDEN`, `CALL_FORBIDDEN`,
`RESOURCE_REUSED`, `WAIT_REQUIRED`, `SCHEDULE_MISMATCH`, `TIMEOUT_EXCEEDED`,
`RETRY_EXCEEDED`, `STATE_FLOW_ORIGIN`, `STATE_FLOW_SNAPSHOT`,
`STATE_FLOW_REOPENED` и `STATE_FLOW_CLOSED`. Неожиданный код остаётся ошибкой. Ожидаемый
код без фактического нарушения даёт `VIOLATION_MISSING`. Неизвестная операция,
неверный тип, опечатка в шаге и нехватка данных не превращаются в успешный отказ.

Ошибку, объявленную как возвращаемое значение операции, проверяют обычным
`Then reply is App.Failure`. Это допустимый путь по спецификации, он учитывается
в покрытии исходов. Образец такого ветвления с литералом `"heavy"` есть в
[английском сценарии](../../../tools/contracts/examples/dispatch/rejection.feature).

[Две причины отказа с одним кодом](../mutations/rejections.md) · [Сценарии](README.md)
