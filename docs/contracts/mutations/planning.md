# Два дополнительных запроса к графам

Запросы выполняются из корня проекта. В итоговые метрики CLI они не входят.

## Кого затронет изменение наклейки

Найдём операции [Parcel](../../../tools/contracts/examples/dispatch/main.tsp),
возвращающие или принимающие `Parcel.Label`, и сценарии получения наклейки.

```sh
node --input-type=module <<'JS'
import {runValidation} from '@spec-validation/contracts'
const r = await runValidation({root:'tools/contracts/examples/dispatch', graphs:true})
if (!r.ok) throw Error(JSON.stringify(r.diagnostics))
const {structural, behavior, scenarios} = r.graphs
const from = (kind, target) => structural.edges
  .filter(e => e.target === target && e.attributes.kind === kind).map(e => e.source)
const type = 'Parcel.Label'
const ops = new Set([...from('returns', type),
  ...from('hasType', type).flatMap(p => from('hasParameter', p))])
const owners = behavior.edges.filter(e => e.attributes.kind === 'invokes' && ops.has(e.target))
console.log([...ops], [...new Set(owners.map(e => e.attributes.owner))])
const cases = test => new Set(scenarios.nodes.filter(n => n.attributes.kind === 'invocation'
  && test(n.attributes)).map(n => n.key.slice(0, n.key.lastIndexOf('/'))))
console.log(cases(a => ops.has(a.operation)), cases(a => a.outcome === type))
console.log(r.coverage.flows.evidence)
JS
```

Операции `prepare` и `send` вызываются из `dispatch`. Их затрагивают четыре из пяти
трасс. Три получают наклейку, включая отрицательный пример `rejection.feature:10`.
Две подтверждают `@flow`. При изменении типа просмотрите все четыре трассы.

## Есть ли выход из цикла

Пусть разрешены переходы New → Done, New → Waiting, Waiting → Retry и Retry → Waiting.
Единственная конечная вершина — Done. В обоих вариантах ниже одна циклическая
компонента, нет тупиков и недостижимых состояний. Проверим достижимость окончания.

```sh
node --input-type=module <<'JS'
const edges = [['New','Done'], ['New','Waiting'], ['Waiting','Retry'], ['Retry','Waiting']]
function reach(start, paths) {
  const seen = new Set(start)
  for (const x of seen) for (const [a,b] of paths) if (a === x) seen.add(b)
  return seen
}
for (const paths of [edges, [...edges, ['Retry','Done']]]) {
  const finish = reach(['Done'], paths.map(([a,b]) => [b,a]))
  console.log([...reach(['New'], paths)].filter(x => !finish.has(x)))
}
JS
```

Сначала из Waiting и Retry нельзя достичь Done. Добавление выхода убирает обе
ловушки. Для своего протокола возьмите пары `source`, `target` из `graphs.behavior`
только у рёбер `transition`, состояния с `initial` и `terminal` — из его узлов.
Путь по рёбрам ещё не гарантирует выполнимость условий или завершение всех трасс.

[К проектным решениям](design.md)
