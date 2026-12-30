import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { compileSpec } from '../src/compiler.mjs';
import { analyzeFeasibility } from '../src/feasibility.mjs';
import type { Operation, Rule, Spec } from '../src/model.mjs';

async function check(t: TestContext, body: string) {
  const root = await mkdtemp(join(tmpdir(), 'spec-feasibility-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.tsp'), 'import "@spec-validation/contracts";\nusing Spec;\nnamespace Review;\n' + body);
  const { structural: _structural, ...ir } = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  return analyzeFeasibility(ir);
}

test('Типизированный отказ в открытом состоянии имеет даты, состояние, охрану и снимки', async t => {
  const report = await check(t, `
    @protocol(Phase.Open) enum Phase { Open, Closed }
    model Revision { createdAt: plainDate; finalized: boolean; }
    model Accepted {}
    @error model TooEarly { reason: "before creation"; }
    const early = #{lt: #[#{path: "arg.finalizedAt"}, #{path: "old.data.createdAt"}]};
    @snapshot(Revision)
    @requires(#{inState: "Review.Phase.Open"})
    @requires(#{not: #{path: "old.data.finalized"}})
    @ensures(#{implies: #[#{\`is\`: #[#{path: "result"}, "Review.TooEarly"]}, early]})
    @ensures(#{implies: #[#{\`is\`: #[#{path: "result"}, "Review.TooEarly"]}, #{unchanged: "data"}]})
    @transition(Phase.Open, Phase.Open, TooEarly, {}, early)
    @transition(Phase.Open, Phase.Closed, Accepted, {}, #{not: early})
    op finalize(finalizedAt: plainDate): Accepted | TooEarly;
  `);
  const row = report.results.find(row => row.outcome === 'Review.TooEarly');
  assert.equal(row?.status, 'possible');
  assert.equal(row.error, true);
  const witness = row.witness!;
  assert.equal(witness.states?.['Review.Phase'], 'Review.Phase.Open');
  assert.equal(witness.afterStates?.['Review.Phase'], 'Review.Phase.Open');
  assert.equal(witness.guards?.length, 1);
  assert.ok(witness.guards?.[0].id.includes('@transition:'));
  assert.equal(witness.snapshot?.type, 'Review.Revision');
  const before = witness.snapshot?.old as { createdAt: string; finalized: boolean };
  assert.equal(before.finalized, false);
  assert.ok((witness.arg.finalizedAt as string) < before.createdAt);
  assert.deepEqual(witness.snapshot?.new, witness.snapshot?.old);
  assert.deepEqual(witness.result, { type: 'Review.TooEarly', value: { reason: 'before creation' } });
});

test('Безусловный успех исключает производный тип ошибки и конфликтует с переходом', async t => {
  const report = await check(t, `
    @protocol(Phase.Open) enum Phase { Open, Closed }
    @error model ErrorBase {}
    @error model TooEarly extends ErrorBase {}
    model Accepted {}
    const error = #{and: #[
      #{\`is\`: #[#{path: "result"}, "object"]},
      #{isAssignable: #[#{path: "result"}, "Review.ErrorBase"]}
    ]};
    @ensures(#{and: #[#{not: error}, #{eq: #[#{path: "arg.accepted"}, true]}]})
    @transition(Phase.Open, Phase.Open, TooEarly)
    @transition(Phase.Open, Phase.Closed, Accepted)
    op finalize(accepted: boolean): Accepted | TooEarly;

    @ensures(#{not: error})
    op preview(): Accepted | TooEarly;
  `);
  const failures = report.results.filter(row => row.error);
  assert.equal(failures.length, 2);
  assert.ok(failures.every(row => row.status === 'impossible' && row.reason === 'postcondition-excludes-outcome'));
  assert.ok(failures.every(row => row.rules?.some(rule => rule.id.includes('@ensures:') && rule.source.line > 0)));
  assert.ok(report.diagnostics[0].otherRule?.includes('@transition:'));
  assert.deepEqual(report.diagnostics.map(({ code, severity, operation }) => [code, severity, operation]), [
    ['feasibility.impossible', 'error', 'Review.finalize'],
    ['feasibility.impossible', 'warning', 'Review.preview'],
  ]);
});

const source = { file: 'app.tsp', line: 1, column: 1 };
const rule = (owner: string, kind: string, args: unknown[], n = 0): Rule =>
  ({ owner, kind, args, id: owner + '@' + kind + ':' + n, source });
const spec = (operations: Operation[], rules: Rule[], types: Spec['types'] = []): Spec =>
  ({ operations, rules, types, operationAliases: {}, formalizationExceptions: [], diagnostics: [] });

test('Запрет из одного состояния не доказывает запрет по всей операции', () => {
  const operation: Operation = { id: 'check', parameters: [], returns: ['false'] };
  const phase = { id: 'Phase', kind: 'Enum' as const, members: ['Phase.Locked', 'Phase.Open'], values: ['Locked', 'Open'] };
  const policy = rule('check', 'outcome', ['Phase.Locked', 'false', 'forbidden']);
  const protocol = rule('Phase', 'protocol', ['Phase.Locked']);
  const transition = rule('check', 'transition', ['Phase.Open', 'Phase.Open', 'false']);
  const open = analyzeFeasibility(spec([operation], [protocol, policy, transition], [phase])).results[0];
  assert.equal(open.status, 'possible');
  assert.equal(open.states?.[0].state, 'Phase.Locked');
  assert.equal(open.witness?.states?.Phase, 'Phase.Open');

  const missing = rule('check', 'outcome', ['Phase.Open', 'false', 'allowed'], 1);
  const unchecked = analyzeFeasibility(spec([operation], [protocol, policy, missing], [phase])).results[0];
  assert.equal(unchecked.status, 'unknown');
  assert.equal(unchecked.reason, 'missing-transition');
  const forbidden = rule('check', 'outcome', ['Phase.Open', 'false', 'forbidden'], 1);
  const impossible = analyzeFeasibility(spec([operation], [protocol, policy, forbidden], [phase])).results[0];
  assert.equal(impossible.status, 'impossible');
  assert.equal(impossible.reason, 'all-states-exclude-outcome');
  assert.deepEqual(impossible.rules?.map(item => item.id), [policy.id, forbidden.id]);
});

test('Пересекающиеся и неизвестные охраны не образуют свидетельства', () => {
  const operation: Operation = { id: 'check', parameters: [], returns: ['true'] };
  const phase = { id: 'Phase', kind: 'Enum' as const, members: ['Phase.Open', 'Phase.Done'], values: ['Open', 'Done'] };
  const base = [rule('Phase', 'protocol', ['Phase.Open']), rule('check', 'transition', ['Phase.Open', 'Phase.Open', 'true'])];
  for (const guard of [true, { before: ['other', 'check'] }]) {
    const edge = rule('check', 'transition', ['Phase.Open', 'Phase.Done', 'true', { when: guard }], 1);
    const report = analyzeFeasibility(spec([operation], [...base, edge], [phase]));
    assert.equal(report.results[0].status, 'unknown');
    assert.equal(report.results[0].witness, undefined);
  }
});

test('Случай без протокола учитывает предпосылки, результат и инвариант входного значения', async t => {
  const report = await check(t, `
    @invariant(#{ge: #[#{path: "self.n"}, 2]})
    model Input { n: int32; }
    @error model Rejected {}
    @requires(#{lt: #[#{path: "arg.input.n"}, 4]})
    @ensures(#{eq: #[#{path: "arg.input.n"}, 3]})
    op run(input: Input): void | Rejected;

    @invariant(#{gt: #[#{path: "self.n"}, 100]})
    model OutOfSample { n: uint32; }
    op open(input: OutOfSample): Rejected;
  `);
  const refused = report.results.find(row => row.operation === 'Review.run' && row.error)!;
  assert.equal(refused.status, 'possible');
  assert.deepEqual(refused.witness?.arg, { input: { n: 3 } });
  assert.equal(refused.witness?.states, undefined);
  assert.ok(report.results.find(row => row.operation === 'Review.run' && row.outcome === 'void')?.witness);
  const unresolved = report.results.find(row => row.operation === 'Review.open')!;
  assert.equal(unresolved.status, 'unknown');
  assert.equal(unresolved.reason, 'no-witness');
  assert.equal(report.diagnostics.length, 0);
});

test('Без снимка отсутствие данных не выполняет условие absent', () => {
  const operation: Operation = { id: 'check', parameters: [], returns: ['true'] };
  const absent = rule('check', 'requires', [{ absent: { path: 'old.data' } }]);
  const report = analyzeFeasibility(spec([operation], [absent]));
  assert.equal(report.results[0].status, 'unknown');
  assert.equal(report.results[0].reason, 'condition-unknown');
});

test('Глубокий снимок с общей обязательной структурой и переносом даты в необязательное поле', async t => {
  const report = await check(t, `
    @protocol(Phase.Initial) enum Phase { Initial, Open }
    @minLength(4) @maxLength(4) @pattern("^[A-Z]+$") scalar Identifier extends string;
    @minValue(1) scalar Count extends int32;
    scalar Moment extends offsetDateTime;
    model Leaf {
      key: Identifier;
      count: Count;
      openedAt: Moment;
      closed: boolean;
    }
    model A { leaf: Leaf; }
    model B { a: A; }
    model C { b: B; }
    model D { c: C; }
    model E { d: D; }
    model F { e: E; }
    model G { f: F; }
    @minItems(1) model History is G[];
    @invariant(#{contains: #[#{path: "self.history"}, #{path: "self.current"}]})
    model Document { history: History; current: G; }
    model CalendarDetails { kind: "calendar"; current?: Moment; }
    model CountDetails { kind: "count"; count?: Count; }
    union RefusalDetails { CalendarDetails, CountDetails }
    @error model Early { details: RefusalDetails; }
    model Approved { revision: Count; }
    const openedAt = #{path: "old.data.current.f.e.d.c.b.a.leaf.openedAt"};
    const count = #{path: "old.data.current.f.e.d.c.b.a.leaf.count"};
    const earlier = #{define: #[
      #{name: "strictlyEarlier", params: #["a", "b"], body: #{lt: #[#{path: "a"}, #{path: "b"}]}},
      #{call: #["strictlyEarlier", #{path: "arg.closedAt"}, openedAt]}
    ]};
    @snapshot(Document)
    @atomic(Document)
    @requires(#{inState: "Review.Phase.Open"})
    @transition(Phase.Open, Phase.Open, Early, {}, earlier)
    @transition(Phase.Open, Phase.Initial, Approved, {}, #{not: earlier})
    @ensures(#{\`if\`: #[earlier,
      #{and: #[
        #{eq: #[#{path: "result.details.current"}, #{path: "arg.closedAt"}]},
        #{implies: #[
          #{eq: #[#{path: "result.details.kind"}, "count"]},
          #{eq: #[#{path: "result.details.count"}, count]}
        ]}
      ]},
      #{eq: #[#{path: "result.revision"}, count]}
    ]})
    op close(closedAt: Moment): Approved | Early;
  `);
  const row = report.results.find(row => row.outcome === 'Review.Early')!;
  assert.equal(row.status, 'possible');
  assert.equal(row.witness?.states?.['Review.Phase'], 'Review.Phase.Open');
  const data = row.witness?.snapshot?.old as {
    current: { f: { e: { d: { c: { b: { a: { leaf: { key: string; openedAt: string } } } } } } } };
    history: unknown[];
  };
  const leaf = data.current.f.e.d.c.b.a.leaf;
  assert.equal(leaf.key, 'AAAA');
  assert.ok((row.witness?.arg.closedAt as string) < leaf.openedAt);
  assert.deepEqual(data.history, [data.current]);
  assert.deepEqual(row.witness?.snapshot?.old, row.witness?.snapshot?.new);
  assert.deepEqual(row.witness?.result.value, { details: { kind: 'calendar', current: row.witness?.arg.closedAt } });
});

test('Охрана атомарного отказа читает прежнюю фазу и видит новый снимок', async t => {
  const report = await check(t, `
    @protocol(Phase.Open) enum Phase { Open, Closed }
    @error model Failure {}
    model Document { flag: boolean; }
    const closing = #{and: #[
      #{inState: "Review.Phase.Open"},
      #{eq: #[#{path: "new.Review.Phase"}, "Closed"]}
    ]};
    @snapshot(Document)
    @atomic(Document, closing)
    @transition(Phase.Open, Phase.Closed, Failure)
    @ensures(#{changed: "data"})
    op forbidden(): Failure;

    @snapshot(Document)
    @atomic(Document, #{inState: "Review.Phase.Closed"})
    @transition(Phase.Open, Phase.Closed, Failure)
    @ensures(#{changed: "data"})
    op allowed(): Failure;
  `);
  const forbidden = report.results.find(row => row.operation === 'Review.forbidden')!;
  assert.equal(forbidden.status, 'unknown');
  assert.equal(forbidden.witness, undefined);
  const allowed = report.results.find(row => row.operation === 'Review.allowed')!;
  assert.equal(allowed.status, 'possible');
  assert.notDeepEqual(allowed.witness?.snapshot?.old, allowed.witness?.snapshot?.new);
});

test('Предел обязательного размера массива указывается как лимит поиска', async t => {
  const report = await check(t, `
    @minItems(33) model Items is int32[];
    op run(items: Items): true;
  `);
  assert.equal(report.reason, 'limit');
  assert.equal(report.results[0].status, 'unknown');
  assert.equal(report.results[0].reason, 'limit');
});

test('Пропущенный переход не скрывает предел числа рассмотренных состояний', () => {
  const operation: Operation = { id: 'check', parameters: [], returns: ['true', 'false'] };
  const members = Array.from({ length: 65 }, (_, i) => 'Phase.S' + i);
  const phase = { id: 'Phase', kind: 'Enum' as const, members, values: members.map((_, i) => i) };
  const rules = [rule('Phase', 'protocol', [members[0]]),
    rule('check', 'transition', [members[0], members[0], 'false'])];
  const report = analyzeFeasibility(spec([operation], rules, [phase]));
  assert.equal(report.results.find(row => row.outcome === 'true')?.reason, 'limit');
  assert.equal(report.results.find(row => row.outcome === 'false')?.status, 'possible');
});

test('Поле origin результата не заменяет источник вызова', async t => {
  const report = await check(t, `
    @error model Failure { origin: 1; }
    @ensures(#{sameOrigin: #[#{path: "result"}, #{literal: #{origin: 1}}]})
    op run(): Failure;
  `);
  assert.equal(report.results[0].status, 'unknown');
  assert.equal(report.results[0].reason, 'condition-unknown');
});

test('Прямое предусловие в неконечной фазе требует перехода при поиске исхода', async t => {
  const report = await check(t, `
    @protocol(Phase.Open, string, {terminal: [Phase.Closed]})
    enum Phase { Open, Closed }
    @requires(#{inState: "Review.Phase.Open"})
    @ensures(#{inState: "Review.Phase.Closed"})
    op missing(): true;

    @requires(#{and: #[#{eq: #[#{old: "Review.Phase"}, "Open"]}, true]})
    op alsoMissing(): true;

    @requires(#{inState: "Review.Phase.Open"})
    @ensures(#{inState: "Review.Phase.Closed"})
    @transition(Phase.Open, Phase.Closed, true)
    op complete(): true;

    @requires(#{inState: "Review.Phase.Closed"})
    op atEnd(): true;
  `);
  for (const name of ['Review.missing', 'Review.alsoMissing']) {
    const row = report.results.find(row => row.operation === name)!;
    assert.equal(row.status, 'unknown');
    assert.equal(row.reason, 'missing-transition');
  }
  const complete = report.results.find(row => row.operation === 'Review.complete')!;
  assert.equal(complete.status, 'possible');
  assert.equal(complete.witness?.afterStates?.['Review.Phase'], 'Review.Phase.Closed');
  assert.equal(report.results.find(row => row.operation === 'Review.atEnd')?.status, 'possible');
});
