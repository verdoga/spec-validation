import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { compileSpec } from '../src/compiler.mjs';
import { analyzeInputUsage, type InputUsageReport } from '../src/input-usage.mjs';
import type { Operation, Rule, Spec, SpecType } from '../src/model.mjs';

const source = { file: 'main.tsp', line: 3, column: 1 };
const field = (name: string, type = 'string') => ({ name, type, optional: false });
const object = (id: string, names: string[], base?: string): SpecType =>
  ({ id, kind: 'Model', properties: names.map(name => field(name)), source, base });
const op = (id: string, input = 'Input'): Operation =>
  ({ id, parameters: [field('data', input)], returns: ['void'], source });
const rule = (kind: string, args: unknown[], owner = 'save', id = kind): Rule => ({ id, owner, kind, args, source });
const path = (value: string) => ({ path: value });
const spec = (operations: Operation[], types: SpecType[], rules: Rule[]): Spec =>
  ({ operations, types, rules, operationAliases: {}, diagnostics: [], formalizationExceptions: [] });

function input(report: InputUsageReport, operation = 'save') {
  return report.operations.find(item => item.operation === operation)!.parameters[0];
}

function status(report: InputUsageReport, path: string, operation = 'save') {
  return input(report, operation).paths.find(item => item.path === path)?.status;
}

test('TypeSpec передаёт вложенное поле наследника и сохраняет источник inputFlow', async t => {
  const root = await mkdtemp(join(tmpdir(), 'input-usage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.tsp'), `import "@spec-validation/contracts";
    using Spec;
    namespace Usage;
    model Base { id: string; memo: string; }
    model Entry extends Base { extra: string; }
    model Request { entry: Entry; trace: string; }
    enum Site { write }
    op write(id: string): void;
    @call(Site.write, write)
    @inputFlow(save::parameters.data, Site.write, write::parameters.id, {field: "entry.id"})
    op save(data: Request): void;`);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  const result = analyzeInputUsage(ir);
  assert.equal(status(result, 'arg.data.entry.id', 'Usage.save'), 'used');
  assert.equal(status(result, 'arg.data.entry.memo', 'Usage.save'), 'candidate');
  assert.equal(status(result, 'arg.data.entry.extra', 'Usage.save'), 'candidate');
  const declaration = input(result, 'Usage.save').paths.find(item => item.path === 'arg.data.entry.id');
  assert.equal(declaration?.evidence?.kind, 'inputFlow');
  assert.equal(declaration?.evidence?.source.file, 'main.tsp');
  assert.equal(declaration?.source?.file, 'main.tsp');
  assert.equal(status(result, 'arg.id', 'Usage.write'), 'insufficient');
});

test('let и несколько вызовов define сохраняют адреса вложенных параметров', () => {
  const data: SpecType = { id: 'Input', kind: 'Model', properties: [field('draft', 'Edit'), field('published', 'Edit')] };
  const check = { define: [{ name: 'nonempty', params: ['edit'], body: { let: [
    'value', path('edit.details'), { ne: [path('value.label'), ''] },
  ] } }, { let: ['currentEdit', path('arg.data.draft'), { and: [
    { call: ['nonempty', path('currentEdit')] },
    { call: ['nonempty', path('arg.data.published')] },
    { ne: [{ literal: { path: 'arg.data.draft.receipt' } }, { literal: {} }] },
    { define: [{ name: 'unused', params: [], body: path('arg.data.published.receipt') }, true] },
  ] }] }] };
  const types = [data, { id: 'Edit', kind: 'Model', properties: [field('details', 'Details'), field('receipt')] } satisfies SpecType,
    object('Details', ['label', 'note'])];
  const result = analyzeInputUsage(spec([op('save')], types, [rule('requires', [check])]));
  for (const branch of ['draft', 'published']) {
    const base = 'arg.data.' + branch;
    assert.equal(status(result, base + '.details.label'), 'used');
    assert.equal(status(result, base + '.details.note'), 'candidate');
    assert.equal(status(result, base + '.receipt'), 'candidate');
  }
  assert.match(input(result).paths.find(item => item.path.endsWith('.label'))?.evidence?.expressionPath ?? '', /define.*let/);
});

test('передача объекта целиком и вычисляемый ключ не дают кандидатов под выбранным адресом', () => {
  const operations = [op('save'), op('sink', 'Nested'), op('opaque')];
  const type: SpecType = { id: 'Input', kind: 'Model', properties: [field('whole', 'Nested'), field('chosen', 'Nested'),
    field('selector'), field('unmentioned')] };
  const rules = [rule('call', ['Step.sink', 'sink']),
    rule('inputFlow', ['save::parameters.data', 'Step.sink', 'sink::parameters.data', { field: 'whole' }]),
    rule('requires', [{ ne: [{ get: [path('arg.data.chosen'), path('arg.data.selector')] }, null] }])];
  const result = analyzeInputUsage(spec(operations, [type, object('Nested', ['a', 'b'])], rules));
  assert.equal(status(result, 'arg.data.whole'), 'whole');
  assert.equal(status(result, 'arg.data.chosen'), 'dynamic');
  assert.equal(status(result, 'arg.data.selector'), 'used');
  assert.equal(status(result, 'arg.data.unmentioned'), 'candidate');
  assert.equal(status(result, 'arg.data.whole.a'), undefined);
  assert.equal(status(result, 'arg.data.chosen.a'), undefined);
  assert.equal(status(result, 'arg.data.unmentioned', 'opaque'), 'insufficient');
});

test('массивы учитывают квантор, явный индекс и передачу каждого элемента', () => {
  const inputType: SpecType = { id: 'Input', kind: 'Model', properties: [field('rows', 'Rows'), field('outgoing', 'Rows')] };
  const types: SpecType[] = [inputType, { id: 'Rows', kind: 'Array', element: 'Row' }, object('Row', ['id', 'first', 'note'])];
  const result = analyzeInputUsage(spec([op('save'), op('sink', 'Row')], types, [
    rule('requires', [{ and: [
      { forAll: [path('arg.data.rows'), 'row', { exists: path('row.id') }] },
      { exists: path('arg.data.rows.0.first') },
    ] }]),
    rule('call', ['Step.sink', 'sink', { count: 2 }]),
    rule('inputFlow', ['save::parameters.data', 'Step.sink', 'sink::parameters.data', { field: 'outgoing', each: true }]),
  ]));
  assert.equal(status(result, 'arg.data.rows.*.id'), 'used');
  assert.equal(status(result, 'arg.data.rows.*.first'), 'used');
  assert.equal(status(result, 'arg.data.rows.0.first'), 'used');
  assert.equal(status(result, 'arg.data.rows.*.note'), 'candidate');
  assert.equal(status(result, 'arg.data.outgoing.*'), 'whole');
  assert.equal(status(result, 'arg.data.outgoing.*.note'), undefined);
});

test('пути снимка, плана, дочернего шага и инварианта разрешаются по своим владельцам', () => {
  const data: SpecType = { id: 'Input', kind: 'Model', properties: [field('key'), field('plan', 'Rows'), field('state', 'Body')] };
  const types: SpecType[] = [data, { id: 'Rows', kind: 'Array', element: 'Body' }, object('Body', ['id', 'note'])];
  const child = op('step', 'Body'), parent = op('save');
  const inv = { ...rule('invariant', [{ exists: path('self.id') }], 'Body'), subject: { kind: 'Model', type: 'Body' } as const };
  const result = analyzeInputUsage(spec([parent, child], types, [
    rule('call', ['Place.S.step', 'step', { sequence: 'arg.data.plan', key: 'step' }]),
    rule('stateFlow', [{ mode: 'close', value: 'arg.data.state.note', key: ['arg.data.key'], state: 'old.data.cell' }]),
    rule('ensures', [{ exists: path('steps.Place.S.step.arg.data.note') }]), inv,
  ]));
  assert.equal(status(result, 'arg.data.plan'), 'whole');
  assert.equal(status(result, 'arg.data.key'), 'used');
  assert.equal(status(result, 'arg.data.state.note'), 'used');
  assert.equal(status(result, 'arg.data.state.id'), 'used');
  assert.equal(status(result, 'arg.data.id', 'step'), 'used');
  assert.equal(status(result, 'arg.data.note', 'step'), 'candidate');
  assert.equal(input(result, 'step').external?.find(item => item.path === 'arg.data.note')?.status, 'used');
});

test('наблюдение всего аргумента родителем сохраняет локальных кандидатов дочерней операции', () => {
  const types = [object('Input', ['known', 'spare'])];
  const result = analyzeInputUsage(spec([op('save'), op('child')], types, [
    rule('call', ['Site.child', 'child']),
    rule('ensures', [{ eq: [path('steps.Site.child.arg.data'), path('arg.data')] }]),
    rule('requires', [{ exists: path('arg.data.known') }], 'child'),
  ]));
  assert.equal(status(result, 'arg.data', 'save'), 'whole');
  assert.equal(status(result, 'arg.data.known', 'child'), 'used');
  assert.equal(status(result, 'arg.data.spare', 'child'), 'candidate');
  assert.equal(input(result, 'child').external?.find(item => item.path === 'arg.data')?.status, 'whole');
});

test('неверные адреса, непрозрачные объединения и рекурсия выражения не создают ложных кандидатов', () => {
  const ops = [op('save'), op('union', 'Choice'), op('recursive')];
  const expr = { define: [{ name: 'f', params: ['value'], body: { call: ['f', path('value')] } },
    { call: ['f', path('arg.data')] }] };
  const result = analyzeInputUsage(spec(ops, [object('Input', ['known', 'tooEarly']), object('Other', ['other']),
    { id: 'Choice', kind: 'Union', variants: ['Input', 'Other'] }], [
    rule('requires', [{ and: [{ exists: path('arg.data.known') }, { exists: path('arg.data.typo') }] }]),
    rule('requires', [{ exists: path('arg.data.known') }], 'union', 'union-rule'),
    rule('requires', [expr], 'recursive', 'recursive-rule'),
  ]));
  assert.equal(status(result, 'arg.data.known'), 'used');
  assert.equal(status(result, 'arg.data.tooEarly'), 'insufficient');
  assert.equal(status(result, 'arg.data.typo'), undefined);
  assert.equal(status(result, 'arg.data', 'union'), 'dynamic');
  assert.equal(status(result, 'arg.data.known', 'union'), 'used');
  assert.equal(status(result, 'arg.data.other', 'union'), undefined);
  assert.equal(status(result, 'arg.data.tooEarly', 'recursive'), 'insufficient');
});

test('ветвящийся рекурсивный тип раскрывается по обращению и ограничивает глубину', () => {
  const type: SpecType = { id: 'Tree', kind: 'Model', properties: [field('left', 'Tree'), field('right', 'Tree'), field('name')] };
  const long = 'arg.data' + '.left'.repeat(24) + '.name';
  const result = analyzeInputUsage(spec([op('save', 'Tree')], [type], [rule('requires', [{ exists: path(long) }])]));
  assert.equal(result.status, 'partial');
  assert.equal(input(result).truncated, true);
  assert.equal(input(result).truncation?.kind, 'report-depth');
  assert.equal(status(result, 'arg.data.right'), 'candidate');
  assert.ok(input(result).paths.length < 40);
});

test('глобальный предел сохраняет непосредственные поля поздних операций', () => {
  const operations = Array.from({ length: 500 }, (_, i) => op('op' + i, 'Wide'));
  const wide = object('Wide', Array.from({ length: 90 }, (_, i) => 'f' + i));
  const rules = operations.map(({ id }) => rule('requires', [{ exists: path('arg.data.f89') }], id, id));
  const result = analyzeInputUsage(spec(operations, [wide], rules));
  assert.equal(result.status, 'partial');
  for (const name of ['op0', 'op499']) {
    assert.equal(status(result, 'arg.data', name), 'used');
    assert.equal(status(result, 'arg.data.f89', name), 'used');
    assert.equal(status(result, 'arg.data.f0', name), 'candidate');
    assert.equal(input(result, name).truncated, true);
    assert.equal(input(result, name).truncation?.kind, 'report-paths');
  }
  assert.ok(result.operations.flatMap(op => op.parameters).flatMap(parameter => parameter.paths).length <= 32_000);
});

test('усечение выражения указывает предел и правило даже при подтверждённом корневом пути', () => {
  let opaque: unknown = true;
  for (let i = 0; i < 70; i++) opaque = { not: opaque };
  const result = analyzeInputUsage(spec([op('save')], [object('Input', ['known', 'other'])], [
    rule('requires', [{ and: [{ exists: path('arg.data.known') }, opaque] }]),
  ]));
  assert.equal(status(result, 'arg.data'), 'used');
  assert.equal(status(result, 'arg.data.other'), 'insufficient');
  assert.equal(input(result).truncation?.kind, 'expression-depth');
  assert.equal(input(result).truncation?.evidence?.rule, 'requires');
});

test('бюджет правила не меняется с появлением правил других операций', () => {
  const own = rule('requires', [{ and: [...Array(5500).fill(true), { exists: path('arg.data.known') }] }]);
  const types = [object('Input', ['known', 'other'])];
  const alone = analyzeInputUsage(spec([op('save')], types, [own]));
  const unrelated = Array.from({ length: 3000 }, (_, i) => rule('requires', [true], 'other', 'other-' + i));
  const together = analyzeInputUsage(spec([op('save'), op('other')], types, [...unrelated, own]));
  assert.equal(status(together, 'arg.data.known'), 'used');
  assert.equal(status(together, 'arg.data.other'), 'candidate');
  assert.deepEqual(input(together), input(alone));
});

test('точное исчерпание работы выражения отделено от предела цепочки наследования', () => {
  const types = [object('Input', ['known'])];
  const expression = { and: [...Array(8192).fill(true), { exists: path('arg.data.known') }] };
  const work = analyzeInputUsage(spec([op('save')], types, [rule('requires', [expression])]));
  assert.equal(input(work).truncation?.kind, 'expression-work');
  assert.equal(input(work).truncation?.maximum, 8192);

  const ancestry = Array.from({ length: 66 }, (_, i) => object('Level' + i, i === 65 ? ['known'] : [],
    i === 65 ? undefined : 'Level' + (i + 1)));
  const inheritance = analyzeInputUsage(spec([op('save', 'Level0')], ancestry, [
    rule('requires', [{ exists: path('arg.data.known') }]),
  ]));
  assert.equal(input(inheritance).truncation?.kind, 'inheritance');
  assert.equal(input(inheritance).truncation?.maximum, 64);
  assert.equal(input(inheritance).truncation?.evidence?.rule, 'requires');
});

test('предел проекции и предел каталога инвариантов имеют собственные причины', () => {
  const types = [object('Input', ['known', 'other'])];
  const projection = analyzeInputUsage(spec([op('save')], types, [
    rule('requires', [{ exists: path('arg.data' + '.child'.repeat(66)) }]),
  ]));
  assert.equal(input(projection).truncation?.kind, 'projection-depth');
  const checks = Array.from({ length: 65 }, (_, i) => ({
    ...rule('invariant', [{ exists: path('self.other') }], 'Input', 'inv' + i),
    subject: { kind: 'Model', type: 'Input' } as const,
  }));
  const catalog = analyzeInputUsage(spec([op('save')], types, [
    rule('requires', [{ exists: path('arg.data.known') }]), ...checks,
  ]));
  assert.equal(input(catalog).truncation?.kind, 'invariant-catalog');
  assert.equal(status(catalog, 'arg.data.other'), 'insufficient');
});

test('возможный инвариант подтипа защищает поля базового элемента вложенного массива', () => {
  const types: SpecType[] = [object('Base', ['n']), object('Child', ['tag'], 'Base'),
    { id: 'Rows', kind: 'Array', element: 'Base' },
    { id: 'Envelope', kind: 'Model', properties: [field('rows', 'Rows'), field('unrelated')] }];
  const result = analyzeInputUsage(spec([op('save', 'Envelope')], types, [
    { ...rule('invariant', [{ exists: path('self.n') }], 'Child'), subject: { kind: 'Model', type: 'Child' } },
    rule('requires', [{ is: [path('arg.data.rows.0'), 'Child'] }]),
  ]));
  const value = input(result).paths.find(item => item.path === 'arg.data.rows.*.n');
  assert.equal(value?.status, 'insufficient');
  assert.equal(value?.reason, 'nested-invariant');
  assert.equal(status(result, 'arg.data.unrelated'), 'candidate');
});

test('путь, обнаруженный в инварианте родителя, открывает инвариант вложенной модели', () => {
  const types: SpecType[] = [object('Leaf', ['a', 'b']),
    { id: 'Part', kind: 'Model', properties: [field('inner', 'Leaf')] },
    { id: 'Input', kind: 'Model', properties: [field('part', 'Part')] }];
  const result = analyzeInputUsage(spec([op('save')], types, [
    { ...rule('invariant', [{ exists: path('self.b') }], 'Leaf', 'leaf'), subject: { kind: 'Model', type: 'Leaf' } },
    { ...rule('invariant', [{ exists: path('self.part.inner.a') }], 'Input'), subject: { kind: 'Model', type: 'Input' } },
  ]));
  assert.equal(status(result, 'arg.data.part.inner.a'), 'used');
  assert.equal(status(result, 'arg.data.part.inner.b'), 'used');
  assert.equal(input(result).paths.find(item => item.path === 'arg.data.part.inner.b')?.evidence?.rule, 'leaf');
});

test('keys и операции идентичности исключают кандидатов внутри объекта', () => {
  const types = [object('Input', ['id', 'instance', 'version', 'origin', 'other'])];
  for (const expression of [
    { gt: [{ count: { keys: path('arg.data') } }, 0] },
    ...['sameInstance', 'sameVersion', 'sameOrigin'].map(name => ({ [name]: [path('arg.data'), path('result')] })),
  ]) {
    const result = analyzeInputUsage(spec([op('save')], types, [rule('requires', [expression])]));
    assert.ok(['whole', 'dynamic'].includes(status(result, 'arg.data')!));
    assert.ok(input(result).paths.every(item => item.status !== 'candidate'));
  }
});

test('uniqueBy читает ключ элемента и оставляет другие поля кандидатами', () => {
  const types: SpecType[] = [object('Row', ['id', 'note']), { id: 'Rows', kind: 'Array', element: 'Row' }];
  const result = analyzeInputUsage(spec([op('save', 'Rows')], types, [
    rule('requires', [{ uniqueBy: [path('arg.data'), 'row', path('row.id')] }]),
  ]));
  assert.equal(status(result, 'arg.data.*.id'), 'used');
  assert.equal(status(result, 'arg.data.*.note'), 'candidate');
});

test('сигнатура вспомогательной операции помогает разрешить локальный шаг без строки в отчёте', () => {
  const ir = spec([op('save')], [object('Input', ['id', 'other'])], [
    rule('call', ['Step.send', 'send']),
    rule('inputFlow', ['save::parameters.data', 'Step.send', 'send::parameters.data', { field: 'id' }]),
    rule('ensures', [{ exists: path('steps.Step.send.arg.data') }]),
  ]);
  const result = analyzeInputUsage(ir, { supportOperations: [op('send', 'string')] });
  assert.deepEqual(result.operations.map(item => item.operation), ['save']);
  assert.equal(status(result, 'arg.data.id'), 'used');
  assert.equal(status(result, 'arg.data.other'), 'candidate');
});

test('ключ протокола используется при переходе, объявлении исхода и чтении состояния', () => {
  const operations = ['transition', 'outcome', 'requires', 'ensures'].map(id => ({
    ...op(id), parameters: [field('id', 'Id'), field('flag', 'boolean')],
  }));
  const result = analyzeInputUsage(spec(operations, [{ id: 'Id', kind: 'Scalar', base: 'string' }], [
    rule('protocol', ['Demo.P.Off', 'Id', { instances: true }], 'Demo.P'),
    rule('transition', ['Demo.P.Off', 'Demo.P.On', 'void', { when: path('arg.flag') }], 'transition'),
    rule('outcome', ['Demo.P.Off', 'void', 'allowed'], 'outcome'),
    rule('requires', [{ and: [path('arg.flag'), { inState: 'Demo.P.Off' }] }], 'requires'),
    rule('ensures', [{ eq: [path('state.Demo.P'), { old: 'Demo.P' }] }], 'ensures'),
  ]));
  for (const operation of operations) {
    assert.equal(status(result, 'arg.id', operation.id), 'used');
    assert.equal(input(result, operation.id).paths[0].evidence?.kind, operation.id);
  }
});

test('переход и исход одноэкземплярного протокола читают ключ при его наличии', () => {
  const operations = ['transition', 'outcome', 'stateOnly', 'withoutKey'].map(id => ({
    ...op(id), parameters: id === 'withoutKey' ? [field('flag', 'boolean'), field('note')]
      : [{ ...field('id', 'Id'), optional: id === 'outcome' }, field('flag', 'boolean')],
  }));
  const result = analyzeInputUsage(spec(operations, [{ id: 'Id', kind: 'Scalar', base: 'string' }], [
    rule('protocol', ['Demo.P.Closed', 'Id'], 'Demo.P'),
    rule('transition', ['Demo.P.Closed', 'Demo.P.Open', 'void', { when: { inState: 'Demo.P.Closed' } }], 'transition'),
    rule('outcome', ['Demo.P.Closed', 'void', 'allowed'], 'outcome'),
    rule('transition', ['Demo.P.Closed', 'Demo.P.Open', 'void'], 'withoutKey'),
    ...operations.map(({ id }) => rule('requires', [path('arg.flag')], id, id + '-flag')),
    rule('ensures', [{ eq: [path('state.Demo.P'), 'Closed'] }], 'stateOnly'),
  ]));
  for (const kind of ['transition', 'outcome']) {
    assert.equal(status(result, 'arg.id', kind), 'used');
    assert.equal(input(result, kind).paths[0].evidence?.kind, kind);
  }
  assert.equal(status(result, 'arg.id', 'stateOnly'), 'candidate');
  assert.equal(result.operations.find(item => item.operation === 'withoutKey')?.parameters[1].paths[0].status, 'candidate');
});

test('объединение сохраняет явное чтение и учитывает возможный инвариант варианта при общей форме поля', () => {
  const types: SpecType[] = [
    { id: 'Details', kind: 'Model', properties: [field('flag', 'boolean'), field('memo', 'boolean')] },
    ...['A', 'B'].map((id): SpecType => ({ id, kind: 'Model', properties: [field('details', 'Details')] })),
    { id: 'Choice', kind: 'Union', variants: ['A', 'B'] },
  ];
  const result = analyzeInputUsage(spec([op('save', 'Choice')], types, [
    { ...rule('invariant', [path('self.details.memo')], 'A'), subject: { kind: 'Model', type: 'A' } },
    rule('requires', [path('arg.data.details.flag')]),
  ]));
  assert.equal(status(result, 'arg.data'), 'dynamic');
  assert.equal(status(result, 'arg.data.details.flag'), 'used');
  const memo = input(result).paths.find(item => item.path === 'arg.data.details.memo');
  assert.equal(memo?.status, 'insufficient');
  assert.equal(memo?.reason, 'nested-invariant');
});

test('бюджет проекций инвариантов на параметр пропускает длинную серию и остаётся ограниченным', () => {
  const leafNames = ['a', 'b', 'c', 'd'];
  const types: SpecType[] = [object('Leaf', leafNames),
    ...Array.from({ length: 9 }, (_, i): SpecType => ({ id: 'Level' + i, kind: 'Model',
      properties: [field('part', i === 8 ? 'Leaf' : 'Level' + (i + 1))] })),
    { id: 'Input', kind: 'Model', properties: [field('part', 'Level0'), field('last')] },
  ];
  const rootRule = (expression: unknown, id: string) => ({
    ...rule('invariant', [expression], 'Input', id), subject: { kind: 'Model', type: 'Input' } as const,
  });
  function analyze(count: number, fields: string[]) {
    const expression = { and: fields.map(name => path('self.' + 'part.'.repeat(10) + name)) };
    const rules = Array.from({ length: count }, (_, i) => rootRule(expression, 'inv-' + i));
    rules.push(rootRule({ exists: path('self.last') }, 'last'));
    return analyzeInputUsage(spec([op('save')], types, rules));
  }

  const within = analyze(55, leafNames.slice(0, 2));
  assert.equal(status(within, 'arg.data.last'), 'used');
  assert.equal(input(within).truncated, undefined);

  const beyond = analyze(60, leafNames);
  assert.equal(input(beyond).truncation?.kind, 'invariant-work');
  assert.equal(input(beyond).truncation?.maximum, 8192);
  assert.equal(status(beyond, 'arg.data.last'), 'insufficient');
});

test('широкий инвариант расходует предел вложенных путей лишь на уникальные узлы', () => {
  function analyze(count: number) {
    const names = Array.from({ length: count }, (_, i) => 'f' + i);
    const types: SpecType[] = [object('Details', names),
      { id: 'Input', kind: 'Model', properties: [field('details', 'Details')] }];
    const expression = { and: names.map(name => ({ exists: path('self.details.' + name) })) };
    const rules = Array.from({ length: 3 }, (_, i) => ({
      ...rule('invariant', [expression], 'Input', 'inv-' + i), subject: { kind: 'Model', type: 'Input' } as const,
    }));
    return analyzeInputUsage(spec([op('save')], types, rules));
  }

  const within = analyze(256);
  assert.equal(within.status, 'evaluated');
  assert.equal(input(within).paths.filter(item => item.depth === 2 && item.status === 'used').length, 256);

  const beyond = analyze(258);
  assert.equal(status(beyond, 'arg.data.details.f255'), 'used');
  assert.equal(status(beyond, 'arg.data.details.f256'), 'insufficient');
  assert.equal(input(beyond).truncation?.kind, 'evidence-paths');
  assert.equal(input(beyond).truncation?.maximum, 256);
});
