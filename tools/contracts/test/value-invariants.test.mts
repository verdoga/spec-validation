import test, { type TestContext } from 'node:test';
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
import { analyzeBoundaries } from '../src/boundaries.mjs';
import { analyzeFormalization } from '../src/formalization.mjs';
import { runValidation } from '../src/index.mjs';
import { invariantIndex } from '../src/value-invariants.mjs';
import { typeIndex } from '../src/trace-types.mjs';

async function fixture(t: TestContext, source: string, code?: string) {
  const root = await mkdtemp(join(tmpdir(), 'spec-self-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'test.tsp'), 'import "@spec-validation/contracts"; using Spec; namespace App;\n' + source);
  const ir = await compileSpec({ root, entries: ['test.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  const analysis = analyzeSpec(ir);
  if (code) assert.ok(analysis.diagnostics.some(x => x.code === code), JSON.stringify(analysis.diagnostics));
  else assert.deepEqual(analysis.diagnostics, []);
  function run(steps: string, error?: string, owner?: string) {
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

test('self на поле с ::parameters использует тип конкретной операции', async t => {
  const { ir, run } = await fixture(t, `
    model Payload { key?:string; }
    op Write<T>(payload:T):void;
    interface Format { send is Write<Payload>; }
    model Row {
      @invariant(#{exists: #{path:"self.payload.key"}})
      args:Format.send::parameters;
    }
    op run(row:Row):void;`);
  const rule = ir.rules.find(r => r.owner === 'App.Row.args');
  assert.deepEqual(rule?.subject, {
    kind: 'ModelProperty', model: 'App.Row', name: 'args', type: 'App.Format.send::parameters',
  });
  const scenario = 'When I call App.run(row={"args":{"payload":{"key":"valid"}}}) as x\nThen x is void';
  run(scenario);
  run(scenario.replace('"key":"valid"', ''), 'INVARIANT_FAILED', 'App.Row.args');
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

const revision = `
  @invariant(#{gt: #[#{path:"self.rev"}, 0]})
  model Revision<T> { rev: int32; data: T; }
  model Note { text: string; }`;

test('strong проверяет пересечение даже при полном покрытии через прямое использование', async t => {
  const { root, ir } = await fixture(t, revision + `
    alias Entry = Revision<string> & Note;
    op save(x: Entry): void;
    op read(x: Revision<string>): void;`);
  assert.deepEqual(ir.rules.map(r => r.owner), ['App.Revision<string>']);
  const rule = ir.rules[0].id;
  async function check(rev: number) {
    await writeFile(join(root, 'example.feature'), `Feature: Revision
    Scenario: With note
      When I call App.save(x={"rev":${rev},"data":"x","text":"a"}) as x
      Then x is void
    Scenario: Direct
      When I call App.read(x={"rev":1,"data":"x"}) as y
      Then y is void`);
    return runValidation({ root, skip: ['require-formalization'] });
  }
  const good = await check(1);
  assert.equal(good.ok, true, JSON.stringify(good.diagnostics));
  assert.equal(good.coverage.conditions.total, 1);
  assert.deepEqual(good.coverage.conditions.evidence[rule], good.scenarios.map(s => s.id));
  assert.equal(good.mutations.total, 1);
  assert.equal(good.mutations.detected, 1);
  assert.equal(good.mutations.results[0].scenarios[0].id, good.scenarios[0].id);
  const bad = await check(0);
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.scenarios.map(s => s.status), ['invalid', 'passed']);
  const failure = bad.diagnostics.find(d => d.code === 'INVARIANT_FAILED');
  assert.equal(failure?.rule, rule);
  assert.equal(failure.scenario, bad.scenarios[0].id);
  assert.deepEqual(bad.coverage.conditions.evidence[rule], [bad.scenarios[1].id]);
  assert.equal(bad.mutations.reason, 'scenario-error');
});

test('вложенные пересечения и анонимная ветвь union сохраняют конкретные модели и правила полей', async t => {
  const { ir, run } = await fixture(t, revision.replace('data: T', `
    @invariant(#{not: #{isNull: #{path:"self"}}}) data: T`) + `
    alias Entry<T> = Revision<T> & Note;
    alias Marked<T> = Entry<T> & { tag: string; };
    alias Text = Marked<string | null>;
    op save(x: Text): void;
    op countIt(x: Marked<int32 | null>): void;
    op update(x: (Revision<string | null> & Note) | false): void;`);
  const text = 'App.Revision<string | null>', number = 'App.Revision<int32 | null>';
  const owners = [text, number, text + '.data', number + '.data'];
  assert.deepEqual(ir.rules.map(r => r.owner).sort(), owners.sort());
  const info = analyzeFormalization(ir);
  assert.deepEqual(info.models.evidence.map(m => m.id).sort(), [number, text]);
  assert.deepEqual(info.models.missing.map(m => m.id), ['App.Note']);
  assert.deepEqual(info.properties.evidence.map(p => p.id).sort(), [number + '.data', text + '.data']);
  const { results: [impact] } = analyzeImpact(ir, { targets: [text + '.data'] });
  assert.deepEqual(impact.direct.sort(), ['App.save', 'App.update']);
  const path = impact.paths.find(p => p.operation === 'App.save');
  assert.equal(path.steps.filter(s => s.kind === 'intersection').length, 2);
  for (const [operation, value, type] of [
    ['save', '"x"', text], ['countIt', '3', number], ['update', '"x"', text],
  ]) {
    const tag = operation === 'update' ? '' : ',"tag":"t"';
    const input = `{"rev":1,"data":${value},"text":"a"${tag}}`;
    const steps = `When I call App.${operation}(x=${input}) as x\nThen x is void`;
    const rules = ir.rules.filter(r => r.owner === type || r.owner === type + '.data');
    assert.deepEqual(run(steps).hits.conditions.sort(), rules.map(r => r.id).sort());
    run(steps.replace('"rev":1', '"rev":0'), 'INVARIANT_FAILED', type);
    run(steps.replace('"data":' + value, '"data":null'), 'INVARIANT_FAILED', type + '.data');
  }
  assert.deepEqual(run('When I call App.update(x=false) as x\nThen x is void').hits.conditions, []);
});

test('инвариант операнда проверяется на его типе, а не на соседних полях пересечения', async t => {
  const { ir, analysis } = await fixture(t, revision.replace('self.rev', 'self.other') + `
    alias Entry = Revision<string> & { other: int32; };`, 'condition.path');
  assert.deepEqual(analysis.diagnostics.map(d => [d.code, d.rule]), [['condition.path', ir.rules[0].id]]);
  assert.match(analysis.diagnostics[0].message, /self\.other/);
});

test('поля предка и явный декоратор пересечения применяются к обоим снимкам и их границам', async t => {
  const { ir, run } = await fixture(t, `
    model Unit { @invariant(#{ne: #[#{path:"self"}, ""]}) unit: string; }
    model Amount extends Unit { @invariant(#{gt: #[#{path:"self"}, 0]}) n: int32; }
    alias Entry = Amount & {};
    @@invariant(Entry.n, #{lt: #[#{path:"self"}, 5]});
    @snapshot(Entry) @ensures(#{ge: #[#{path:"new.data.n"}, 1]})
    op update(): void;`);
  assert.deepEqual(ir.rules.filter(r => r.subject).map(r => r.owner), ['App.Unit.unit', 'App.Amount.n', 'App.Entry.n']);
  const valid = 'Given snapshot before a = {"n":1,"unit":"m"}\nWhen I call App.update() as a\n' +
    'Then snapshot after a = {"n":2,"unit":"m"}';
  const scenario = run(valid);
  run(valid.replace('"m"', '""'), 'INVARIANT_FAILED', 'App.Unit.unit');
  run(valid.replace('"n":1', '"n":0'), 'INVARIANT_FAILED', 'App.Amount.n');
  run(valid.replace('"n":2', '"n":5'), 'INVARIANT_FAILED', 'App.Entry.n');
  const report = analyzeBoundaries(ir, [scenario]);
  assert.deepEqual(report.points.map(p => [p.value, p.reason]), [[0, 'invariant'], [1, undefined], [2, undefined]]);
});

test('пересечение словарей проверяет модель элемента, результат без данных остаётся неизвестным', async t => {
  const { ir, run } = await fixture(t, revision + `
    alias Page = Record<Revision<string>> & Record<Note>;
    op list(): Page;`);
  const page = ir.types.find(t => t.id === 'App.Page');
  assert.notEqual(page.id, page.element);
  assert.deepEqual(ir.types.find(t => t.id === page.element).intersections, ['App.Revision<string>', 'App.Note']);
  const call = 'When I call App.list() as a\nThen a is App.Page';
  const good = call + ' = {"first":{"rev":1,"data":"x","text":"a"}}';
  assert.deepEqual(run(good).hits.conditions, [ir.rules[0].id]);
  run(good.replace('"rev":1', '"rev":0'), 'INVARIANT_FAILED', 'App.Revision<string>');
  run(call, 'CONDITION_UNKNOWN');
});

test('пересечение со словарём сохраняет обязательные поля и вложенные инварианты', async t => {
  const { ir, run } = await fixture(t, revision + `
    model Envelope { entry: Revision<string>; }
    alias Open = Envelope & Record<unknown>;
    op save(x: Open): void;`);
  const good = 'When I call App.save(x={"entry":{"rev":1,"data":"ok"},"extra":"a"}) as x\nThen x is void';
  assert.deepEqual(run(good).hits.conditions, [ir.rules[0].id]);
  run(good.replace('"rev":1', '"rev":0'), 'INVARIANT_FAILED', 'App.Revision<string>');
  run(good.replace('"entry"', '"other"'), 'TYPE_MISMATCH');
  run(good.replace('"ok"', '1'), 'TYPE_MISMATCH');
});

test('spread, выбор полей и отдельная модель той же формы не получают инвариант целой модели', async t => {
  const { run } = await fixture(t, revision + `
    alias Entry = Revision<string> & Note;
    model Copy { ...Entry; }
    model Partial { ...PickProperties<Entry, "rev">; }
    model Other { rev: int32; data: string; text: string; }
    op save(a: Copy, b: Partial, c: Other): void;`);
  const value = '{"rev":0,"data":"x","text":"n"}';
  const good = `When I call App.save(a=${value},b={"rev":0},c=${value}) as x\nThen x is void`;
  assert.deepEqual(run(good).hits.conditions, []);
});

test('длинный граф пересечений не разворачивает общие пути и не расходует глубину JSON', async t => {
  const aliases = Array.from({ length: 96 }, (_, i) => `alias A${i + 1} = A${i} & Empty;`);
  const { ir, run } = await fixture(t, revision + `
    model Empty {}
    alias A0 = Revision<string> & Note;
    ${aliases.join('\n')}
    op save(x: A96): void;`);
  assert.equal(ir.rules.length, 1);
  const good = 'When I call App.save(x={"rev":1,"data":"ok","text":"a"}) as x\nThen x is void';
  assert.deepEqual(run(good).hits.conditions, [ir.rules[0].id]);
  run(good.replace('"rev":1', '"rev":0'), 'INVARIANT_FAILED', 'App.Revision<string>');

  // Отдельно измеряем индекс на общем подграфе без затрат самого компилятора.
  const size = 20_000;
  const types = Array.from({ length: size }, (_, i) => ({
    id: 'T' + i, kind: 'Model', properties: [],
    intersections: i > 1 ? ['T' + (i - 1), 'T' + (i - 2)] : i ? ['T0'] : [],
  }));
  const rule = { id: 'r', kind: 'invariant', subject: { kind: 'Model', type: 'T0' },
    args: [{ not: { isNull: { path: 'self' } } }] };
  const sample = { types, rules: [rule] };
  global.gc?.();
  const start = performance.now(), memory = process.memoryUsage().heapUsed;
  const catalog = invariantIndex(sample, typeIndex(sample));
  for (let i = size - 1; i >= 0; i--) {
    const id = 'T' + i;
    assert.ok(catalog.relevant(id));
    assert.deepEqual([...catalog.applicable(id)], [rule]);
  }
  t.diagnostic(size + ' узлов, индекс и проверка владельцев за ' + Math.round(performance.now() - start) +
    ' мс, изменение занятой кучи ' + ((process.memoryUsage().heapUsed - memory) / 1048576).toFixed(1) + ' МиБ');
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
