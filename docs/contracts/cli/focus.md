# Точечная проверка контрактов

Начните с `--stage check`, чтобы проверить правила и связи всей выбранной
модели. Если известна проблемная операция, сузьте следующий запуск. Оба CLI
выбирают `check` автоматически при любом селекторе. Команды выполняются
из корня инструментария на примере [доставки](../../../tools/contracts/examples/dispatch/).

```sh
root=tools/contracts/examples/dispatch
node tools/contracts/src/cli.mjs --root "$root" --stage check
node tools/contracts/src/cli.mjs --root "$root" --operation Parcel.prepare
node tools/contracts/src/cli.mjs --root "$root" --operation Parcel.prepare \
  --state Parcel.Phase.Queued
node tools/validators/validate.mjs --root "$root" --suite suite.json --entry main.tsp \
  --operation Parcel.prepare --state Parcel.Phase.Queued --outcome Parcel.Label --format json
```

Выбирайте область по вопросу, который хотите проверить.

- `--operation` проверяет собственные правила операции и нужный контекст.
  Можно указать точное имя, известный псевдоним или однозначный суффикс,
  например `prepare`. При неоднозначности CLI перечисляет полные имена.
- `--state` в сочетании с `--operation` ограничивает проверку переходов
  и исходов одним исходным состоянием. Указывайте полный идентификатор
  члена протокола, например `Parcel.Phase.Queued`.
- `--outcome` дополнительно выбирает один исход из сигнатуры операции.
  Копируйте значение в форме, хранящейся в модели. Для именованного типа
  это, например, `Parcel.Label`, для `void` — `void`. Для литералов и
  сложных типов удобно вывести `operation.returns` через [API](#поиск-идентификатора-правила).
  Отрицательный числовой литерал передавайте через `=`, например `--outcome=-1`.
- `--rule` проверяет одно правило по точному идентификатору. С `--operation`
  проверяется также принадлежность этого правила указанной операции. Правила
  протокола и другие правила без операции выбирайте одним `--rule`.

Для всех четырёх команд ожидается код `0`. В `results` последней будет только
`contracts`. Внутри `report` ожидаются `stage: "check"`, `focus.partial: true`,
`focus.scope.kind: "outcome"` и `focus.scope.protocol: "Parcel.Phase"`.
В прямом CLI `spec-contracts` и в [API](api.md) эти поля находятся сразу
в объекте отчёта.

Для строкового литерала сохраните двойные кавычки внутри аргумента.
Команда завершится с кодом `0`. Поле `focus.scope.outcome` содержит
кавычки вокруг `heavy` как часть значения.

```sh
node tools/contracts/src/cli.mjs --root tools/contracts/examples/dispatch \
  --operation Parcel.prepare --state Parcel.Phase.Queued --outcome '"heavy"' --format json
```

## Поиск идентификатора правила

Скопируйте `diagnostics[].rule` из JSON диагностики. Для пересечения охран
идентификаторы конкретных переходов указаны в
`diagnostics[].transitionOverlap.branches[].rule`, а основания анализа исхода
есть в `transitionOutcomes[].rules`. Для `--rule` нужен идентификатор
правила целиком. Поле `diagnostics[].id` идентифицирует сообщение о проверке.

При успешном запуске с селектором используйте `focus.selectedRules`.
Текстовый отчёт обоих CLI показывает до пяти выбранных идентификаторов
и число остальных. В JSON эти примеры доступны в
`summary.scope.selectedRuleExamples`, полный список — в `focus.selectedRules`.
Следующий блок берёт идентификатор первого правила выбранного исхода из
отчёта и повторяет проверку этого правила. Ожидаются код `0`,
`focus.scope.kind: "rule"` и один идентификатор в `focus.selectedRules`.

```sh
root=tools/contracts/examples/dispatch
rule=$(node tools/contracts/src/cli.mjs --root "$root" --operation Parcel.prepare \
  --state Parcel.Phase.Queued --outcome Parcel.Label --format json | node -e '
  const report = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  if (!report.ok || !report.focus?.selectedRules.length) process.exit(1);
  console.log(report.focus.selectedRules[0]);
')
node tools/contracts/src/cli.mjs --root "$root" --operation Parcel.prepare --rule "$rule" --format json
node tools/validators/validate.mjs --root "$root" --suite suite.json --rule "$rule" --format json
```

Чтобы найти идентификатор без диагностики и фильтра по исходу, скомпилируйте
модель через `compileSpec` и прочитайте `rules[].id`, `kind`, `owner` и `source`.
Сохраните пример в корне инструментария в файл `find-rule.mts` и запустите
`node find-rule.mts`. В `entries` передаются конкретные файлы от корня проекта.

```ts
import { compileSpec } from "@spec-validation/contracts";

const ir = await compileSpec({ root: "tools/contracts/examples/dispatch", entries: ["main.tsp"] });
if (ir.diagnostics.some(item => item.severity === "error")) {
  throw new Error(JSON.stringify(ir.diagnostics));
}
const operation = ir.operations.find(item => item.id === "Parcel.prepare");
console.log(operation?.returns);
for (const rule of ir.rules.filter(item => item.owner === operation?.id)) {
  console.log(rule.id, rule.kind, rule.source);
}
```

Повторяйте выбор точек входа и обновляйте идентификатор после изменений
объявлений. Для запуска `--rule` заключайте скопированное значение в кавычки.
Для повторной проверки отдельного правила можно загрузить подготовленную
модель через `--prepared`. [Пример большого условия](../conditions/large.md#пример-проверки)

## Как читать область результата

`focus.selectedRules` перечисляет выбранные правила, `focus.dependencies`
показывает привлечённые правила, операции и протоколы. Например, проверка
перехода может читать предусловия, постусловия, инварианты параметров,
снимок и определение протокола. Другой переход из того же состояния может
подтвердить применимость операции при проверке исхода без собственной дуги.
`focus.dependencyErrors` перечисляет идентификаторы правил контекста с
ошибками. При этом диагностика сохраняет `rule` и `source`.
Исход без собственной дуги или декларации может получить результат
при пустом `focus.selectedRules` благодаря контексту в `focus.dependencies`.
Чтобы проверить топологию протокола, выберите его правило `@protocol`
через `--rule`. Такой запуск может сообщить о недостижимых состояниях
(`protocol.unreachable`) и тупиках (`protocol.dead-end`). Эти проверки
топологии выполняются также при полном `check`. Селектор `--operation`
ограничивает анализ правилами операции и её контекстом.

В `summary.scope` статус `partial` относится к области запуска. Он может
сочетаться с `summary.verification.checks.check.status: "evaluated"`, когда
статическая проверка в этой области закончена. Статус `partial` у самого
`checks.check` указывает на незавершённость проверки, например при
[достигнутом вычислительном пределе](limits.md). Если ошибка компиляции или
тайм-аут помешали получить область, смотрите `requestedFocus` и
`summary.scope.status: "requested"`.

Точечная проверка компилирует все выбранные точки входа, если модель ещё
не [подготовлена](cache.md). Ошибка компиляции в любом из этих входов может
остановить запуск. Общие метрики графов, сценарии и оценка покрытия остаются
за пределами `check`. `ok: true` подтверждает отсутствие блокирующих ошибок
в выбранной области. Открытые вопросы могут сохраниться. После исправления
выполните `--stage check` без селекторов, затем обычную проверку проекта или
набора. В CI сохраните полный запуск с [режимом проекта](strong.md).

## Совместимые параметры

Можно указать `--stage check`, повторить нужные `--entry`, добавить `--format`,
[`--limit`](limits.md), [`--timeout`](timeouts.md) и `--prepared`. В общем CLI
можно также передать `--suite` и `--check contracts`. Селекторы задаются по
одному разу. Для `--outcome` нужны и `--operation`, и `--state`. С `--rule`
нельзя передавать `--state` или `--outcome`.

Точечная проверка несовместима с другими этапами, `--strong`,
`--require-formalization`, `--graphs`, `--skip`, `--prepare`, `--clear-cache`,
настройками сценариев и следующих за `check` этапов. Общий CLI снимает
неприменимые настройки, унаследованные из набора. Явная настройка CLI
даёт ошибку. Выбранный этап также исключает совместный запуск
`--check typespec` и других проверок.

Обе команды ниже дают код `2`. Первая требует добавить `--operation`,
вторая сообщает, что состояние не найдено. Так же обрабатываются неизвестные
исходы и правила, неприменимые состояния и чужой владелец правила.

```sh
root=tools/contracts/examples/dispatch
exit_code=0
node tools/validators/validate.mjs --root "$root" --state Parcel.Phase.Queued --format json || exit_code=$?
printf 'Код выхода %s, ожидается 2\n' "$exit_code"
exit_code=0
node tools/contracts/src/cli.mjs --root "$root" --operation Parcel.prepare \
  --state Phase.Queued --format json || exit_code=$?
printf 'Код выхода %s, ожидается 2\n' "$exit_code"
```

[Заключение об исходе](focus-outcomes.md) · [Лимиты вычислений](limits.md) · [TypeScript API](api.md)
