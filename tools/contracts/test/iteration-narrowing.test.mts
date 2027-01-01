import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { analyzeSpec, compileSpec, parseFeature, simulate, type Spec } from '../src/index.mjs';

async function fixture(t: TestContext, source: string) {
  const root = await mkdtemp(join(tmpdir(), 'spec-iteration-narrowing-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'test.tsp'), 'import "@spec-validation/contracts"; using Spec; namespace App;\n' + source);
  const ir = await compileSpec({ root, entries: ['test.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);
  return ir;
}

const path = (path: string) => ({ path });
const exists = (name: string) => ({ exists: path(name) });
const eq = (name: string, value: string) => ({ eq: [path(name), value] });
const choice = (condition: unknown, yes: unknown, no: unknown = []) => ({ if: [condition, yes, no] });

function check(ir: Spec, operation: string, forEach: unknown, code?: string, missing?: string) {
  const call = ir.rules.find(rule => rule.kind === 'call' && rule.owner === 'App.' + operation &&
    rule.args[0] === 'App.S.save')!;
  const rule = { ...call, args: [call.args[0], call.args[1], { ...call.args[2], forEach }] };
  const { diagnostics } = analyzeSpec({ ...ir, rules: ir.rules.map(current => current === call ? rule : current) });
  assert.deepEqual(diagnostics.map(d => [d.code, d.rule, d.source]), code ? [[code, rule.id, rule.source]] : [],
    JSON.stringify(forEach));
  if (missing) assert.equal(diagnostics[0].message, rule.owner + ' — В forEach недоступен путь ' + missing);
}

test('forEach переносит дискриминатор литерала и строкового члена enum', async t => {
  const ir = await fixture(t, `
    enum S { save }
    enum Kind { Article: "article", Index: "index" }
    model Article { kind: "article"; id: string; }
    model Index { kind: "index"; }
    model EnumArticle { kind: Kind.Article; id: string; }
    model EnumIndex { kind: Kind.Index; }
    model Misc { kind: string; }
    op save(id: string): void;
    const literalKind = #{eq: #[#{path: "item.kind"}, "article"]};
    const enumKind = #{eq: #[#{literal: "article"}, #{path: "node.kind"}]};
    const enumSelection = #{filter: #[#{path: "arg.nodes"}, "node", enumKind]};
    const literalIds = #{map: #[#{filter: #[#{path: "arg.nodes"}, literalKind]}, #{path: "item.id"}]};
    const enumIds = #{map: #[enumSelection, "entry", #{path: "entry.id"}]};
    const enumExpansion = #{flatMap: #[#{path: "arg.nodes"}, "node", #{\`if\`: #[enumKind, #[#{path: "node.id"}], #[]]}]};
    @call(S.save, save, {forEach: typeof literalIds, parameter: save::parameters.id})
    op pickLiteral(nodes: (Article | Index)[]): void;
    @call(S.save, save, {forEach: typeof enumIds, parameter: save::parameters.id})
    op pickEnum(nodes: (EnumArticle | EnumIndex)[], mixed: (EnumArticle | Misc)[]): void;
    @call(S.save, save, {forEach: typeof enumExpansion, parameter: save::parameters.id})
    op expandEnum(nodes: (EnumArticle | EnumIndex)[]): void;`);

  const list = path('arg.nodes'), element = path('item.id');
  const isArticle = eq('item.kind', 'article'), isIndex = eq('item.kind', 'index');
  const project = (predicate: unknown, input = list) => ({ map: [{ filter: [input, predicate] }, element] });
  for (const operation of ['pickLiteral', 'pickEnum', 'expandEnum']) {
    check(ir, operation, project(isArticle));
    check(ir, operation, { flatMap: [list, choice(isArticle, [element])] });
    check(ir, operation, { flatMap: [list, choice(isIndex, [], [element])] });
    check(ir, operation, project(isIndex), 'call.collection', 'arg.nodes.0.id');
    check(ir, operation, project(eq('item.kind', 'unknown')), 'call.collection', 'arg.nodes.0.id');
    check(ir, operation, project({ or: [isArticle, true] }), 'call.collection', 'arg.nodes.0.id');
    check(ir, operation, { map: [list, element] }, 'call.collection', 'arg.nodes.0.id');
    check(ir, operation, { flatMap: [list, choice(isArticle, [], [element])] }, 'call.collection', 'arg.nodes.0.id');
    check(ir, operation, { map: [{ filter: [list, isArticle] }, path('item.typo')] }, 'call.collection', 'arg.nodes.0.typo');
  }
  check(ir, 'pickEnum', project(isArticle, path('arg.mixed')), 'call.collection', 'arg.mixed.0.id');
  const pairs = { cartesian: [list, list] }, firstKind = eq('pair.0.kind', 'article');
  check(ir, 'pickLiteral', { flatMap: [pairs, 'pair', choice(firstKind, [path('pair.0.id')])] });
  check(ir, 'pickLiteral', { flatMap: [pairs, 'pair', choice(firstKind, [path('pair.1.id')])] },
    'call.collection', 'arg.nodes.0.id');
  const filteredPairs = { filter: [pairs, 'pair', firstKind] };
  check(ir, 'pickLiteral', { map: [filteredPairs, 'pair', path('pair.0.id')] });
  check(ir, 'pickLiteral', { map: [filteredPairs, 'pair', path('pair.1.id')] }, 'call.collection', 'arg.nodes.0.id');

  for (const operation of ['pickEnum', 'expandEnum']) {
    const feature = parseFeature(`Feature: Selection
Scenario: Articles
When I call App.${operation}(nodes=[{"kind":"index"},{"kind":"article","id":"a"},{"kind":"article","id":"b"}]${operation === 'pickEnum' ? ',mixed=[]' : ''}) as p
And I call App.save(id="a") as a at p.App.S.save
And I call App.save(id="b") as b at p.App.S.save
Then p is void`);
    assert.deepEqual(feature.diagnostics, []);
    const result = simulate(ir, feature.scenarios[0]);
    assert.deepEqual(result.diagnostics, []);
    assert.equal(result.scenario.hits.calls.length, 2);
  }
});

test('forEach сохраняет проверку наличия полей текущего элемента и вложенного имени', async t => {
  const ir = await fixture(t, `
    enum S { save }
    model Details { id: string; batch?: string; retry?: string; }
    model Row { details?: Details; }
    model Separator { caption: string; }
    op save(id: string): void;
    const checkRow = #{and: #[#{exists: #{path: "row.details.batch"}}, #{exists: #{path: "row.details.retry"}}]};
    const selectIds = #{map: #[
      #{filter: #[#{path: "arg.rows"}, "row", checkRow]},
      "checked",
      #{path: "checked.details.batch"}
    ]};
    const nestedIds = #{flatMap: #[
      #{path: "arg.rows"}, "row",
      #{\`if\`: #[#{exists: #{path: "row.details"}}, #{\`let\`: #["details", #{path: "row.details"},
        #{\`if\`: #[#{and: #[#{exists: #{path: "details.batch"}}, #{exists: #{path: "details.retry"}}]},
          #[#{path: "details.id"}, #{path: "details.batch"}, #{path: "details.retry"}], #[]]}]}, #[]]}
    ]};
    @call(S.save, save, {forEach: typeof selectIds, parameter: save::parameters.id})
    op select(rows: (Row | Separator)[]): void;
    @call(S.save, save, {forEach: typeof nestedIds, parameter: save::parameters.id})
    op nested(rows: (Row | Separator)[]): void;`);

  const rows = path('arg.rows');
  const batch = 'row.details.batch', retry = 'row.details.retry';
  const expand = (condition: unknown, value: unknown) => ({ flatMap: [rows, 'row', choice(condition, [value])] });
  const project = (condition: unknown, value: string) =>
    ({ map: [{ filter: [rows, 'row', condition] }, 'checked', path('checked.details.' + value)] });
  check(ir, 'select', project(exists(batch), 'id'));
  check(ir, 'select', project(exists(batch), 'batch'));
  check(ir, 'select', project({ and: [exists(batch), exists(retry)] }, 'retry'));
  check(ir, 'select', expand(exists('row.details'), path('row.details.id')));
  check(ir, 'select', project(exists(batch), 'retry'), 'call.collection', 'arg.rows.0.details.retry');
  check(ir, 'select', project({ or: [exists(batch), exists(retry)] }, 'batch'), 'call.collection', 'arg.rows.0.details.batch');
  check(ir, 'select', expand(exists('row.details'), path(batch)), 'call.collection', 'arg.rows.0.details.batch');
  check(ir, 'select', expand({ not: exists(batch) }, path(batch)), 'call.collection', 'arg.rows.0.details.batch');
  check(ir, 'select', { flatMap: [
    { cartesian: [rows, rows] }, 'pair', choice(exists('pair.0.details.batch'), [path('pair.1.details.batch')]),
  ] }, 'call.collection', 'arg.rows.0.details.batch');
  const filteredPairs = { filter: [{ cartesian: [rows, rows] }, 'pair', exists('pair.0.details.batch')] };
  check(ir, 'select', { map: [filteredPairs, 'pair', path('pair.0.details.batch')] });
  check(ir, 'select', { map: [filteredPairs, 'pair', path('pair.1.details.batch')] },
    'call.collection', 'arg.rows.0.details.batch');
});

test('forEach проверяет наличие полного пути в вариантах снимка и результата шага', async t => {
  const ir = await fixture(t, `
    enum S { load, save }
    model Bundle { keys: string[]; codes: int32[]; spare?: string[]; }
    model Entry { payload?: Bundle | false; }
    model Label { payload: string; }
    model State { target?: Entry | Label | false; other?: Entry | Label | false; }
    model Loaded { entry: Entry | Label; }
    model Failure { reason: string; }
    op load(): Loaded | Failure;
    op save(id: string): void;
    const previous = #{old: "data.target.payload.keys"};
    const loaded = #{path: "steps.App.S.load.result.entry.payload.keys"};
    const previousKeys = #{\`if\`: #[#{exists: previous}, previous, #[]]};
    const loadedKeys = #{\`if\`: #[#{exists: loaded}, loaded, #[]]};
    @snapshot(State)
    @call(S.save, save, {forEach: typeof previousKeys, parameter: save::parameters.id})
    op resume(opaque: Entry | unknown, dictionary: Entry | Record<{keys: int32[]}>): void;
    @call(S.load, load)
    @call(S.save, save, {forEach: typeof loadedKeys, parameter: save::parameters.id})
    op refresh(): void;`);

  const snapshot = 'old.data.target.payload.', result = 'steps.App.S.load.result.entry.payload.';
  for (const [operation, prefix] of [['resume', snapshot], ['refresh', result]]) {
    const keys = prefix + 'keys', typo = prefix + 'kays', spare = prefix + 'spare', codes = prefix + 'codes';
    check(ir, operation, choice({ absent: path(keys) }, [], path(keys)));
    check(ir, operation, choice({ not: exists(keys) }, [], path(keys)));
    check(ir, operation, choice(exists(codes), path(codes)), 'call.element');
    check(ir, operation, choice(exists(typo), path(typo)), 'call.collection', typo);
    check(ir, operation, choice(exists(keys), path(spare)), 'call.collection', spare);
    check(ir, operation, choice(exists(keys), [], path(keys)), 'call.collection', keys);
    check(ir, operation, path(keys), 'call.collection', keys);
  }
  for (const unchecked of ['old.data.other.payload.keys', 'arg.opaque.payload.keys', 'arg.dictionary.payload.keys']) {
    const condition = unchecked.startsWith('arg.') ? unchecked : snapshot + 'keys';
    check(ir, 'resume', choice(exists(condition), path(unchecked)), 'call.collection', unchecked);
  }
  const { data } = analyzeSpec(ir);
  const origins = data.export().edges.filter(edge => edge.attributes.kind === 'produces').map(edge => edge.source);
  assert.deepEqual(origins, ['App.load::result:App.Loaded']);

  for (const [type, json, ids] of [
    ['App.Loaded', '{"entry":{"payload":{"keys":["a","b"],"codes":[]}}}', ['a', 'b']],
    ['App.Loaded', '{"entry":{"payload":"label"}}', []],
    ['App.Failure', '{"reason":"offline"}', []],
  ]) {
    const feature = parseFeature([
      'Feature: Loading', 'Scenario: Refresh', 'When I call App.refresh() as p',
      'And I call App.load() as loaded at p.App.S.load', `Then loaded is ${type} = ${json}`,
      ...ids.map(id => `When I call App.save(id="${id}") as ${id} at p.App.S.save`), 'Then p is void',
    ].join('\n'));
    assert.deepEqual(feature.diagnostics, []);
    const execution = simulate(ir, feature.scenarios[0]);
    assert.deepEqual(execution.diagnostics, []);
    assert.equal(execution.scenario.hits.calls.length, ids.length + 1);
  }
});

test('forEach учитывает типы всех объявленных вариантов и поля зарегистрированного подтипа', async t => {
  const ir = await fixture(t, `
    enum S { save }
    model Batch { keys: string[]; }
    model Header { label: string; }
    model Section extends Header { title: string; }
    model Ranked extends Section { keys: int32[]; }
    model Divider { caption: string; }
    model Captioned extends Divider { title: string; }
    op save(id: string): void;
    @call(S.save, save, {forEach: "arg.ids", parameter: save::parameters.id})
    op select(ids: string[], safe: Batch | Divider, unsafe: Batch | Header,
      mixed: Batch | Ranked | Divider, registered: Captioned): void;`);

  for (const [argument, code] of [['safe', undefined], ['unsafe', 'call.collection'], ['mixed', 'call.element']]) {
    const keys = 'arg.' + argument + '.keys';
    check(ir, 'select', choice(exists(keys), path(keys)), code, code === 'call.collection' ? keys : undefined);
  }
});
