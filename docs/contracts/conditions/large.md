# Большие условия с повторяющимися частями

Вынесите повторяющуюся часть условия в `const` и ссылайтесь на неё в
нужных операндах. Валидатор может хранить одинаковые части большого
условия совместно. У каждой ссылки сохраняются её позиция и порядок
вычисления. Диагностика указывает на соответствующее вхождение.

## Пример проверки

Временная операция `ping` имеет простое постусловие. На каждом из 16
уровней `or` дважды использует предыдущее условие. Выполните блок из
корня инструментария после [установки](../../install.md).

```sh
(
set -eu
cli=tools/contracts/src/cli.mjs
work=$(mktemp -d)
root="$work/project"
file="$work/model.cache"
mkdir "$root"
{
  printf '%s\n' 'import "@spec-validation/contracts";' 'const P0 = true;'
  i=1
  while [ "$i" -le 16 ]; do
    prev=$((i - 1))
    printf 'const P%s = #{or: #[P%s, P%s]};\n' "$i" "$prev" "$prev"
    i=$((i + 1))
  done
  printf '%s\n' '@Spec.ensures(P16) op ping(): void;'
} > "$root/main.tsp"

node "$cli" --root "$root" --entry main.tsp --stage check --format json
node "$cli" --root "$root" --entry main.tsp --stage check --prepare "$file" --format json
node "$cli" --root "$root" --entry main.tsp --stage check --prepared "$file" --format json

rule=$(node "$cli" --root "$root" --entry main.tsp --prepared "$file" \
  --operation ping --format json | node -e '
  const report = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  if (!report.ok || report.focus?.selectedRules.length !== 1) process.exit(1);
  console.log(report.focus.selectedRules[0]);
')
node "$cli" --root "$root" --entry main.tsp --stage check --prepared "$file" \
  --rule "$rule" --format json

node "$cli" --root "$root" --entry main.tsp --stage check --prepared "$file" \
  --graphs --format json > "$work/graphs.json"
node -e '
  const report = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
  const node = report.graphs?.behavior?.nodes.find(node => node.key === process.argv[2]);
  const or = node?.attributes.expr?.or;
  if (node?.attributes.kind !== "Condition" || or?.length !== 2 ||
      or.some(operand => operand.or?.length !== 2)) process.exit(1);
' "$work/graphs.json" "$rule"
node "$cli" --root "$root" --clear-cache "$file" --format json
rm "$root/main.tsp" "$work/graphs.json"
rmdir "$root" "$work"
)
```

Ожидаются код `0` и `ok: true` во всех проверках. Подготовка возвращает
`cache.status: "created"`, чтение модели — `"reused"`, очистка — `"cleared"`.
Запуск с `--rule` показывает `focus.scope.kind: "rule"` и один выбранный
идентификатор в `focus.selectedRules`. В полном экспорте `--graphs` узел
`Condition` в `graphs.behavior.nodes` содержит развёрнутое `attributes.expr`.
Массив `or` содержит по две позиции на каждом из 16 уровней. Команда после
экспорта проверяет первые два уровня.
[Точечная проверка](../cli/focus.md) · [Подготовка модели](../cli/cache.md)

Если `--prepared` сообщает об устаревшем файле, удалите его командой
`--root DIR --clear-cache FILE` и повторите `--prepare FILE` с нужными
точками входа. [Актуальность и очистка кеша](../cli/cache-validity.md)

## Пределы

При извлечении аргументов одного правила учитывается до 100 000 позиций
хранения. У совместно хранимого аргумента учитываются рёбра и один корень.
В развёрнутом виде допустимо до 1 000 000 вхождений и до 16 777 216 единиц
UTF-16 в именах полей и строковых значениях. Глубина вложенности аргумента
ограничена 256 уровнями. Если извлечение остановилось с `contract-argument`,
сократите размер или вложенность указанного аргумента.
[Ограничения извлечения](../decorators/structure.md#ограничения-объявлений)

`condition-nodes`, `condition-work` и `condition-depth` управляют последующей
проверкой выражений. Повторные посещения расходуют рабочий бюджет.
При `condition.limit` смотрите `conditionLimit.kind` и `conditionLimit.path`.
Экспорт графов может занимать значительно больше места, чем подготовленная
модель. Для обычной проверки достаточно `--stage check`.
[Лимиты вычислений](../cli/limits.md) · [Экспорт графов](../graphs/README.md)
