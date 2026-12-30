import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { analyzeSpec } from '../src/analysis.mjs';
import { compileSpec } from '../src/compiler.mjs';
import { groupConditionDiagnostics } from '../src/diagnostic-groups.mjs';
import { fingerprint, readPrepared, writePrepared } from '../src/prepared-cache.mjs';

const shared = `namespace Shared;
const Sum = #{add: #[1, 2, 3]};
const Compare = #{eq: #[Sum, 6]};
const Predicate = Compare;
alias SumType = {add: [1, 2, 3]};
alias CompareType<T> = {eq: [T, 6]};
alias Defaults = {when: CompareType<SumType>};
alias Options = {...Defaults};
const Body = #{exists: #{path: "row.args.missing"}};
const Missing = #{forAll: #[#{path: "result.rows"}, "row", Body]};
const Found = #{forAll: #[#{path: "result.rows"}, "row", #{exists: #{path: "row.args"}}]};
const Base = #{add: #[1, 2, 3]};
const Valid = #{...Base, add: #[1, 2]};
`;
const main = `import "@spec-validation/contracts";
import "./shared.tsp";
using Shared;
@Spec.ensures(Predicate) op first(): void;
op second(): void;
@@Spec.ensures(second, Shared.Predicate);
enum Site { calculate }
op calculate(): void;
@Spec.call(Site.calculate, calculate, Options) op typedFirst(): void;
@Spec.call(Site.calculate, calculate, Options) op typedSecond(): void;
model Numbers {rows: {args: int32}[];}
model Strings {rows: {args: string}[];}
@Spec.ensures(Missing) op left(): Numbers;
@Spec.ensures(Missing) op middle(): Numbers;
@Spec.ensures(Missing) op right(): Strings;
@Spec.ensures(Found) op known(): Numbers;
@Spec.ensures(#{eq: #[Valid, 3]}) op fixed(): void;
`;

const at = (file: string, line: number, text: string) => {
  const column = (file === 'main.tsp' ? main : shared).split('\n')[line - 1].indexOf(text) + 1;
  assert.ok(column > 0);
  return { file, line, column };
};

test('Ошибки указывают на общий фрагмент и сохраняют исходное применение после загрузки кеша', async t => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'spec-condition-origin-')));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, 'project'), file = join(parent, 'condition.cache'), entries = ['main.tsp'];
  await mkdir(root);
  await writeFile(join(root, 'main.tsp'), main);
  await writeFile(join(root, 'shared.tsp'), shared);
  const ir = await compileSpec({ root, entries, prepare: file });
  assert.deepEqual(ir.diagnostics, []);
  const analysis = analyzeSpec(ir);
  const arity = analysis.diagnostics.filter(d => d.code === 'condition.arity');
  assert.equal(arity.length, 4);
  const constant = at('shared.tsp', 2, '#{add'), alias = at('shared.tsp', 5, '{add');
  assert.deepEqual(arity.map(d => d.conditionOrigin?.definition), [constant, constant, alias, alias]);
  assert.deepEqual(arity[0].conditionOrigin, {
    definition: constant, use: at('main.tsp', 4, '@'), expressionPath: '$.eq[0]', references: [
      at('main.tsp', 4, 'Predicate'), at('shared.tsp', 4, 'Compare'), at('shared.tsp', 3, 'Sum'),
    ],
  });
  assert.deepEqual(arity[1].conditionOrigin?.references[0], at('main.tsp', 6, 'Shared.Predicate'));
  assert.deepEqual(arity[2].conditionOrigin?.references, [
    at('main.tsp', 9, 'Options'), at('shared.tsp', 8, 'Defaults'), at('shared.tsp', 7, 'CompareType<'),
    at('shared.tsp', 6, 'T,'), at('shared.tsp', 7, 'SumType'),
  ]);
  for (const diagnostic of arity) assert.deepEqual(diagnostic.source, diagnostic.conditionOrigin?.use);
  assert.equal(ir.conditionSources?.filter(s => s.source.file === constant.file && s.source.line === constant.line &&
    s.source.column === constant.column).length, 1);

  const paths = analysis.diagnostics.filter(d => d.code === 'condition.path');
  assert.deepEqual(paths.map(d => d.owner), ['left', 'middle', 'right']);
  assert.ok(paths.every(d => d.conditionPath?.path === 'result.rows.0.args.missing' &&
    d.conditionPath.selector === 'result.rows.*.args.missing'));
  assert.deepEqual(paths.map(d => d.conditionOrigin?.definition), Array(3).fill(at('shared.tsp', 9, '#{path')));
  assert.ok(paths[0].conditionPath?.context);
  assert.equal(paths[0].conditionPath?.context, paths[1].conditionPath?.context);
  assert.notEqual(paths[1].conditionPath?.context, paths[2].conditionPath?.context);
  assert.deepEqual(groupConditionDiagnostics([...arity, ...paths]), [
    { definition: constant, diagnosticIndices: [0, 1] },
    { definition: alias, diagnosticIndices: [2, 3] },
    { definition: paths[0].conditionOrigin.definition, diagnosticIndices: [4, 5] },
    { definition: paths[2].conditionOrigin.definition, diagnosticIndices: [6] },
  ]);

  await writePrepared(file, { root, entries, fingerprint: await fingerprint(root, entries), ir, analysis });
  const restored = await readPrepared(file, { root, entries, graphs: [] });
  assert.deepEqual(restored.ir.conditionSources, ir.conditionSources);
  assert.deepEqual(restored.analysis.diagnostics, analysis.diagnostics);
  assert.deepEqual(analyzeSpec(restored.ir).diagnostics, analysis.diagnostics);
});

test('Одинаковые координаты и текст не объединяют разные пути или неизвестный контекст', () => {
  const definition = { file: 'shared.tsp', line: 1, column: 7 };
  const base = {
    code: 'condition.path', severity: 'error', message: 'Неизвестный путь',
    conditionOrigin: { definition, use: definition, expressionPath: '$', references: [] },
    conditionPath: { path: 'result.rows.0', selector: 'result.rows.*', context: 'A' },
  };
  const changed = (conditionPath: Partial<typeof base.conditionPath>) => ({
    ...base, conditionPath: { ...base.conditionPath, ...conditionPath },
  });
  const noContext = changed({ context: undefined });
  assert.deepEqual(groupConditionDiagnostics([
    base, { ...base, conditionOrigin: { ...base.conditionOrigin, expressionPath: '$.and[1]' } },
    changed({ path: 'result.rows.1' }), changed({ selector: 'result.rows.0' }), changed({ context: 'B' }),
    noContext, noContext,
  ]).map(item => item.diagnosticIndices), [[0, 1], [2], [3], [4], [5], [6]]);
});

test('Раскрытие spread ведёт к определению оператора с учётом переопределения', async t => {
  const root = await mkdtemp(join(tmpdir(), 'spec-condition-spread-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.tsp'), `import "@spec-validation/contracts";
const Bad = #{add: #[1, 2, 3]};
const WrapOne = #{...Bad};
const WrapTwo = #{...Bad};
const Replacement = #{add: #[4, 5, 6]};
const Override = #{...WrapTwo, ...Replacement};
const Local = #{...Bad, add: #[7, 8, 9]};
const Fixed = #{...Bad, add: #[1, 2]};
const Shape = #{...Bad, sub: #[1, 2]};
@Spec.ensures(#{eq: #[WrapOne, 6]}) op first(): void;
@Spec.ensures(#{eq: #[WrapTwo, 6]}) op second(): void;
@Spec.ensures(#{eq: #[Override, 15]}) op third(): void;
@Spec.ensures(#{eq: #[Local, 24]}) op fourth(): void;
@Spec.ensures(#{eq: #[Fixed, 3]}) op known(): void;
@Spec.ensures(#{eq: #[Shape, 0]}) op shape(): void;
`);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  const { diagnostics } = analyzeSpec(ir);
  const arity = diagnostics.filter(d => d.code === 'condition.arity');
  assert.deepEqual(arity.map(d => [d.owner, d.conditionOrigin?.definition.line, d.conditionOrigin?.definition.column]), [
    ['first', 2, 13], ['second', 2, 13], ['third', 5, 21], ['fourth', 7, 15],
  ]);
  assert.deepEqual(arity.map(d => d.conditionOrigin?.references.map(({ line }) => line)), [
    [10, 3], [11, 4], [12, 6], [13],
  ]);
  const shape = diagnostics.filter(d => d.code === 'condition.shape');
  assert.deepEqual(shape.map(d => [d.owner, d.conditionOrigin?.definition.line]), [['shape', 9]]);
});
