import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { compileSpec, InputError, parseFeature, runScenarios, runValidation, simulate } from '../src/index.mjs';
import { traceCalls } from '../src/trace.mjs';

const spec = `import "@spec-validation/contracts";
using Spec;
@invariant(#{gt: #[#{path:"self.count"}, 0]})
model Item { @maxLength(10) label: string; count: int32; }
model Batch { items: Item[]; }
@requires(#{gt: #[#{path:"arg.count"}, 1]})
op process(count: int32): void;
`;
const given = '    Given a Batch from fixture batch as input';
const call = '    When I call process(count=$input.items.0.count) as result\n    Then result is void\n';
const feature = (step = given) => 'Feature: Processing\n  Scenario: A batch\n' + step + '\n' + call;
const fixture = '{"items":[{"label":"$literal","count":2}]}';

async function folder(t: TestContext, model = spec) {
  const root = await mkdtemp(join(tmpdir(), 'contracts-named-fixtures-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.tsp'), model);
  return root;
}

test('Оба языка словаря, тип с пробелами, литерал со словами from fixture и отказ прямой симуляции', async t => {
  const en = parseFeature(feature('    Given a (Batch | string)[] from fixture batch-1 as input'), 'processing.feature');
  assert.deepEqual(en.diagnostics, []);
  assert.deepEqual(en.scenarios[0].steps[0], {
    action: 'given', type: '(Batch | string)[]', value: undefined, alias: 'input', fixture: { name: 'batch-1' },
    source: { file: 'processing.feature', line: 3, column: 5 },
  });
  const ru = parseFeature(`# language: ru
Функция: Партии
  Сценарий: Выполнение
    Дано значение Batch из фикстуры Партия-1 как вход
    Когда вызываю process(count=$вход.items.0.count) как результат
    Тогда результат имеет тип void
`);
  assert.deepEqual(ru.diagnostics, []);
  assert.deepEqual(ru.scenarios[0].steps[0].fixture, { name: 'Партия-1' });
  const literal = parseFeature(feature('    Given a string "text from fixture batch" as input'));
  assert.deepEqual(literal.diagnostics, []);
  assert.equal(literal.scenarios[0].steps[0].value, 'text from fixture batch');
  for (const name of ['constructor', '__proto__', 'prototype', '../data', '$input']) {
    assert.equal(parseFeature(feature(given.replace('fixture batch', 'fixture ' + name))).diagnostics[0].code, 'GHERKIN_STEP');
  }
  const root = await folder(t);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  const unresolved = simulate(ir, ru.scenarios[0]).diagnostics[0];
  assert.equal(unresolved.code, 'UNKNOWN_FIXTURE');
  assert.match(unresolved.message, /Партия-1.*runScenarios/u);
  assert.equal(unresolved.source.line, 4);
});

test('Один файл читается один раз на запуск, а привязки и их происхождение независимы', async t => {
  const root = await folder(t), fixtureRoot = await folder(t);
  await writeFile(join(root, 'a.feature'), feature());
  await writeFile(join(root, 'b.feature'), feature(given.replace('fixture batch', 'fixture Ещё').replace('as input', 'as second'))
    .replace('$input.', '$second.'));
  const file = join(fixtureRoot, 'data.json');
  await writeFile(file, fixture);
  await symlink('data.json', join(fixtureRoot, 'alias.json'));
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  const options = { root, fixtureRoot, fixtures: { batch: 'data.json', Ещё: 'alias.json' }, features: ['a.feature', 'b.feature'] };
  const run = await runScenarios(ir, options, item => {
    if (item.source.file === 'a.feature') {
      const step = item.steps[0];
      assert.equal(step.action, 'given');
      const value = step.value as { items: { count: number }[] };
      assert.equal(Reflect.set(value, 'items', []), false);
      assert.throws(() => value.items.pop(), TypeError);
      assert.equal(Reflect.set(value.items[0], 'count', 0), false);
      writeFileSync(file, 'invalid');
    }
    return true;
  });
  assert.deepEqual(run.diagnostics, []);
  assert.deepEqual(run.scenarios.map(s => s.status), ['passed', 'passed']);
  const [first, second] = run.scenarios;
  assert.notEqual(first.steps[0], second.steps[0]);
  assert.equal(first.steps[0].value, second.steps[0].value);
  assert.deepEqual(first.steps[0].fixture, { name: 'batch', file: 'data.json' });
  assert.deepEqual(second.steps[0].fixture, { name: 'Ещё', file: 'alias.json' });
  const edges = run.graph.edges().filter(edge => run.graph.getEdgeAttribute(edge, 'kind') === 'dataFlow');
  assert.deepEqual(edges.map(edge => run.graph.source(edge)).sort(), ['a.feature:2/input', 'b.feature:2/second']);
  assert.equal(traceCalls(ir, second)[0].arg.count, 2);
  assert.equal((await runScenarios(ir, options)).diagnostics[0].code, 'FIXTURE_JSON');
});

test('Большой массив хранится один раз для 70 шагов, подмена шага действует локально', async t => {
  const root = await folder(t);
  const count = 70, length = 100_000;
  const body = Array.from({ length: count }, (_, i) => `  Scenario: Batch ${i}
    Given a int32[] from fixture batch as input${i}
    When I call process(count=$input${i}.2) as result
    Then result is void
`).join('');
  await writeFile(join(root, 'large.feature'), 'Feature: Batches\n' + body);
  await writeFile(join(root, 'data.json'), JSON.stringify(Array.from({ length }, (_, i) => i)));
  const replacement: number[] = [];
  let original: unknown;
  const run = await runScenarios(null, { root, features: ['large.feature'], fixtures: { batch: 'data.json' } }, item => {
    if (item.name === 'Batch 0') {
      const step = item.steps[0];
      assert.ok(step.action === 'given' && step.fixture);
      original = step.value;
      step.value = replacement;
      step.fixture.name = 'changed';
    }
    return true;
  });
  assert.deepEqual(run.diagnostics, []);
  const steps = run.scenarios.map(item => item.steps[0]);
  assert.equal(new Set(steps).size, count);
  assert.ok(Array.isArray(original) && Object.isFrozen(original));
  assert.equal(original.length, length);
  assert.equal(original.at(-1), length - 1);
  for (const [i, step] of steps.entries()) {
    assert.ok(step.action === 'given' && step.fixture);
    assert.equal(step.alias, `input${i}`);
    assert.ok(step.value === (i === 0 ? replacement : original));
    assert.equal(step.fixture.name, i === 0 ? 'changed' : 'batch');
  }
});

test('Два псевдонима из общего файла имеют разное происхождение даже при передаче равных объектов', async t => {
  const root = await folder(t, `import "@spec-validation/contracts";
using Spec;
@requires(#{sameOrigin: #[#{path:"arg.source"}, #{path:"arg.value"}]})
op verify(source: unknown, value: unknown): void;
`);
  await writeFile(join(root, 'data.json'), fixture);
  await symlink('data.json', join(root, 'alias.json'));
  const scenario = (name: string, fixtureName: string, value: string) => `  Scenario: ${name}
    Given a unknown from fixture batch as first
    And a unknown from fixture ${fixtureName} as second
    When I call verify(source=$first,value=$${value}) as result
    Then result is void
`;
  await writeFile(join(root, 'origins.feature'), 'Feature: Origins\n' +
    scenario('Same alias', 'batch', 'first') + scenario('Other alias', 'batch', 'second') +
    scenario('Other fixture name', 'alias', 'second'));
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  const run = await runScenarios(ir, { root, features: ['origins.feature'], fixtures: { batch: 'data.json', alias: 'alias.json' } });
  assert.deepEqual(run.scenarios.map(s => s.status), ['passed', 'invalid', 'invalid']);
  for (const item of run.scenarios) assert.equal(item.steps[0].value, item.steps[1].value);
  assert.deepEqual(run.diagnostics.map(d => [d.code, d.scenario, d.source?.line]), [
    ['PRECONDITION_FAILED', run.scenarios[1].id, 10],
    ['PRECONDITION_FAILED', run.scenarios[2].id, 15],
  ]);
});

test('Проверяются JSON, размер в байтах и граница каталога, диагностика относится к шагу', async t => {
  const root = await folder(t), outside = await folder(t);
  await writeFile(join(root, 'processing.feature'), feature());
  await mkdir(join(root, 'directory.json'));
  await writeFile(join(outside, 'data.json'), fixture);
  await symlink(outside, join(root, 'outside'));
  await symlink(join(outside, 'data.json'), join(root, 'escape.json'));
  const options = { root, features: ['processing.feature'] };
  for (const [file, code, reason] of [
    [undefined, 'UNKNOWN_FIXTURE', /Имя не задано/u],
    ['missing.json', 'FIXTURE_FILE', /ENOENT/u],
    ['directory.json', 'FIXTURE_FILE', /обычный файл/u],
    ['../escape.json', 'FIXTURE_FILE', /относительный путь/u],
    [join(root, 'data.json'), 'FIXTURE_FILE', /относительный путь/u],
    ['C:\\data.json', 'FIXTURE_FILE', /относительный путь/u],
    ['escape.json', 'FIXTURE_FILE', /внутри каталога/u],
    ['outside/data.json', 'FIXTURE_FILE', /внутри каталога/u],
  ] as const) {
    const run = await runScenarios(null, { ...options, fixtures: file ? { batch: file } : undefined });
    const [diagnostic] = run.diagnostics;
    assert.equal(run.scenarios[0].status, 'invalid');
    assert.deepEqual([diagnostic.code, diagnostic.path], [code, '$']);
    assert.deepEqual(diagnostic.source, { file: 'processing.feature', line: 3, column: 5 });
    assert.deepEqual(diagnostic.fixture, file ? { name: 'batch', file } : { name: 'batch' });
    assert.match(diagnostic.message, reason);
  }
  for (const [text, path, reason] of [
    ['{"items":[{"label":"a","l\\u0061bel":"b","count":2}]}', '$.items[0].label', /Повтор ключа/u],
    ['{"items":[{"label":"a","count":9007199254740993}]}', '$.items[0].count', /точного диапазона/u],
    ['{"items":[{"constructor":1}]}', '$.items[0].constructor', /Запрещённое имя/u],
    ['{"items":[{"label":$another}]}', '$', /JSON/u],
    ['['.repeat(65) + '0' + ']'.repeat(65), undefined, /Глубина JSON/u],
    ['[' + '0,'.repeat(500_000) + '0]', '$[500000]', /Слишком много/u],
  ] as const) {
    await writeFile(join(root, 'data.json'), text);
    const [diagnostic] = (await runScenarios(null, { ...options, fixtures: { batch: 'data.json' } })).diagnostics;
    assert.equal(diagnostic.code, 'FIXTURE_JSON');
    if (path !== undefined) assert.equal(diagnostic.path, path);
    assert.match(diagnostic.message, reason);
  }
  await writeFile(join(root, 'large.json'), '"' + 'я'.repeat(2 * 1024 * 1024) + '"');
  const [limit] = (await runScenarios(null, { ...options, fixtures: { batch: 'large.json' } })).diagnostics;
  assert.equal(limit.code, 'FIXTURE_FILE');
  assert.match(limit.message, /превышает 4 МиБ/u);
});

test('Файл и путь значения дополняют диагностику типов, ограничений и инвариантов', async t => {
  const root = await folder(t);
  await mkdir(join(root, 'fixtures'));
  await writeFile(join(root, 'processing.feature'), feature());
  const options = { root, fixtureRoot: 'fixtures', fixtures: { batch: './data.json' }, stage: 'scenarios' };
  for (const [value, code, field] of [
    [fixture.replace('"count":2', '"count":"2"'), 'TYPE_MISMATCH', 'count'],
    [fixture.replace('$literal', 'очень длинно'), 'TYPE_MISMATCH', 'label'],
    [fixture.replace('"count":2', '"count":0'), 'INVARIANT_FAILED', ''],
  ]) {
    await writeFile(join(root, 'fixtures', 'data.json'), value);
    const report = await runValidation(options);
    const diagnostic = report.diagnostics.find(item => item.code === code)!;
    assert.equal(report.ok, false);
    assert.equal(report.scenarios[0].status, 'invalid');
    assert.equal(diagnostic.path, 'input.items[0]' + (field ? '.' + field : ''));
    assert.deepEqual(diagnostic.fixture, { name: 'batch', file: './data.json' });
    assert.deepEqual(diagnostic.source, { file: 'processing.feature', line: 3, column: 5 });
    assert.match(diagnostic.message, /data\.json.*input\.items\[0\]/u);
    if (field === 'label') assert.match(diagnostic.message, /maxLength=10/u);
    if (code === 'INVARIANT_FAILED') assert.match(diagnostic.rule!, /^Item@/u);
  }
});

test('Частичная проверка распознаёт подтип, указанный в файле фикстуры', async t => {
  const root = await folder(t, `import "@spec-validation/contracts";
using Spec;
model Base { count: int32; }
@invariant(#{path:"self.missing"}) model Child extends Base { tag: string; }
@requires(true) op finish(): void;
`);
  await writeFile(join(root, 'data.json'), '{"$type":"Child","count":2,"tag":"ok"}');
  await writeFile(join(root, 'processing.feature'), `Feature: Processing
  Scenario: Standalone
    When I call finish() as result
    Then result is void
  Scenario: Fixture
    Given a Base from fixture base as input
    When I call finish() as result
    Then result is void
`);
  const report = await runValidation({ root, stage: 'scenarios', fixtures: { base: 'data.json' } });
  assert.deepEqual(report.scenarios.map(s => s.status), ['passed', 'parsed']);
  assert.equal(report.partialAnalysis?.blockedScenarios?.[0].id, report.scenarios[1].id);
  const [path] = report.partialAnalysis!.blockedScenarioPaths!;
  assert.equal(path.kind, 'dependency');
  assert.deepEqual(path.step?.target, { kind: 'type', id: 'Child' });
  assert.deepEqual(path.step?.source, { file: 'processing.feature', line: 6, column: 5 });
  assert.equal(path.diagnostic.code, 'condition.path');
  assert.deepEqual(report.diagnostics.map(d => d.code), ['condition.path']);
});

test('Именованная фикстура выводит подтип по дискриминатору, указывает путь ошибки и учитывает блокировку', async t => {
  const model = `import "@spec-validation/contracts";
using Spec;
model Base { kind: string; @minLength(2) code: string; }
@invariant(#{ne: #[#{path:"self.tag"}, "reserved"]})
model Child extends Base { kind: "saved"; code: string; tag: string; }
model Batch { items: Base[]; }
@requires(true) op finish(tag: string): void;
`;
  const root = await folder(t, model);
  await writeFile(join(root, 'processing.feature'), `Feature: Processing
  Scenario: Standalone
    When I call finish(tag="direct") as result
    Then result is void
  Scenario: Fixture
    Given a Batch from fixture batch as input
    When I call finish(tag=$input.items.0.tag) as result
    Then result is void
`);
  const file = join(root, 'data.json');
  const data = '{"items":[{"tag":"draft","kind":"saved","code":"ref"}]}';
  const options = { root, stage: 'scenarios', fixtures: { batch: 'data.json' } } as const;
  await writeFile(file, data);
  const accepted = await runValidation(options);
  assert.deepEqual(accepted.scenarios.map(item => item.status), ['passed', 'passed']);
  assert.deepEqual(accepted.diagnostics, []);

  await writeFile(file, data.replace('"ref"', '"x"'));
  const invalid = await runValidation(options);
  assert.equal(invalid.scenarios[1].status, 'invalid');
  const diagnostic = invalid.diagnostics.find(item => item.code === 'TYPE_MISMATCH')!;
  assert.equal(diagnostic.path, 'input.items[0].code');
  assert.deepEqual(diagnostic.fixture, { name: 'batch', file: 'data.json' });
  assert.match(diagnostic.message, /minLength=2/u);

  await writeFile(file, data);
  await writeFile(join(root, 'main.tsp'), model.replace('self.tag', 'self.missing'));
  const blocked = await runValidation(options);
  assert.deepEqual(blocked.scenarios.map(item => item.status), ['passed', 'parsed']);
  assert.equal(blocked.partialAnalysis?.blockedScenarios?.[0].id, blocked.scenarios[1].id);
  assert.deepEqual(blocked.diagnostics.map(item => item.code), ['condition.path']);
});

test('Повтор и мутационный анализ получают загруженное значение, кеш модели перечитывает файл', async t => {
  const root = await folder(t);
  const file = join(root, 'data.json'), cache = join(root, 'model.cache');
  const options = { root, fixtures: { batch: 'data.json' } };
  await writeFile(join(root, 'processing.feature'), feature(given + '\n' + given.replace('as input', 'as copy')));
  await writeFile(file, fixture);
  const prepared = await runValidation({ ...options, prepare: cache });
  assert.equal(prepared.ok, true);
  assert.equal(prepared.cache?.status, 'created');
  const report = await runValidation({ ...options, prepared: cache, stage: 'mutations', mutationKinds: ['invertCondition'],
    timeouts: { scenarios: 30 } });
  assert.equal(report.scenarios[0].status, 'passed');
  const [first, second] = report.scenarios[0].steps;
  assert.ok(first.action === 'given' && second.action === 'given');
  assert.equal(first.value, second.value);
  const value = first.value as { items: { count: number }[] };
  assert.ok(Object.isFrozen(value) && Object.isFrozen(value.items) && Object.isFrozen(value.items[0]));
  assert.equal(report.mutations.status, 'evaluated');
  assert.ok(report.mutations.detected > 0);
  await writeFile(file, fixture.replace('"count":2', '"count":1'));
  const replay = await runValidation({ ...options, prepared: cache, stage: 'scenarios' });
  assert.equal(replay.cache?.status, 'reused');
  assert.equal(replay.scenarios[0].status, 'invalid');
  assert.equal(replay.diagnostics.some(diagnostic => diagnostic.code === 'PRECONDITION_FAILED'), true);
});

test('Параметр fixtures отклоняет унаследованные имена, геттеры и зарезервированные ключи', async t => {
  const root = await folder(t);
  for (const fixtures of [Object.create({ inherited: 'data.json' }), JSON.parse('{"__proto__":"data.json"}'),
    { 'bad/name': 'data.json' }, { batch: 1 }, { get batch() { assert.fail('геттер не вызывается'); } }]) {
    await assert.rejects(runValidation({ root, stage: 'check', fixtures, timeouts: { check: 10 } }), InputError);
  }
});
