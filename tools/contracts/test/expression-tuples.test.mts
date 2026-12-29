import type { Spec } from '../src/index.mjs';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { analyzeSpec, compileSpec, evaluateCondition, parseFeature, simulate, validateCondition } from '../src/index.mjs';

async function fixture(t: TestContext, source: string) {
  const root = await mkdtemp(join(tmpdir(), 'spec-tuples-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'test.tsp'), 'import "@spec-validation/contracts"; using Spec; namespace App;\n' + source);
  const ir = await compileSpec({ root, entries: ['test.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  return ir;
}

function checkErrors(ir: Spec, expected: Record<string, string>) {
  const owners = new Map(ir.rules.map(r => [r.id, r.owner]));
  const { diagnostics } = analyzeSpec(ir);
  assert.deepEqual(diagnostics.map(d => [owners.get(d.rule), d.code]).sort(), Object.entries(expected).sort());
}

test('вычисляемый индекс, квантор и фильтр допускают разные типы кортежа', async t => {
  const ir = await fixture(t, `
    const pair = #{path: "arg.tuple"};
    const large = #{gt: #[#{path: "item"}, 1]};
    @requires(#{and: #[
      #{eq: #[#{path: "arg.tuple.0"}, "a"]},
      #{gt: #[#{at: #[pair, #{path: "arg.index"}]}, 1]}
    ]})
    op take(tuple: [string, int32], index: int32): void;
    @requires(#{anyOf: #[pair, large]})
    op find(tuple: [string, int32]): void;
    @requires(#{anyOf: #[#{filter: #[pair, true]}, large]})
    op keep(tuple: [string, int32]): void;
    @requires(#{gt: #[#{at: #[pair, 1]}, 1]})
    op second(tuple: [string, int32]): void;`);
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);
  const parsed = parseFeature(`Feature: Tuple
    Scenario: Number at the second position
      When I call App.take(tuple=["a",5],index=1) as first
      Then first is void
      When I call App.find(tuple=["a",5]) as found
      Then found is void
      When I call App.keep(tuple=["a",5]) as kept
      Then kept is void
      When I call App.second(tuple=["a",5]) as second
      Then second is void
    Scenario: Number too small
      When I call App.take(tuple=["a",0],index=1) as x
      Then violation PRECONDITION_FAILED`);
  assert.deepEqual(parsed.diagnostics, []);
  assert.deepEqual(parsed.scenarios.map(s => simulate(ir, s).scenario.status), ['passed', 'negative']);
});

test('индекс ноль не смешивается с произвольным, у каждого литерала есть тип и граница', async t => {
  const ir = await fixture(t, `
    const pair = #{path: "arg.tuple"};
    @requires(#{and: #[
      #{anyOf: #[pair, #{gt: #[#{path: "item"}, 1]}]},
      #{gt: #[#{at: #[pair, 0]}, 1]}
    ]})
    op first(tuple: [string, int32]): void;
    @requires(#{gt: #[#{path: "arg.tuple.1"}, "a"]})
    op second(tuple: [string, int32]): void;
    @requires(#{absent: #{path: "arg.tuple.2"}})
    op pathOutside(tuple: [string, int32]): void;
    @requires(#{absent: #{at: #[pair, 2]}})
    op indexOutside(tuple: [string, int32]): void;
    @requires(#{gt: #[#{at: #[pair, #{path: "arg.index"}]}, 1]})
    op uniform(tuple: [string, string], index: int32): void;`);
  checkErrors(ir, {
    'App.first': 'condition.type', 'App.second': 'condition.type', 'App.pathOutside': 'condition.path',
    'App.indexOutside': 'condition.path', 'App.uniform': 'condition.type',
  });
});

test('поле после фильтра проверяется по типам элементов массива и кортежа', async t => {
  const ir = await fixture(t, `
    model Row { qty: int32; }
    model Other { id: string; }
    const selected = #{filter: #[#{path: "arg.rows"}, true]};
    const typo = #{forAll: #[selected, #{absent: #{path: "item.typo"}}]};
    @requires(typo) op list(rows: Row[]): void;
    @requires(typo) op pair(rows: [Row, Row]): void;
    @requires(typo) op mixed(rows: [Other, Row]): void;
    @requires(#{anyOf: #[selected, #{gt: #[#{path: "item.qty"}, 0]}]})
    op includes(rows: [Other, Row]): void;`);
  checkErrors(ir, { 'App.list': 'condition.path', 'App.pair': 'condition.path', 'App.mixed': 'condition.path' });
  const expr = ir.rules.find(r => r.owner === 'App.includes').args[0];
  assert.equal(evaluateCondition(expr, { arg: { rows: [{ id: 'a' }, { qty: 5 }] } }), true);
});

test('forEach проверяет все возможные типы параметра дочернего шага', async t => {
  const ir = await fixture(t, `
    enum S { save }
    op save(name: string): void;
    @call(S.save, save, {forEach: {filter: [{path:"arg.rows"}, true]}, parameter: save::parameters.name})
    op strings(rows: [string, string]): void;
    @call(S.save, save, {forEach: {filter: [{path:"arg.rows"}, true]}, parameter: save::parameters.name})
    op mixed(rows: [string, int32]): void;`);
  checkErrors(ir, { 'App.mixed': 'call.element' });
});

test('parent доступен только в явно заданном контексте автономного API', async t => {
  const ir = await fixture(t, `
    @requires(#{eq: #[#{path: "parent.arg.id"}, "x"]})
    op save(): void;`);
  checkErrors(ir, { 'App.save': 'condition.path' });
  const [expr] = ir.rules[0].args;
  assert.equal(evaluateCondition(expr, { parent: { arg: { id: 'x' } } }), true);
  assert.equal(evaluateCondition(expr, { parent: { arg: { id: 'y' } } }), false);
  assert.equal(evaluateCondition(expr), null);
});

test('absent проверяет имена и позиции результатов операций, сохраняя необязательные поля', async t => {
  const ir = await fixture(t, `
    model Row { n: int32; label?: string; }
    const x = #{path: "arg.x"};
    const pairs = #{cartesian: #[x, x]};
    const groups = #{groupBy: #[x, #{path: "item.n"}]};
    @requires(#{forAll: #[#{entries: x}, #{absent: #{path: "item.vlaue"}}]})
    op badEntry(x: Record<Row>): void;
    @requires(#{forAll: #[groups, #{absent: #{path: "item.itmes"}}]})
    op badGroup(x: Row[]): void;
    @requires(#{forAll: #[pairs, #{absent: #{path: "item.2"}}]})
    op badPair(x: Row[]): void;
    @requires(#{forAll: #[#{entries: x}, #{absent: #{path: "item.value.label"}}]})
    op entry(x: Record<Row>): void;
    @requires(#{forAll: #[groups, #{absent: #{path: "item.items.0.label"}}]})
    op grouped(x: Row[]): void;
    @requires(#{forAll: #[pairs, #{absent: #{path: "item.1.label"}}]})
    op paired(x: Row[]): void;
    @requires(#{absent: #{get: #[x, "missing"]}})
    op openRecord(x: Record<Row>): void;`);
  checkErrors(ir, {
    'App.badEntry': 'condition.path', 'App.badGroup': 'condition.path', 'App.badPair': 'condition.path',
  });
  const row = { n: 1 };
  for (const [op, x] of [['entry', { a: row }], ['grouped', [row]], ['paired', [row]], ['openRecord', { a: row }]]) {
    const [expr] = ir.rules.find(r => r.owner === 'App.' + op).args;
    assert.equal(evaluateCondition(expr, { arg: { x } }), true);
  }
});

test('закрытые результаты отличимы от словаря и произвольного значения', () => {
  const edit = { replaceMapped: ['ab', 'b', 'x'] };
  const pairs = { cartesian: [[1], [2]] };
  const mapped = { map: [[1], [{ path: 'item' }, 2]] };
  for (const expr of [
    { absent: { get: [edit, 'txt'] } },
    { let: ['edit', edit, { absent: { path: 'edit.spans.0.soucre' } }] },
    { forAll: [{ filter: [pairs, true] }, { absent: { at: [{ path: 'item' }, 2] } }] },
    { forAll: [mapped, { absent: { path: 'item.2' } }] },
    { forAll: [{ if: [true, pairs, mapped] }, { absent: { path: 'item.nonIndex' } }] },
  ]) {
    assert.equal(validateCondition(expr)[0]?.code, 'condition.path');
    assert.throws(() => evaluateCondition(expr), TypeError);
  }
  for (const expr of [
    { let: ['edit', edit, { exists: { path: 'edit.spans.0.sourceStart' } }] },
    { absent: { get: [{ literal: { a: 1 } }, 'missing'] } },
    { exists: { get: [{ literal: { 'a.b': 1 } }, 'a.b'] } },
    { exists: { get: [edit, { path: 'arg.key' }] } },
    { absent: { at: [[2], 1] } },
    { forAll: [{ path: 'arg.rows' }, { absent: { path: 'item.optional' } }] },
  ]) {
    assert.deepEqual(validateCondition(expr), []);
    assert.equal(evaluateCondition(expr, { arg: { key: 'text', rows: [{}] } }), true);
  }
});
