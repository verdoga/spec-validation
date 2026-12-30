import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { MultiDirectedGraph } from 'graphology';
import { analyzeBoundaries, runValidation } from '../src/index.mjs';
import type { Operation, Parameter, SourceLocation, Spec, SpecType } from '../src/model.mjs';

const run = promisify(execFile);
const at = (line: number): SourceLocation => ({file: 'main.tsp', line, column: 1});
const field = (name: string, type: string, details: Partial<Parameter> & {source?: SourceLocation} = {}) =>
  ({name, type, optional: false, ...details});
const op = (id: string, parameters: Parameter[]): Operation => ({id, parameters, returns: ['void'], source: at(1)});
const spec = (types: SpecType[], operations: Operation[]): Spec => ({types, operations, rules: []});
const leaf: SpecType = {id: 'Leaf', kind: 'Scalar', base: 'int32', minValue: 1};

test('Рёбра объединения, кортежа и словаря объясняют рост до достижения предела', () => {
  const ir = spec([
    leaf,
    {id: 'Pair', kind: 'Model', properties: [field('left', 'Leaf'), field('right', 'Leaf')]},
    {id: 'Tuple', kind: 'Tuple', elements: ['Leaf', 'Leaf']},
    {id: 'Dictionary', kind: 'Record', properties: [field('fixed', 'Leaf')], element: 'Leaf'},
    {id: 'Choice', kind: 'Union', variants: ['Pair', 'Tuple', 'Pair', 'void', 'Dictionary']},
    {id: 'Choices', kind: 'Array', element: 'Choice'},
  ], [op('save', [field('body', 'Choices'), field('other', 'Choice')])]);
  ir.structural = new MultiDirectedGraph();
  ir.structural.addNode('save::parameters.body', {source: at(12)});
  ir.structural.addNode('save::parameters.other', {source: at(13)});

  const report = analyzeBoundaries(ir);
  const {growth} = report;
  assert.equal(growth.parameterCount, 2);
  assert.equal(growth.sourceCount, 8);
  assert.equal(growth.limitedParameters, 0);
  assert.deepEqual(growth.cuts, []);
  assert.equal(report.reason, 'no-scenarios');
  assert.deepEqual(report.diagnostics, []);
  assert.equal(report.total, 24);
  const unions = growth.sources.filter(row => row.kind === 'Union');
  assert.deepEqual(unions.map(row => [row.operation, row.parameter, row.path, row.type, row.source]), [
    ['save', 'body', 'arg.body[]', 'Choice', at(12)], ['save', 'other', 'arg.other', 'Choice', at(13)],
  ]);
  for (const row of unions) {
    assert.equal(row.variants, 3);
    assert.deepEqual(row.paths, {visited: 6, planned: 6});
    assert.deepEqual(row.branches.map(branch => [branch.suffix, branch.type, branch.paths.planned]), [
      ['<Pair>', 'Pair', 2], ['<Tuple>', 'Tuple', 2], ['<Dictionary>', 'Dictionary', 2],
    ]);
  }
  const firstParam = growth.sources.filter(row => row.parameter === 'body' && row.kind !== 'Union');
  assert.deepEqual(firstParam.map(row => row.branches.map(branch => branch.suffix)), [
    ['.left', '.right'], ['[0]', '[1]'], ['.fixed', '{*}'],
  ]);
});

test('Насыщенный расчёт сохраняет примеры вложенных вкладов и независимую диагностику', () => {
  const layers: SpecType[] = Array.from({length: 16}, (_, i) => ({id: 'Level' + i, kind: 'Model',
    properties: Array.from({length: 16}, (_, j) => field('v' + j, i === 15 ? 'Leaf' : 'Level' + (i + 1), {source: at(i + 10)})),
  }));
  const ir = spec([
    ...layers, leaf,
    {id: 'Tag', kind: 'Scalar', base: 'string', pattern: '^A$'},
    {id: 'Bad', kind: 'Scalar', base: 'Tag', pattern: '^B$', source: at(51)},
  ], [op('read', [field('tree', 'Level0', {source: at(4)}), field('good', 'Leaf'), field('bad', 'Bad')]),
    op('last', [field('tail', 'Leaf')])]);

  for (const strong of [false, true]) {
    const report = analyzeBoundaries(ir, [], {strong}), {growth} = report;
    const capacity = strong ? 262144 : 131072;
    assert.equal(growth.capacity, capacity);
    assert.equal(growth.limitedParameters, 1);
    assert.equal(growth.cutCounts['estimated-capacity'], 16);
    assert.equal(growth.cutCounts.capacity, 0);
    assert.equal(report.reason, 'limit');
    assert.deepEqual(report.diagnostics.map(d => d.code), ['BOUNDARY_EMPTY_DOMAIN', 'BOUNDARIES_LIMIT']);
    assert.deepEqual(report.diagnostics[0].source, at(51));
    assert.match(report.diagnostics[1].message, /read arg.tree.v0.*путей одного параметра/);
    assert.deepEqual(report.points.filter(p => p.position === 'at').map(p => [p.operation, p.path]),
      [['read', 'arg.good'], ['last', 'arg.tail']]);

    const tree = growth.sources.find(row => row.path === 'arg.tree')!;
    assert.deepEqual(tree.source, at(4));
    assert.deepEqual(tree.paths, {visited: 16, planned: Number.MAX_SAFE_INTEGER, saturated: true, incomplete: true});
    assert.equal(tree.variants, 16);
    assert.equal(tree.branches.length, 5);
    assert.ok(tree.branches.every(branch => branch.paths.visited === 1 && branch.paths.saturated && branch.paths.incomplete));
    assert.deepEqual(growth.cuts[0], {operation: 'read', parameter: 'tree', path: 'arg.tree.v0', type: 'Level1',
      kind: 'Model', reason: 'estimated-capacity', depth: 1, count: 16 ** 5, limit: capacity, source: at(10)});
  }
});

test('Исчерпание запаса на цикле показывает место остановки и вклад пропущенной соседней ветви', () => {
  const repeated = Array.from({length: 400}, (_, i) => field('v' + i, 'Other', {source: at(10)}));
  const loops = Array.from({length: 400}, (_, i) => field('next' + i, 'Root', {source: at(20)}));
  const ir = spec([
    leaf,
    {id: 'Root', kind: 'Model', properties: [field('value', 'Leaf'), ...repeated]},
    {id: 'Other', kind: 'Model', properties: loops},
    {id: 'List', kind: 'Model', properties: [field('value', 'Leaf'), field('next', 'List', {source: at(30)})]},
    {id: 'Pair', kind: 'Model', properties: [field('first', 'Root'), field('second', 'Leaf')]},
  ], [op('read', [field('list', 'List'), field('item', 'Pair'), field('standalone', 'Leaf')])]);

  const report = analyzeBoundaries(ir), {growth} = report;
  assert.equal(growth.limitedParameters, 1);
  assert.equal(growth.cutCounts.cycle, growth.capacity);
  assert.equal(growth.cutCounts.capacity, 1);
  assert.equal(growth.cuts[0].reason, 'capacity');
  assert.equal(growth.cuts[0].count, growth.capacity + 1);
  assert.equal(growth.cuts[0].limit, growth.capacity);
  assert.equal(growth.cuts[0].path, 'arg.item.first.v327.next271');
  assert.deepEqual(growth.cuts[0].source, at(20));
  assert.ok(growth.cuts.some(row => row.reason === 'cycle' && row.path === 'arg.list.next' && row.source?.line === 30));
  const pair = growth.sources.find(row => row.path === 'arg.item');
  assert.deepEqual(pair?.paths, {visited: growth.capacity + 1, incomplete: true});
  assert.equal(pair?.variants, 2);
  assert.deepEqual(pair?.branches, [
    {suffix: '.first', type: 'Root', paths: {visited: growth.capacity + 1, incomplete: true}},
    {suffix: '.second', type: 'Leaf', paths: {visited: 0, planned: 1, incomplete: true}},
  ]);
  assert.deepEqual(growth.sources.find(row => row.path === 'arg.list')?.paths, {visited: 2});
  assert.deepEqual(report.diagnostics.map(d => d.code), ['BOUNDARIES_LIMIT']);
  assert.deepEqual(report.points.filter(p => p.position === 'at').map(p => p.path), ['arg.list.value', 'arg.standalone']);
});

test('Отсечка глубины сохраняет расчётный вклад, соседнее поле и координату декларации', () => {
  const ir = spec([
    leaf,
    ...Array.from({length: 34}, (_, i): SpecType => ({id: 'Link' + i, kind: 'Model', properties: [
      field('next', i === 33 ? 'Leaf' : 'Link' + (i + 1), {source: at(10 + i)}),
    ]})),
    {id: 'Input', kind: 'Model', properties: [field('branch', 'Link0'), field('value', 'Leaf')]},
  ], [op('read', [field('input', 'Input')])]);
  const report = analyzeBoundaries(ir), {growth} = report;
  assert.equal(growth.cutCounts.depth, 1);
  assert.equal(growth.depthLimit, 32);
  assert.deepEqual(growth.cuts[0], {operation: 'read', parameter: 'input', path: 'arg.input.branch' + '.next'.repeat(31),
    type: 'Link31', kind: 'Model', reason: 'depth', depth: 32, count: 32, limit: 32, source: at(40)});
  assert.deepEqual(growth.sources[0].branches.map(row => row.paths), [
    {visited: 1, planned: 1, incomplete: true}, {visited: 1, planned: 1},
  ]);
  assert.deepEqual(report.points.filter(row => row.position === 'at').map(row => row.path), ['arg.input.value']);
  assert.match(report.diagnostics[0].message, /глубина больше 32/);
});

test('Выборка детерминирована и сохраняет позиции операций при переиспользовании широкого плана', () => {
  const ir = spec([leaf, {id: 'Payload', kind: 'Model', properties: Array.from({length: 45}, (_, i) => field('p' + i, 'Leaf'))}],
    Array.from({length: 50}, (_, i) => op('save' + i, [field('in' + i, 'Payload', {source: at(i + 1)})])));
  const report = analyzeBoundaries(ir), {growth} = report;
  assert.deepEqual(growth, analyzeBoundaries(ir).growth);
  assert.equal(growth.parameterCount, 50);
  assert.equal(growth.sourceCount, 50);
  assert.equal(growth.sources.length, 32);
  assert.deepEqual(growth.sources.at(-1)?.source, at(32));
  assert.equal(growth.sources.at(-1)?.path, 'arg.in31');
  assert.ok(growth.sources.every(row => row.variants === 45 && row.branches.length === 5));
  assert.equal(report.points.length, 50 * 45 * 3);
  assert.equal(report.points.at(-1)?.path, 'arg.in49.p44');
});

test('Текст обоих CLI и JSON показывают рост в спецификации без сценариев', async t => {
  const root = await mkdtemp(join(tmpdir(), 'boundary-growth-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  await writeFile(join(root, 'main.tsp'), 'namespace App;\n' +
    'model Pair { @minValue(1) left: int32; @minValue(1) right: int32; }\n' +
    'op save(body: Pair): void;\n');
  function cli(file: string, format: string) {
    return run(process.execPath, [fileURLToPath(new URL(file, import.meta.url)),
      '--root', root, '--stage', 'boundaries', '--spec-only', '--format', format]);
  }
  const [contracts, validator, json] = await Promise.all([
    cli('../src/cli.mjs', 'text'), cli('../../validators/validate.mjs', 'text'), cli('../src/cli.mjs', 'json'),
  ]);
  for (const {stdout} of [contracts, validator]) {
    assert.match(stdout, /Рост путей границ — ветвлений 1, остановок 0/);
    assert.match(stdout, /App.save arg.body \(Model App.Pair\) main.tsp:3:\d+ — ветвей 2, пройдено 2/);
  }
  const {growth} = JSON.parse(json.stdout).boundaries;
  assert.equal(growth.sources[0].type, 'App.Pair');
  assert.equal(growth.sources[0].source.line, 3);
});

test('Контрольный пример доставки сохраняет покрытие границ', async () => {
  const root = fileURLToPath(new URL('../examples/dispatch/', import.meta.url));
  const result = await runValidation({root, stage: 'boundaries'});
  const report = result.boundaries;
  assert.ok(report && 'growth' in report);
  assert.equal(report.total, 14);
  assert.equal(report.covered, 8);
  assert.equal(report.growth.limitedParameters, 0);
});
