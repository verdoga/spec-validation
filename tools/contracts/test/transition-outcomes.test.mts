import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { analyzeSpec } from '../src/analysis.mjs';
import { compileSpec } from '../src/compiler.mjs';
import { analyzeCompleteness } from '../src/completeness.mjs';
import { parseFeature } from '../src/gherkin.mjs';
import { topology } from '../src/termination.mjs';
import { simulate } from '../src/trace.mjs';

const base = `import "@spec-validation/contracts";
using Spec;
namespace Service;
@protocol(Phase.Pending) enum Phase { Pending, Ready }
model State { ready: boolean; changed: string[]; }
model Item { id: string; }
@error model Blocked { reason: string; }
@error model Failure { reason: string; }
const current = #{path: "old.data.ready"};
const pending = #{eq: #[#{path: "old.Service.Phase"}, "Pending"]};
const blocked = #{\`is\`: #[#{path: "result"}, "Service.Blocked"]};
const requiredState = #{eq: #[current, #{not: pending}]};
const pendingAccess = #{and: #[blocked, #{eq: #[#{path: "new.data.changed"}, #[]]}]};
const gate = #{and: #[
  #{implies: #[#{not: current}, pendingAccess]},
  #{eq: #[#{path: "new.data.ready"}, #{not: blocked}]},
  #{eq: #[#{inState: "Service.Phase.Ready"}, #{path: "new.data.ready"}]}
]};`;

async function check(t: TestContext, text: string) {
  const root = await mkdtemp(join(tmpdir(), 'spec-outcomes-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.tsp'), base + '\n' + text);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  return { ir, analysis: analyzeSpec(ir) };
}

test('Снимок связывает исход с прежним состоянием, а переход из другого состояния остаётся обязательным', async t => {
  const contract = `@snapshot(State)
    @ensures(requiredState)
    @ensures(gate)
    @transition(Phase.Pending, Phase.Pending, Blocked)
    @transition(Phase.Ready, Phase.Pending, Blocked)
    @transition(Phase.Ready, Phase.Ready, Failure)
    op read(): Item[] | Blocked | Failure;`;
  const { ir, analysis } = await check(t, contract);
  const conclusions = analysis.transitionOutcomes ?? [];
  const exclusions = conclusions.filter(row => row.status === 'forbidden');
  assert.equal(exclusions.length, 2);
  assert.ok(exclusions.every(row => row.state === 'Service.Phase.Pending' && row.reason === 'contract-excludes-outcome'));
  assert.ok(exclusions.every(row => row.rules.some(rule => rule.includes('@ensures:'))));
  assert.deepEqual(analysis.diagnostics.filter(d => d.code === 'transition.missing').map(d => d.state), ['Service.Phase.Ready']);
  assert.equal(conclusions.find(row => row.state === 'Service.Phase.Ready' && !row.transition)?.status, 'unknown');
  const complete = analyzeCompleteness(ir, { transitionOutcomes: conclusions });
  assert.deepEqual(complete.gaps.filter(row => row.check === 'outcomes').map(row => row.state), ['Service.Phase.Ready']);

  const { analysis: withoutState } = await check(t, contract.replace('@ensures(requiredState)', ''));
  assert.equal(withoutState.transitionOutcomes?.filter(row => row.status === 'forbidden').length, 0);
  assert.ok(withoutState.diagnostics.some(d => d.code === 'transition.missing' && d.state === 'Service.Phase.Pending'));

  const { analysis: illegalEdge } = await check(t, contract.replace('@ensures(gate)',
    '@ensures(gate) @transition(Phase.Pending, Phase.Ready, Item[])'));
  assert.ok(illegalEdge.diagnostics.some(d => d.code === 'transition.outcome-conflict' &&
    typeof d.value === 'string' && d.value.endsWith('Item[]')));
  assert.ok(illegalEdge.diagnostics.some(d => d.code === 'transition.missing' && d.state === 'Service.Phase.Pending'));
});

test('Явное разрешение и прямое предусловие обнаруживают потерю всех переходов', async t => {
  const { analysis } = await check(t, `
    @outcome(Phase.Ready, Item, "allowed")
    op declared(): Item;
    @requires(#{inState: "Service.Phase.Ready"})
    op required(): Item;
    @requires(#{inState: "Service.Phase.Ready"})
    @ensures(blocked)
    @ensures(#{not: blocked})
    op inconsistent(): Item | Blocked;
  `);
  const missing = analysis.diagnostics.filter(d => d.code === 'transition.missing');
  assert.deepEqual(missing.map(d => d.operation), ['Service.declared', 'Service.required', 'Service.inconsistent']);
  assert.equal(analysis.transitionOutcomes?.find(row => row.operation === 'Service.declared')?.status, 'allowed');
  const inconsistent = analysis.transitionOutcomes?.filter(row => row.operation === 'Service.inconsistent') ?? [];
  assert.deepEqual(inconsistent.map(row => row.status), ['contradiction', 'contradiction']);
});

test('Явный запрет сверяется с переходом, трассой и остальными исходами', async t => {
  const { ir, analysis } = await check(t, `
    @outcome(Phase.Pending, Blocked, "forbidden")
    @transition(Phase.Pending, Phase.Pending, void)
    op safe(): void | Blocked;
    @outcome(Phase.Pending, Blocked, "forbidden")
    @transition(Phase.Pending, Phase.Pending, Blocked)
    @transition(Phase.Pending, Phase.Pending, void)
    op clash(): void | Blocked;
    @outcome(Phase.Pending, void, "forbidden")
    op impossible(): void;
    @outcome(Phase.Pending, Item, "allowed")
    @outcome(Phase.Pending, Item, "forbidden")
    op disputed(): Item | Blocked;
  `);
  const issues = analysis.diagnostics.filter(d => d.code === 'transition.outcome-conflict');
  assert.deepEqual(issues.map(d => d.operation), ['Service.clash', 'Service.impossible', 'Service.disputed']);
  assert.equal(analysis.transitionOutcomes?.find(row => row.operation === 'Service.safe')?.status, 'forbidden');
  const { scenarios } = parseFeature(`Feature: Declared outcomes
    Scenario: Returned a forbidden value
      When I call Service.safe() as response
      Then response is Service.Blocked
    Scenario: Returned an allowed value
      When I call Service.safe() as response
      Then response is void`);
  const forbidden = simulate(ir, scenarios[0]).diagnostics[0];
  assert.equal(forbidden.code, 'OUTCOME_FORBIDDEN');
  assert.ok(forbidden.rule?.includes('@outcome:'));
  assert.equal(forbidden.state, 'Service.Phase.Pending');
  assert.equal(simulate(ir, scenarios[1]).scenario.status, 'passed');
});

test('Конфликтующий исход сохраняет дугу в топологии и отклоняется при исполнении', async t => {
  const { ir, analysis } = await check(t, `
    @protocol(Route.Start, string, {terminal: [Route.Done]}) enum Route { Start, Done }
    @outcome(Route.Start, Blocked, "forbidden")
    @transition(Route.Start, Route.Done, Blocked)
    @transition(Route.Start, Route.Start, void)
    op finish(): void | Blocked;
  `);
  const protocol = 'Service.Route', from = protocol + '.Start', to = protocol + '.Done';
  const graph = topology(ir).get(protocol)!;
  assert.equal(analysis.metrics.protocols[protocol].edges, graph.graph.size);
  assert.deepEqual(analysis.metrics.protocols[protocol].unreachable, graph.report.unreachable);
  assert.deepEqual(graph.report.canFinish, [from, to]);
  assert.ok(analysis.behavior.hasDirectedEdge(from, to));
  const conflict = analysis.diagnostics.find(d => d.code === 'transition.outcome-conflict');
  assert.equal(conflict?.state, from);
  assert.equal(conflict?.value, 'Service.Blocked');
  assert.ok(analysis.diagnostics.some(d => d.code === 'transition.missing' && d.state === from));
  assert.ok(analyzeCompleteness(ir, { transitionOutcomes: analysis.transitionOutcomes }).gaps.some(row =>
    row.check === 'outcomes' && row.state === from && row.outcome === 'Service.Blocked'));
  const { scenarios, diagnostics } = parseFeature(`Feature: Conflicting terminal edge
    Scenario: The forbidden result cannot enter the terminal
      When I call Service.finish() as step
      Then step is Service.Blocked`);
  assert.deepEqual(diagnostics, []);
  assert.equal(simulate(ir, scenarios[0]).diagnostics[0]?.code, 'OUTCOME_FORBIDDEN');
});

test('Противоречие аргумента и неизвестная специализация не скрывают пропуск', async t => {
  const { analysis } = await check(t, `
    @requires(#{ge: #[#{path: "arg.n"}, 2]})
    @ensures(#{lt: #[#{path: "arg.n"}, 2]})
    @ensures(blocked)
    @transition(Phase.Pending, Phase.Pending, Blocked)
    op contradiction(n: int32): Item | Blocked;
    @ensures(#{gt: #[#{path: "result"}, 0]})
    @transition(Phase.Pending, Phase.Pending, 1)
    op dynamic(): 1 | false;
    @ensures(#{let: #["required", #{eq: #[#{add: #[1, 1]}, 2]}, #{implies: #[#{path: "required"}, blocked]}]})
    @transition(Phase.Pending, Phase.Pending, Blocked)
    op constant(): Item | Blocked;
  `);
  const missing = analysis.diagnostics.filter(d => d.code === 'transition.missing');
  assert.deepEqual(missing.map(d => d.operation), ['Service.contradiction', 'Service.dynamic']);
  assert.ok(analysis.diagnostics.some(d => d.code === 'transition.outcome-conflict' && d.operation === 'Service.contradiction'));
  assert.equal(analysis.transitionOutcomes?.find(row => row.operation === 'Service.dynamic')?.status, 'unknown');
  assert.equal(analysis.transitionOutcomes?.find(row => row.operation === 'Service.constant')?.status, 'forbidden');
});

test('Общие формулы длинной цепочки let сохраняют пропуск и конфликт', async t => {
  const read = (index: number) => `#{path: "level${index}"}`;
  let condition = read(18);
  for (let level = 18; level > 0; level--) {
    const branch = `#{and: #[${read(level - 1)}, #{path: "arg.flag"}]}`;
    condition = `#{let: #["level${level}", #{and: #[${branch}, ${branch}]}, ${condition}]}`;
  }
  condition = `#{let: #["level0", #{path: "arg.flag"}, ${condition}]}`;
  const { analysis } = await check(t, `
    const repeated = ${condition};
    @ensures(repeated)
    @transition(Phase.Pending, Phase.Pending, Blocked)
    op possible(flag: boolean): Item | Blocked;
    @requires(#{path: "arg.flag"})
    @ensures(#{not: repeated})
    @transition(Phase.Pending, Phase.Pending, Blocked)
    op impossible(flag: boolean): Item | Blocked;
  `);
  const missing = analysis.diagnostics.filter(d => d.code === 'transition.missing');
  assert.deepEqual(missing.map(d => [d.operation, d.reason]), [
    ['Service.possible', undefined], ['Service.impossible', undefined],
  ]);
  const outcomes = analysis.transitionOutcomes ?? [];
  assert.equal(outcomes.find(row => row.operation === 'Service.possible')?.reason, 'no-proof');
  const conflict = analysis.diagnostics.find(d => d.code === 'transition.outcome-conflict' &&
    d.operation === 'Service.impossible');
  assert.equal(conflict?.reason, 'inconsistent-contract');
  assert.ok(conflict?.rules?.some(rule => rule.includes('@requires:')));
  assert.ok(conflict?.rules?.some(rule => rule.includes('@ensures:')));
});

test('Ссылка сохраняет метку производного непрозрачного скаляра', async t => {
  const { ir, analysis } = await check(t, `
    scalar Token;
    scalar Derived extends Token;
    enum Site { make }
    op make(): Derived;
    const answer = #{path: "result"};
    const derived = #{and: #[
      #{\`is\`: #[answer, "Service.Derived"]},
      #{isAssignable: #[answer, "Service.Derived"]},
      #{isAssignable: #[answer, "Service.Token"]},
      #{not: #{\`is\`: #[answer, "Service.Token"]}},
      #{not: #{\`is\`: #[answer, "object"]}}
    ]};
    @call(Site.make, make)
    @ensures(#{or: #[blocked, derived]})
    @transition(Phase.Pending, Phase.Pending, Blocked)
    @transition(Phase.Pending, Phase.Pending, Token)
    op issue(): Token | Blocked;
    @ensures(#{isAssignable: #[answer, "Service.Token"]})
    @transition(Phase.Pending, Phase.Pending, Token)
    op tokenOnly(): Token | Blocked;
    @ensures(#{\`is\`: #[answer, "object"]})
    @transition(Phase.Pending, Phase.Pending, Blocked)
    op objectOnly(): Token | Blocked;
  `);
  assert.deepEqual(analysis.diagnostics.filter(d => d.operation === 'Service.issue'), []);
  const outcomes = analysis.transitionOutcomes ?? [];
  assert.equal(outcomes.find(row => row.operation === 'Service.tokenOnly' && row.outcome === 'Service.Blocked')?.status, 'forbidden');
  assert.equal(outcomes.find(row => row.operation === 'Service.objectOnly' && row.outcome === 'Service.Token')?.status, 'forbidden');
  const { scenarios, diagnostics } = parseFeature(`Feature: Derived opaque result
    Scenario: Parent preserves the child result
      When I call Service.issue() as parent
      And I call Service.make() as child at parent.Service.Site.make
      Then child is Service.Derived = {"$opaque":"token"}
      And parent is Service.Token = $child`);
  assert.deepEqual(diagnostics, []);
  assert.equal(simulate(ir, scenarios[0]).scenario.status, 'passed');
});

test('Ссылка на поле результата может сохранить метку вложенного объединения', async t => {
  const { ir, analysis } = await check(t, `
    model Entry { id: string; }
    model Named extends Entry {}
    model Numbered extends Entry {}
    union Entries { named: Named, numbered: Numbered }
    model Envelope { data: Entries; }
    enum Site { make }
    op make(): Envelope;
    const answer = #{path: "result"};
    @call(Site.make, make)
    @ensures(#{or: #[blocked, #{and: #[
      #{\`is\`: #[answer, "Service.Entries"]},
      #{not: #{isAssignable: #[answer, "Service.Entry"]}}
    ]}]})
    @transition(Phase.Pending, Phase.Pending, Blocked)
    @transition(Phase.Pending, Phase.Pending, Entry)
    op issue(): Entry | Blocked;
  `);
  assert.deepEqual(analysis.diagnostics.filter(d => d.operation === 'Service.issue'), []);
  const { scenarios, diagnostics } = parseFeature(`Feature: Union field result
    Scenario: Parent returns the field of a child result
      When I call Service.issue() as parent
      And I call Service.make() as child at parent.Service.Site.make
      Then child is Service.Envelope = {"data":{"id":"entry"}}
      And parent is Service.Entry = $child.data`);
  assert.deepEqual(diagnostics, []);
  assert.equal(simulate(ir, scenarios[0]).scenario.status, 'passed');
});
