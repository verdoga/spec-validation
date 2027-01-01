import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { analyzeCompleteness, analyzeFeasibility, analyzeImpact, analyzeSpec, compileSpec, exploreBehavior,
  parseFeature, runValidation, simulate, type Spec } from '../src/index.mjs';
import { planPartialValidation } from '../src/partial-validation.mjs';

async function project(t: TestContext, body: string) {
  const root = await mkdtemp(join(tmpdir(), 'spec-entry-state-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entries = ['main.tsp'];
  await writeFile(join(root, entries[0]), 'import "@spec-validation/contracts";\nusing Spec;\n' + body);
  return { root, entries };
}

function replay(ir: Spec, steps: string, status = 'passed', code?: string) {
  const parsed = parseFeature('Feature: Проверка состояния\n  Scenario: Чтение\n    ' + steps);
  assert.deepEqual(parsed.diagnostics, []);
  const result = simulate(ir, parsed.scenarios[0]);
  assert.deepEqual(result.diagnostics.map(d => d.code), code ? [code] : []);
  assert.equal(result.scenario.status, status);
  return result;
}

const shared = `
namespace Gate {
  @protocol(Door.Open, string, {terminal: [Door.Closed]})
  enum Door { Open, Closed }
  @protocol(Channel.Up, string, {terminal: [Channel.Down]})
  enum Channel { Up, Down }
  @transition(Door.Open, Door.Closed, void)
  @ensures(#{inStateAtEntry: "Gate.Door.Open"})
  op close(): void;
  @transition(Channel.Up, Channel.Down, void)
  op disconnect(): void;
}

namespace Reader {
  @protocol(Phase.Waiting, string, {terminal: [Phase.Done]})
  enum Phase { Waiting, Done }

  const available = #{and: #[
    #{inStateAtEntry: "Gate.Door.Open"},
    #{inStateAtEntry: "Gate.Channel.Up"}
  ]};
  @requires(available)
  op observe(): void;

  @requires(available)
  @transition(Phase.Waiting, Phase.Done, void)
  op finish(): void;

  @requires(#{inState: "Gate.Door.Open"})
  op legacy(): void;

  @requires(#{and: #[#{inState: "Reader.Phase.Waiting"}, available]})
  @transition(Phase.Waiting, Phase.Done, true)
  op incomplete(): true | false;
}
`;

test('чтение двух протоколов проверяет вход и сохраняет полноту собственных переходов', async t => {
  const options = await project(t, shared);
  const ir = await compileSpec(options);
  assert.deepEqual(ir.diagnostics, []);
  const analysis = analyzeSpec(ir);
  assert.deepEqual(analysis.diagnostics.filter(d => d.severity === 'error'), []);
  const missing = analysis.diagnostics.filter(d => d.code === 'transition.missing');
  assert.deepEqual(missing.map(d => [d.operation, d.state]).sort(), [
    ['Reader.incomplete', 'Reader.Phase.Waiting'], ['Reader.legacy', 'Gate.Door.Open'],
  ]);
  const report = await runValidation({ ...options, stage: 'check' });
  assert.deepEqual(report.diagnostics.filter(d => d.code === 'transition.missing').map(d => d.operation).sort(),
    ['Reader.incomplete', 'Reader.legacy']);
  const completeness = analyzeCompleteness(ir, { diagnostics: analysis.diagnostics, transitionOutcomes: analysis.transitionOutcomes });
  assert.deepEqual(completeness.gaps.filter(gap => gap.graph === 'behavior' && gap.check === 'outcomes')
    .map(gap => [gap.owner, gap.state, gap.outcome]).sort(), [
    ['Reader.incomplete', 'Reader.Phase.Waiting', 'false'], ['Reader.legacy', 'Gate.Door.Open', 'void'],
  ]);

  const available = ir.rules.find(rule => rule.owner === 'Reader.observe' && rule.kind === 'requires')!;
  for (const protocol of ['Gate.Door', 'Gate.Channel']) {
    const path = 'Reader.observe::old.' + protocol;
    assert.ok(analysis.data.someDirectedEdge(path, available.id, (_, edge) => edge.kind === 'operand'));
  }
  const impact = analyzeImpact(ir, { targets: ['Gate.Door.Open'] });
  assert.ok(impact.results[0].operations.includes('Reader.observe'));
  const focus = analyzeSpec(ir, { rule: available.id });
  assert.deepEqual(focus.focus?.dependencies.protocols.slice().sort(), ['Gate.Channel', 'Gate.Door']);
  assert.ok(!focus.diagnostics.some(d => d.code === 'condition.path' || d.code === 'transition.missing'));
  const outcome = analyzeSpec(ir, { operation: 'Reader.incomplete', state: 'Reader.Phase.Waiting', outcome: 'false' });
  assert.deepEqual(outcome.diagnostics.filter(d => d.code === 'transition.missing').map(d => d.state), ['Reader.Phase.Waiting']);

  replay(ir, `When I call Reader.observe() as read
    Then read is void
    When I call Reader.finish() as finish
    Then state Reader.Phase.Done
    When I call Gate.close() as close
    Then state Gate.Door.Closed`);
  for (const op of ['Gate.close', 'Gate.disconnect']) {
    replay(ir, `When I call ${op}() as change
    Then change is void
    When I call Reader.observe() as read
    Then violation PRECONDITION_FAILED`, 'negative');
  }
});

test('поиск подтверждает переход после изменения чужого протокола', async t => {
  const ir = await compileSpec(await project(t, `
    @protocol(Access.Closed) enum Access { Closed, Open }
    @transition(Access.Closed, Access.Open, void) op open(): void;
    @transition(Access.Open, Access.Closed, void) op close(): void;
    @protocol(Job.Waiting, string, {terminal: [Job.Done]}) enum Job { Waiting, Done }
    @requires(#{inStateAtEntry: "Access.Open"})
    @transition(Job.Waiting, Job.Done, void) op complete(): void;
    @requires(#{inStateAtEntry: "Access.Open"}) op observe(): void;
  `));
  assert.deepEqual(ir.diagnostics, []);
  const path = exploreBehavior(ir).reachability.protocols.Job.paths['Job.Done'];
  assert.deepEqual(path.steps.map(step => step.operation), ['open', 'complete']);
  const feasible = analyzeFeasibility(ir).results.find(item => item.operation === 'observe');
  assert.equal(feasible?.status, 'possible');
  assert.equal(feasible.witness?.states?.Access, 'Access.Open');
});

test('чтение экземпляра использует типизированный ключ и сохраняет зависимость при частичной проверке', async t => {
  const ir = await compileSpec(await project(t, `
    namespace Store {
      scalar Id extends string;
      @protocol(Phase.Open, Id, {instances: true, terminal: [Phase.Closed]})
      enum Phase { Open, Closed }
      @transition(Phase.Open, Phase.Closed, void) op close(key: Id): void;
      op token(): Id;
    }
    namespace Audit {
      @requires(#{inStateAtEntry: "Store.Phase.Open"}) op read(entry: Store.Id): void;
      @requires(#{inStateAtEntry: "Store.Phase.Open"}) op ambiguous(a: Store.Id, b: Store.Id): void;
      @requires(#{inStateAtEntry: "Store.Phase.Open"}) op optional(key?: Store.Id): void;
      @requires(#{inStateAtEntry: "Store.Phase.Unknown"}) op misspelled(key: Store.Id): void;
    }
  `));
  assert.deepEqual(ir.diagnostics, []);
  const check = analyzeSpec(ir);
  const errors = check.diagnostics.filter(d => d.severity === 'error');
  assert.deepEqual(errors.map(d => [d.owner, d.code, d.conditionOrigin?.expressionPath]).sort(), [
    ['Audit.ambiguous', 'condition.path', '$'],
    ['Audit.misspelled', 'condition.path', '$'],
    ['Audit.optional', 'condition.path', '$'],
  ]);
  const partial = planPartialValidation(ir, check, errors, check.diagnostics);
  assert.ok(partial.report.operations.includes('Audit.read'));
  assert.ok(partial.report.protocols.includes('Store.Phase'));
  const brokenProtocol = { ...ir, rules: ir.rules.map(rule => rule.kind === 'protocol' && rule.owner === 'Store.Phase'
    ? { ...rule, args: ['Store.Phase.Missing', ...rule.args.slice(1)] } : rule) };
  const broken = analyzeSpec(brokenProtocol);
  const blocked = planPartialValidation(brokenProtocol, broken, broken.diagnostics.filter(d => d.severity === 'error'),
    broken.diagnostics);
  assert.ok(blocked.blockedOperations.has('Audit.read'));
  const prefix = `When I call Store.close(key="a") as close
    Then state Store.Phase.Closed for "a"
    When I call Audit.read(entry="b") as read
    Then read is void`;
  replay(partial.spec, prefix);
  replay(ir, prefix + `
    When I call Audit.read(entry="a") as rejected
    Then violation PRECONDITION_FAILED`, 'negative');
  replay(ir, `When I call Store.token() as token
    Then token is Store.Id
    When I call Audit.read(entry=$token) as read
    Then read is void`, 'unknown', 'CONDITION_UNKNOWN');
});

test('чтение при входе выбирает экземпляр по получателю перед однотипными параметрами', async t => {
  const ir = await compileSpec(await project(t, `
    namespace Store {
      scalar Id extends string;
      @protocol(Phase.Open, Id, {instances: true, terminal: [Phase.Closed]})
      enum Phase { Open, Closed }

      @receiver(Id)
      @requires(#{inStateAtEntry: "Store.Phase.Open"})
      @ensures(#{and: #[
        #{inStateAtEntry: "Store.Phase.Open"},
        #{inState: "Store.Phase.Closed"}
      ]})
      @transition(Phase.Open, Phase.Closed, void)
      op close(): void;
    }
    namespace Audit {
      @receiver(Store.Id)
      @requires(#{inStateAtEntry: "Store.Phase.Open"})
      op read(first: Store.Id, second: Store.Id): void;
    }
  `));
  assert.deepEqual(ir.diagnostics, []);
  const analysis = analyzeSpec(ir);
  assert.deepEqual(analysis.diagnostics, []);
  const focused = analyzeSpec(ir, { operation: 'Audit.read' });
  assert.deepEqual(focused.diagnostics, []);
  assert.deepEqual(focused.focus?.dependencies.protocols, ['Store.Phase']);

  const prefix = `When I call Store.close() on "a" as change
    Then state Store.Phase.Closed for "a"
    When I call Audit.read(first="a",second="a") on "b" as read
    Then read is void`;
  replay(ir, prefix);
  replay(ir, prefix + `
    When I call Audit.read(first="b",second="b") on "a" as rejected
    Then violation PRECONDITION_FAILED`, 'negative');

  const feasible = analyzeFeasibility(ir).results.find(item => item.operation === 'Audit.read');
  assert.equal(feasible?.status, 'possible');
  assert.equal(feasible.witness?.states?.['Store.Phase'], 'Store.Phase.Open');
  assert.ok(feasible.witness?.receiver);
});
