import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { compileSpec, parseFeature, runScenarios, runValidation, simulate } from '../src/index.mjs';
import { fingerprint, readPreparedModel, writePrepared } from '../src/prepared-cache.mjs';

const entries = ['main.tsp'];

async function project(t: TestContext, content: string) {
  const directory = await mkdtemp(join(tmpdir(), 'contracts-type-aliases-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, 'project');
  await mkdir(root);
  await writeFile(join(root, entries[0]), content);
  return { root, entries, file: join(directory, 'contracts.cache') };
}

const feature = (body: string) => 'Feature: Stream entries\n  Scenario: Read entries\n' + body;

const declarations = `import "@spec-validation/contracts";
  using Spec;
  namespace Stream.Events;
  @invariant(#{gt: #[#{path:"self.count"}, 0]}) model Added { count: int32; }
  model Removed { reason: string; }
  alias Entry = Added | Removed;
  alias Item = Entry;
  alias Batch = Item[];
  alias AddedEntry = Added;
  alias Generic<T> = Envelope<T>;
  model Envelope<T> { data: T; }
  model Pair<A, B> { first: A; second: B; }
  alias Nested = Generic<Pair<Item, Item[]>[]>;
  namespace Other { alias Item = string; }
  op read(): Batch;
  op single(): Entry;
  op nested(): Nested;
  op consume(count: int32): void;
`;

test('псевдонимы и массивы объединений приводятся к исходам и типам фикстур', async t => {
  const { root } = await project(t, declarations);
  const ir = await compileSpec({ root, entries });
  assert.deepEqual(ir.diagnostics, []);
  const union = 'Stream.Events.Added | Stream.Events.Removed';
  const batch = '(' + union + ')[]';
  assert.equal(ir.typeAliases?.['Stream.Events.Item'], union);
  assert.equal(ir.typeAliases?.['Stream.Events.Batch'], batch);
  assert.equal(ir.typeAliases?.['Stream.Events.Other.Item'], 'string');
  assert.equal(ir.typeAliases?.['Stream.Events.Generic'], undefined);
  assert.deepEqual(ir.operations.find(op => op.id === 'Stream.Events.read')?.returns, [batch]);
  assert.deepEqual(ir.operations.find(op => op.id === 'Stream.Events.single')?.returns,
    ['Stream.Events.Added', 'Stream.Events.Removed']);

  const json = '{"$type":"Stream.Events.Added","count":1}';
  const body = `    Given a Stream.Events.Item[][] [[${json}]] as input
    When I call Stream.Events.consume(count=$input.0.0.count) as accepted
    Then accepted is void
    When I call Stream.Events.read() as result
    Then result is Stream.Events.Item[] = [${json},{"reason":"gone"}]`;
  const parsed = parseFeature(feature(body));
  assert.deepEqual(parsed.diagnostics, []);
  const input = parsed.scenarios[0], saved = structuredClone(input);
  const result = simulate(ir, input);
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.scenario.status, 'passed');
  assert.deepEqual(input, saved);
  assert.equal(result.scenario.steps[0].type, batch + '[]');
  assert.equal(result.graph.getNodeAttribute(input.id + '/input', 'type'), batch + '[]');
  assert.equal(result.graph.getNodeAttribute(input.id + '/result', 'outcome'), batch);
  assert.ok(result.scenario.hits.conditions.some(id => id.startsWith('Stream.Events.Added@invariant')));
  assert.equal(result.scenario.steps.at(-2)?.expected, result.scenario.steps.at(-1));

  await writeFile(join(root, 'stream.feature'), feature(body));
  const traced = await runScenarios(ir, { root, features: ['stream.feature'], measureCoverage: false });
  assert.deepEqual(traced.diagnostics, []);
  assert.deepEqual(traced.scenarios[0].hits, result.scenario.hits);
  assert.equal(traced.graph.getNodeAttribute(traced.scenarios[0].id + '/result', 'outcome'), batch);

  for (const [scenario, error] of [
    [body.replace('Stream.Events.Item[][]', 'Item[][]'), 'UNKNOWN_TYPE'],
    [body.replace('is Stream.Events.Item[]', 'is Item[]'), 'INVALID_OUTCOME'],
    [body.replace('is Stream.Events.Item[]', 'is Stream.Events.Other.Item[]'), 'INVALID_OUTCOME'],
    [body.replace('is Stream.Events.Item[]', 'is Stream.Events.Item'), 'INVALID_OUTCOME'],
    [body.replace('[[{"$type":"Stream.Events.Added","count":1}]]', '[[{"reason":7}]]'), 'TYPE_MISMATCH'],
    [body.replace('= [' + json, '= [' + json.replace('Stream.Events.Added', 'Stream.Events.AddedEntry')), 'RESULT_VALUE'],
    [body.replace('= [' + json, '= [' + json.replace('"count":1', '"count":0')), 'INVARIANT_FAILED'],
  ]) {
    const parsed = parseFeature(feature(scenario));
    assert.deepEqual(parsed.diagnostics, []);
    assert.deepEqual(simulate(ir, parsed.scenarios[0]).diagnostics.map(item => item.code), [error]);
  }
});

test('вложенная специализация сохраняет тот же исход через API и подготовленный кеш', async t => {
  const options = await project(t, declarations);
  const {root, file} = options;
  const ir = await compileSpec({ root, entries, prepare: file });
  assert.deepEqual(ir.diagnostics, []);
  const id = ir.operations.find(op => op.id === 'Stream.Events.nested')?.returns[0];
  assert.ok(id?.startsWith('Stream.Events.Envelope<Stream.Events.Pair<'));
  assert.equal(ir.typeAliases?.['Stream.Events.Nested'], id);
  const body = `    Given a Stream.Events.AddedEntry {"count":1} as entry
    When I call Stream.Events.nested() as result
    Then result is Stream.Events.Nested = {"data":[{"first":{"count":1},"second":[{"reason":"gone"}]}]}`;
  const parsed = parseFeature(feature(body));
  assert.deepEqual(parsed.diagnostics, []);
  const call = parsed.scenarios[0].steps.find(step => step.action === 'call')!;
  const direct = simulate(ir, { id: 'api', steps: [call] });
  assert.deepEqual(direct.diagnostics, []);
  assert.equal(direct.graph.getNodeAttribute('api/result', 'outcome'), id);

  await writePrepared(file, {...options, fingerprint: await fingerprint(root, entries), ir});
  const model = await readPreparedModel(file, options);
  assert.deepEqual(model.typeAliases, ir.typeAliases);
  await writeFile(join(root, 'stream.feature'), feature(body));
  const traced = await runScenarios(model, { root, features: ['stream.feature'], measureCoverage: false });
  assert.deepEqual(traced.diagnostics, []);
  assert.equal(traced.scenarios[0].status, 'passed');
  assert.equal(traced.graph.getNodeAttribute(traced.scenarios[0].id + '/result', 'outcome'), id);
  assert.equal(traced.graph.getNodeAttribute(traced.scenarios[0].id + '/entry', 'type'), 'Stream.Events.Added');
});

test('имя объявленной модели с квадратными скобками сохраняет свой смысл', async t => {
  const { root } = await project(t, `namespace Notes;
    model Entry { value: int32; }
    alias Item = Entry;
    alias Row = Entry;
    model \`Entry[]\` { label: string; }
    model \`Row[]\` { count: int32; }
    op read(): \`Entry[]\`;
    op count(): \`Row[]\`;
  `);
  const ir = await compileSpec({ root, entries });
  assert.deepEqual(ir.diagnostics, []);
  for (const [body, codes] of [
    [`    When I call Notes.read() as r\n    Then r is Notes.Item[] = {"label":"a"}`, ['INVALID_OUTCOME']],
    [`    Given a Notes.Item[] [{"value":1}] as source\n    When I call Notes.count() as r\n    Then r is Notes.Row[] = {"count":1}`,
      ['UNKNOWN_TYPE']],
    [`    When I call Notes.count() as r\n    Then r is Notes.Row[] = {"count":1}`, []],
  ] as const) {
    const parsed = parseFeature(feature(body));
    assert.deepEqual(parsed.diagnostics, []);
    assert.deepEqual(simulate(ir, parsed.scenarios[0]).diagnostics.map(item => item.code), codes);
  }
});

test('параметр шаблона в другой области не скрывает конкретный псевдоним', async t => {
  const { root } = await project(t, `alias Item = int32;
    namespace Other { model Box<Item> { value: Item; } }
    op get(): Item;
  `);
  const ir = await compileSpec({ root, entries });
  assert.deepEqual(ir.diagnostics, []);
  assert.equal(ir.typeAliases?.Item, 'int32');
  const parsed = parseFeature(feature('    When I call get() as r\n    Then r is Item = 1'));
  assert.deepEqual(parsed.diagnostics, []);
  assert.deepEqual(simulate(ir, parsed.scenarios[0]).diagnostics, []);
});

test('члены перечислений сохраняют свои имена при разрешении псевдонимов', async t => {
  const { root } = await project(t, `enum Entry { A, \`A[]\` }
    alias Item = Entry.A;
    op read(): Entry.\`A[]\`;
    op single(): Entry.A;
    enum \`Other.Choice\` { \`Row[]\`, Value }
    namespace Other.Choice {
      alias Row = int32;
      alias Value = int32;
    }
    op select(): \`Other.Choice\`.\`Row[]\`;
    op check(): void;
  `);
  const ir = await compileSpec({ root, entries });
  assert.deepEqual(ir.diagnostics, []);
  assert.equal(ir.typeAliases?.['Other.Choice.Row'], 'int32');
  assert.equal(ir.typeAliases?.['Other.Choice.Value'], undefined);
  for (const [body, codes] of [
    ['When I call read() as r\n    Then r is Item[] = "A[]"', ['INVALID_OUTCOME']],
    ['When I call single() as r\n    Then r is Item = "A"', []],
    ['When I call select() as r\n    Then r is Other.Choice.Row[] = "Row[]"', []],
    ['Given a Other.Choice.Value "Value" as v\n    When I call check() as r\n    Then r is void', []],
  ] as const) {
    const parsed = parseFeature(feature('    ' + body));
    assert.deepEqual(parsed.diagnostics, []);
    assert.deepEqual(simulate(ir, parsed.scenarios[0]).diagnostics.map(item => item.code), codes);
  }
});

test('частичный запуск различает доступный псевдоним и фикстуры с заблокированным типом', async t => {
  const { root } = await project(t, `import "@spec-validation/contracts";
    using Spec;
    namespace Notes {
      model Base { count: int32; }
      @invariant(#{path:"self.missing"}) model Child extends Base { label: string; }
      alias Entry = Base;
      alias Broken = Child;
      op open(): void;
    }
  `);
  await writeFile(join(root, 'checks.feature'), `Feature: Notes
  Scenario: Available entry
    Given a Notes.Entry {"count":1} as fixture
    When I call Notes.open() as result
    Then result is void
  Scenario: Blocked type
    Given a Notes.Broken[] [{"count":1,"label":"tag"}] as fixture
    When I call Notes.open() as result
    Then result is void
  Scenario: Blocked subtype
    Given a Notes.Entry {"$type":"Notes.Child","count":1,"label":"tag"} as fixture
    When I call Notes.open() as result
    Then result is void
`);
  const report = await runValidation({ root, stage: 'scenarios' });
  assert.deepEqual(report.scenarios.map(item => item.status), ['passed', 'parsed', 'parsed']);
  const causes = report.partialAnalysis?.blockedScenarios?.map(item => item.causes);
  assert.equal(causes?.length, 2);
  assert.equal(causes[0].length, 1);
  assert.deepEqual(causes[0], causes[1]);
  assert.deepEqual(report.diagnostics.map(item => item.code), ['condition.path']);
});
