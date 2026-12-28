import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { compileSpec } from '../src/compiler.mjs';
import { analyzeSpec } from '../src/analysis.mjs';
import { parseFeature, runScenarios } from '../src/gherkin.mjs';
import { simulate } from '../src/trace.mjs';
import { assessMutations } from '../src/mutations.mjs';
import { analyzeImpact } from '../src/impact.mjs';

async function fixture(t, source, code) {
  const root = await mkdtemp(join(tmpdir(), 'spec-self-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'test.tsp'), 'import "@spec-validation/contracts"; using Spec; namespace App;\n' + source);
  const ir = await compileSpec({ root, entries: ['test.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  const analysis = analyzeSpec(ir);
  if (code) assert.ok(analysis.diagnostics.some(x => x.code === code), JSON.stringify(analysis.diagnostics));
  else assert.deepEqual(analysis.diagnostics, []);
  function run(steps, error, owner) {
    const input = parseFeature('Feature: X\nScenario: Y\n' + steps);
    assert.deepEqual(input.diagnostics, []);
    const { diagnostics, scenario } = simulate(ir, input.scenarios[0]);
    assert.deepEqual(diagnostics.map(d => d.code), error ? [error] : [], steps + JSON.stringify(diagnostics));
    assert.equal(scenario.status, error === 'CONDITION_UNKNOWN' ? 'unknown' :
      error ? 'invalid' : steps.includes('Then violation') ? 'negative' : 'passed');
    if (owner) assert.equal(ir.rules.find(r => r.id === (diagnostics[0]?.rule ?? scenario.rejection?.rule))?.owner, owner);
    if (error) assert.deepEqual(scenario.hits.conditions, []);
    return scenario;
  }
  return { root, ir, analysis, run };
}

const orders = `
@invariant(#{le: #[#{path:"self.start"}, #{path:"self.end"}]})
model Window {
  @invariant(#{ge: #[#{path:"self"}, 0]}) start: int32;
  end: int32;
}
model Reservation extends Window { id: string; }
model Plan { windows: Reservation[]; }
op book(input: Plan): Window;`;

test('self у модели и поля проверяется на входе, в ссылке и в результате', async t => {
  const { ir, run, analysis } = await fixture(t, orders);
  const property = ir.rules.find(r => r.owner === 'App.Window.start');
  assert.deepEqual(property.subject, { kind: 'ModelProperty', type: 'int32', model: 'App.Window', name: 'start' });
  assert.equal(analysis.behavior.hasDirectedEdge(property.id, 'App.Window.start'), true);
  assert.equal(analysis.data.hasDirectedEdge('App.Window.start::self', property.id), true);
  const valid = '{"windows":[{"start":1,"end":2,"id":"a"}]}';
  const call = 'When I call App.book(input=' + valid + ') as x';
  const result = 'Then x is App.Window = {"start":3,"end":4}';
  const good = call + '\n' + result;
  assert.equal(new Set(run(good).hits.conditions).size, 2);
  run(good.replace('"start":1', '"start":-1'), 'INVARIANT_FAILED', 'App.Window.start');
  run(good.replace('"end":2', '"end":0'), 'INVARIANT_FAILED', 'App.Window');
  run(good.replace('"end":4', '"end":0'), 'INVARIANT_FAILED', 'App.Window');
  run(good.replace('"start":3', '"start":-1'), 'INVARIANT_FAILED', 'App.Window.start');
  run(good.replace(' = {"start":3,"end":4}', ''), 'CONDITION_UNKNOWN');
  run(call.replace('"end":2', '"end":0') + '\nThen violation INVARIANT_FAILED', undefined, 'App.Window');
  const given = 'Given a App.Plan ' + valid + ' as p\n' + good.replace(valid, '$p');
  run(given);
  run(given.replace('"end":2', '"end":0'), 'INVARIANT_FAILED', 'App.Window');
  run(given.replace('"start":1', '"start":"-1"'), 'TYPE_MISMATCH');
});

test('правила конкретных специализаций, анонимных моделей и параметров разделены', async t => {
  const { ir, run } = await fixture(t, `
  @invariant(#{exists: #{path: "self.value"}})
  model Box<T> { @invariant(#{not: #{isNull: #{path:"self"}}}) value: T; }
  op put(@invariant(#{gt: #[#{path:"self"}, 0]}) n: int32,
    a: Box<int32 | null>, b: Box<string | null>,
    c: {@invariant(#{ne: #[#{path:"self"}, ""]}) tag: string;}): void;`);
  const modelRules = ir.rules.filter(r => r.subject.kind === 'Model');
  assert.equal(modelRules.length, 2);
  assert.equal(new Set(modelRules.map(r => r.owner)).size, 2);
  const good = 'When I call App.put(n=1,a={"value":2},b={"value":"x"},c={"tag":"ok"}) as x\nThen x is void';
  assert.equal(new Set(run(good).hits.conditions).size, 6);
  run(good.replace('n=1', 'n=0'), 'INVARIANT_FAILED', 'App.put::parameters.n');
  run(good.replace('"ok"', '""'), 'INVARIANT_FAILED', ir.rules.find(r => r.subject.name === 'tag').owner);
  for (const [value, type] of [['2', 'int32'], ['"x"', 'string']]) {
    const rule = ir.rules.find(r => r.subject.name === 'value' && r.subject.type.includes(type));
    run(good.replace(':' + value, ':null'), 'INVARIANT_FAILED', rule.owner);
  }
});

test('необязательное поле, кортеж, словарь и выбранный вариант объединения', async t => {
  const { run } = await fixture(t, `
  model Row { @invariant(#{gt: #[#{path:"self"}, 0]}) n?: int32; }
  model Table { rows: Record<[Row | string, boolean]>; }
  op save(t: Table): void;`);
  const good = 'When I call App.save(t={"rows":{"a":[{"n":1},true]}}) as x\nThen x is void';
  run(good);
  run(good.replace('{"n":1}', '{}'));
  run(good.replace('{"n":1}', '"other"'));
  run(good.replace('1', '0'), 'INVARIANT_FAILED', 'App.Row.n');
  run(good.replace('1', 'false'), 'TYPE_MISMATCH');
});

test('копирование полей и наследование сохраняют исходную проверку', async t => {
  const { run } = await fixture(t, `
    model Row { @invariant(#{gt: #[#{path:"self"}, 0]}) n: int32; }
    model Copy is Row;
    model Wrapper { ...Row; }
    model Child extends Row { tag?: string; }
    op put(a: Copy, b: Wrapper, c: Child): void;`);
  const good = 'When I call App.put(a={"n":1},b={"n":2},c={"n":3}) as x\nThen x is void';
  run(good);
  for (const [n, model] of [['1', 'Copy'], ['2', 'Wrapper'], ['3', 'Row']]) {
    run(good.replace(n, '0'), 'INVARIANT_FAILED', 'App.' + model + '.n');
  }
});

test('инвариант параметра обобщённого интерфейса принадлежит конкретной операции', async t => {
  const { run } = await fixture(t, `
    interface Store<T> { put(@invariant(#{not: #{isNull: #{path:"self"}}}) n: T): void; }
    interface StoreInts extends Store<int32 | null> {}
    interface StoreStrings extends Store<string | null> {}`);
  for (const [name, value] of [['StoreInts', '2'], ['StoreStrings', '"x"']]) {
    const op = 'App.' + name + '.put';
    const good = 'When I call ' + op + '(n=' + value + ') as a\nThen a is void';
    run(good);
    run(good.replace(value, 'null'), 'INVARIANT_FAILED', op + '::parameters.n');
  }
});

test('структурно неоднозначные варианты не дают ложного подтверждения', async t => {
  const { run } = await fixture(t, `
  model Strict { @invariant(#{gt: #[#{path:"self"}, 3]}) n: int32; }
  model Loose { @invariant(#{gt: #[#{path:"self"}, 1]}) n: int32; }
  op save(t: Strict | Loose): void;`);
  const good = 'When I call App.save(t={"n":4}) as x\nThen x is void';
  assert.deepEqual(run(good).hits.conditions, []);
  run(good.replace('4', '2'), 'CONDITION_UNKNOWN');
  run(good.replace('4', '0'), 'INVARIANT_FAILED');
});

test('проверяемость self в анализе, в том числе внутри entries и отсутствующего поля', async t => {
  await fixture(t, '@invariant(#{absent: #{path:"self.typo"}}) model Row { n: int32; }', 'condition.path');
  await fixture(t, 'model Row { @invariant(#{not: #{path:"self"}}) n: int32; }', 'condition.type');
  await fixture(t, 'model Row { @invariant(#{exists: #{path:"arg.x"}}) n: int32; }', 'condition.path');
  await fixture(t, `model Row { n: int32; }
    @invariant(#{forAll: #[#{entries: #{path:"self.rows"}}, #{absent: #{path:"item.value.typo"}}]})
    model Table { rows: Record<Row>; }`, 'condition.path');
  const { run } = await fixture(t, `
    @invariant(#{gt: #[#{path:"self.n"}, 0]})
    model Row { n?: int32; }
    op save(value: Row): void;`);
  run('When I call App.save(value={}) as x\nThen x is void', 'CONDITION_UNKNOWN', 'App.Row');
});

test('подтверждённые инварианты входят в покрытие, мутации и граф влияния', async t => {
  const { root, ir } = await fixture(t, orders);
  await writeFile(join(root, 'book.feature'), `Feature: Book
    Scenario: Checked
      When I call App.book(input={"windows":[{"id":"x","start":1,"end":5}]}) as x
      Then x is App.Window = {"start":1,"end":5}`);
  const { scenarios, diagnostics, coverage } = await runScenarios(ir, { root, features: ['book.feature'] });
  assert.deepEqual(diagnostics, []);
  assert.equal(coverage.conditions.total, 2);
  assert.equal(coverage.conditions.covered, 2);
  const mutations = assessMutations(ir, scenarios, { kinds: ['invertCondition'] });
  assert.equal(mutations.detected, 2);
  const impact = analyzeImpact(ir, { scenarios, targets: ['App.Window.start'] });
  assert.ok(impact.operations.includes('App.book'));
  assert.ok(impact.rules.some(r => r.owner === 'App.Window.start' && r.evidence.length));
});

test('инвариант значения не видит протокол и трассу даже при известных именах событий', async t => {
  const cases = [
    'inState: "App.Phase.On"', 'entered: "App.Phase.On"', 'exited: "App.Phase.On"',
    'next: true', 'always: true', 'eventually: true', 'until: #[true, false]',
    'before: #["App.a", "App.b"]', 'after: #["App.b", "App.a"]', 'within: #["App.a", "App.b", 1]',
  ];
  const { ir, analysis } = await fixture(t, `
    @protocol(Phase.On, string, {terminal: [Phase.On]}) enum Phase { On }
    @invariant(#{inState: "App.Phase.On"}) op a(): void;
    @invariant(#{next: true}) op b(): void;
    @invariant(#{eq: #[#{literal: #{next: true}}, #{literal: #{next: true}}]}) model Data {}
    ${cases.map((expr, i) => '@invariant(#{' + expr + '}) model M' + i + ' {}').join('\n')}
    model Box { @invariant(#{not: #{next: false}}) n: int32; }
    op put(@invariant(#{always: true}) n: int32): void;
  `, 'condition.path');
  const errors = analysis.diagnostics.filter(d => d.severity === 'error');
  const owners = errors.map(d => ir.rules.find(r => r.id === d.rule).owner);
  assert.deepEqual(owners.sort(), [...cases.map((_, i) => 'App.M' + i), 'App.Box.n', 'App.put::parameters.n'].sort());
  assert.ok(errors.every(d => d.code === 'condition.path' && d.message.includes('недоступен')));
});
