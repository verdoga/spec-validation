# Полнота формализации

Чтобы найти операции без поведенческого правила, запустите отдельный этап.
Ему достаточно TypeSpec.

```sh
npm run --silent contracts -- --root tools/contracts/examples/approval --stage formalization
```

В этом примере проверяемые правила есть у 2 из 5 операций. Запуск
`--strong` успешно проверяет все заявленные обязательства. С дополнительным
флагом `--require-formalization` три пропуска дают код возврата 1.
Для каждого пропуска выводится `formalization.missing` с именем операции
и координатами объявления.

```sh
npm run --silent contracts -- --root tools/contracts/examples/approval --strong --require-formalization
python3 tools/validators/validate.py --root tools/contracts/examples/dispatch --spec-only --require-formalization
```

Флаг доступен на этапах с TypeSpec и включает проверку правил даже с
`compile` и `structural`. В API и разделе `contracts` набора укажите
`requireFormalization: true`. По умолчанию на этапах `formalization`,
`all` и `strong` отчёт информационный. Ошибки компиляции исключают оценку.

## Как читать JSON

В `formalization` поле `required` показывает, включено ли требование
для операций. Есть три независимые сводки.

- `operations` — конкретные операции проекта.
- `models` — именованные модели проекта в параметрах, результатах и [снимках](../decorators/snapshots.md),
  в том числе через поля, массивы, объединения, [пересечения](../decorators/intersections.md),
  кортежи и наследование.
  Достаточен один [инвариант](../decorators/invariants.md) модели, её
  поля или предка. Общий тип учитывается один раз.
- `properties` — собственные поля этих моделей с инвариантом на самом
  поле. Унаследованные поля учитываются у владельца. Поля исключённой
  модели пропускаются. Для форматов обмена и других моделей без инварианта
  нет обязательного порога.

`declared` — число объявлений. После вычета [исключений](../decorators/formalization.md)
`exempt` остаётся `total`. `covered` — число объявлений с правилом,
`percent` равно 100 × covered / total или `null` при пустом знаменателе.
`evidence` указывает первое подходящее правило. В `missing` видны
`id`, `source` и `reason`. Операция без правил получает `no-rule`,
с одними маркерами или константами — `no-checkable-rule`. У исключения
`reason` содержит причину автора, `annotation` — позицию декоратора.

[Этапы](stages.md) · [Покрытие сценариями](report.md)
