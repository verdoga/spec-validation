import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileSpec } from '../src/compiler.mjs';
import { input, InputError } from '../src/pipeline-options.mjs';
import { typeIndex } from '../src/trace-types.mjs';
import { stringDomain } from '../src/string-domain.mjs';
import { exploreBehavior } from '../src/exploration.mjs';
import { analyzeSpec } from '../src/analysis.mjs';
import { analyzeBoundaries } from '../src/boundaries.mjs';
import { inputs } from '../src/exploration-values.mjs';

async function project(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'spec-compiler-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return {
    root,
    async compile(source: string, label?: string) {
      await writeFile(join(root, 'main.tsp'), source);
      if (label) global.gc?.();
      const start = performance.now(), before = process.memoryUsage().heapUsed;
      const ir = await compileSpec({ root, entries: ['main.tsp'] });
      if (label) t.diagnostic(label + ' — ' + Math.round(performance.now() - start) + ' мс, изменение кучи ' +
        ((process.memoryUsage().heapUsed - before) / 1048576).toFixed(1) + ' МиБ');
      return ir;
    },
  };
}

test('Объявление унаследованного метода и связь с каждой поверхностью', async t => {
  const { compile } = await project(t);
  for (const n of [10, 250, 500, 1000, 2000]) {
    const source = 'interface I0 { read():void; }\n' +
      Array.from({ length: n }, (_, i) => 'interface I' + (i + 1) + ' extends I' + i + ' {}').join('\n');
    const ir = await compile(source, n + ' наследников');
    assert.deepEqual(ir.diagnostics, []);
    assert.deepEqual(ir.operations.map(op => op.id), ['I0.read']);
    assert.equal(ir.operationAliases['I' + n + '.read'], 'I0.read');
    assert.equal(ir.structural.hasDirectedEdge('I' + n, 'I0.read'), true);
  }
});

test('Глубокое именованное объединение разворачивается в один исход без рекурсии', async t => {
  const { compile } = await project(t);
  for (const levels of [800, 4000]) {
    const source = 'union U0 {value:string}\n' +
      Array.from({ length: levels }, (_, i) => 'union U' + (i + 1) + ' {a:U' + i + ',b:U' + i + '}').join('\n') +
      '\nop read():U' + levels + ';';
    const ir = await compile(source, levels + ' объединений');
    // В TypeSpec 1.19 semantic-walker обходит возвращаемый union рекурсивно.
    if (levels === 4000 && ir.diagnostics.length) {
      assert.deepEqual(ir.diagnostics.map(d => d.code), ['TYPESPEC_DEPTH']);
      assert.equal(ir.structural.order, 0);
    } else {
      assert.deepEqual(ir.diagnostics, []);
      assert.deepEqual(ir.operations[0].returns, ['string']);
      assert.equal(ir.structural.hasDirectedEdge('U' + levels, 'U' + (levels - 1)), true);
    }
  }
});

const choice = (n: number) => '"x" | "' + 'z'.repeat(n - 8) + '"';

test('Граница длины имени анонимного объединения сохраняет варианты и значения', async t => {
  const { compile } = await project(t);
  for (const n of [65_535, 65_536, 65_537]) {
    const ir = await compile('model Test { id: ' + choice(n) + '; } op use(t:Test):void;');
    assert.deepEqual(ir.diagnostics, []);
    const index = typeIndex(ir), id = index.properties('Test').get('id').type;
    if (n <= 65_536) assert.equal(id, choice(n));
    else assert.match(id, /^union:[a-f0-9]{64}$/);
    const value = 'z'.repeat(n - 8);
    assert.deepEqual(index.variants(id), ['"x"', JSON.stringify(value)]);
    assert.equal(ir.structural.hasDirectedEdge('Test.id', id), true);
    assert.equal(index.mismatch({ id: value }, 'Test'), undefined);
    assert.match(index.mismatch({ id: value + 'z' }, 'Test'), /ожидает/);
  }
});

test('Большие объединения с общим началом сохраняют разные исходы и устойчивые ссылки', async t => {
  const { compile } = await project(t);
  const common = Array.from({ length: 512 }, (_, i) => JSON.stringify(i + ' | ' + 'a'.repeat(128)));
  const text = common.join(' | ');
  const source = 'op run(a:' + text + '|"end", b:' + text + '|"other"):' + text + '|"end";';
  const ir = await compile(source);
  assert.deepEqual(ir.diagnostics, []);
  const [op] = ir.operations, [a, b] = op.parameters.map(p => p.type);
  assert.notEqual(a, b);
  assert.deepEqual(op.returns, [...common, '"end"']);
  assert.deepEqual(typeIndex(ir).variants(b), [...common, '"other"']);
  assert.equal(ir.types.filter(type => type.kind === 'Union').length, 2);
  assert.equal(ir.structural.hasDirectedEdge('run', a), true);
  for (const id of op.returns) assert.equal(ir.structural.hasDirectedEdge(a, id), true);
  assert.match(typeIndex(ir).mismatch('other', a), /ожидает/);
  const again = await compile('op extra(x:' + text + '|"other"):void;\n' + source);
  assert.deepEqual(again.diagnostics, []);
  assert.deepEqual(again.operations.find(op => op.id === 'run').parameters, op.parameters);
});

test('Имена составных типов учитывают скобки, шаблоны и элемент пересечения', async t => {
  const { compile } = await project(t);
  const ir = await compile('alias Pick = ' + choice(65_536) + '; alias Near = ' + choice(65_531) + ';' +
    'model Box<T> { x:T; } union Maybe<T> { value:T, empty:null }' +
    'interface Reader<T> { get(i:T):T; } interface Api extends Reader<Pick> {}' +
    'model A {x:string;} model B {y:string;} alias Mix<T> = Record<A> & Record<B>;' +
    'op use(a:Pick[], b:Box<Pick>, c:[Pick], d:Maybe<Pick>, e:Mix<Near>):void;');
  assert.deepEqual(ir.diagnostics, []);
  const params = ir.operations.find(op => op.id === 'use').parameters;
  const index = typeIndex(ir), types = params.map(p => index.types.get(p.type));
  const [array, box, tuple, maybe, record] = types;
  assert.equal(new Set(types.map(t => t.id)).size, 5);
  assert.deepEqual([array.element, box.properties[0].type, tuple.elements[0], maybe.variants[0]],
    Array(4).fill(choice(65_536)));
  assert.equal(record.id.length, 65_536);
  assert.deepEqual(index.types.get(record.element).intersections, ['A', 'B']);
  assert.ok(ir.structural.nodes().every(id => id.length <= 65_536));
  assert.ok(Object.keys(ir.operationAliases).every(id => id.length < 100));
  const small = await compile('interface Reader<T> { get():T; } interface Api extends Reader<{a:string} | null> {}');
  assert.deepEqual(small.diagnostics, []);
  assert.equal(small.operationAliases['Reader<{ a: string } | null>.get'], 'Api.get');
});

test('Общие поддеревья объединения не требуют полного раскрытия имени', async t => {
  const { compile } = await project(t);
  const ir = await compile('alias U0="a"|"b";' + Array.from({ length: 30 },
    (_, i) => 'alias U' + (i + 1) + ' = [U' + i + ',U' + i + '] | null;').join('\n') + 'op f():U30;');
  assert.deepEqual(ir.diagnostics, []);
  assert.equal(ir.types.length, 61);
  const [pair, empty] = ir.operations[0].returns;
  assert.equal(empty, 'null');
  const index = typeIndex(ir);
  assert.equal(index.types.get(pair).elements.length, 2);
  assert.equal(index.mismatch([null, null], pair), undefined);
});

test('Параметры правил сохраняют повторяемые поддеревья и ограничивают размер раскрытия', async t => {
  const { compile } = await project(t);
  const header = 'import "@spec-validation/contracts"; using Spec; enum S {run} op child():void; ';
  const rules = (n: number) => header + 'model A0 {literal: true;} ' + Array.from({ length: n },
    (_, i) => 'model A' + (i + 1) + ' {and:[A' + i + ',A' + i + '];}').join(' ') +
    ' @call(S.run,child,{when:A' + n + '}) op run():void;';
  const good = await compile(rules(2));
  assert.deepEqual(good.diagnostics, []);
  const pair = { and: [{ literal: true }, { literal: true }] };
  assert.deepEqual(good.rules[0].args[2], { when: { and: [pair, pair] } });
  for (const [source, message] of [
    [rules(30), /размер/],
    [rules(12).replace('literal: true', 'literal: "' + 'a'.repeat(5000) + '"'), /размер текста/],
    [header + 'model Cycle {when: Cycle;} @call(S.run,child,Cycle) op run():void;', /Циклический/],
    [header + 'model A0 {literal:true;} ' + Array.from({ length: 300 },
      (_, i) => 'model A' + (i + 1) + ' {child:A' + i + ';}').join(' ') +
      ' @call(S.run,child,A300) op run():void;', /глубина/],
  ]) {
    const bad = await compile(source);
    assert.deepEqual(bad.diagnostics.map(d => d.code), ['contract-argument']);
    assert.match(bad.diagnostics[0].message, message);
    assert.equal(bad.rules.length, 0);
  }
});

test('Превышение лимита имени указывает на объявление, в том числе в декораторе', async t => {
  const { compile } = await project(t);
  const tuple = (n: number) => 'alias T0=string;\n' + Array.from({ length: n },
    (_, i) => 'alias T' + (i + 1) + ' = [T' + i + ',T' + i + '];').join('\n') + '\nop f():T' + n + ';';
  assert.deepEqual((await compile(tuple(3))).diagnostics, []);
  const value = '"' + 'z'.repeat(65_535) + '"';
  for (const [source, owner, line, column] of [
    [tuple(25), /T13/, 14, 13],
    ['model Test {\n  large: ' + value + ';\n}', /Test\.large/, 2, 3],
    ['import "@spec-validation/contracts";\n@Spec.reads(' + value + ')\nop run():void;', /run/, 2, 1],
  ]) {
    const ir = await compile(source);
    assert.deepEqual(ir.diagnostics.map(d => d.code), ['TYPESPEC_LIMIT']);
    assert.match(ir.diagnostics[0].message, owner);
    assert.deepEqual(ir.diagnostics[0].source, { file: 'main.tsp', line, column });
    assert.equal(ir.structural.order, 0);
  }
});

test('Цепочки const сохраняют соседние пороги uint64, непредставимые аргументы дают диагностику', async t => {
  const { compile } = await project(t);
  const min = '18446744073709551614', max = '18446744073709551615';
  const ir = await compile('namespace Bounds { const first = ' + min + '; const second = ' + max +
    '; const last = second; } using Bounds; @minValue(Bounds.first) @maxValue(last) scalar Id extends uint64;' +
    ' op save(@minValueExclusive(first) id:Id):void;');
  assert.deepEqual(ir.diagnostics, []);
  assert.deepEqual(ir.types.find(t => t.id === 'Id').exactBounds, { minValue: min, maxValue: max });
  const field = ir.operations[0].parameters[0], index = typeIndex(ir);
  assert.match(index.mismatch({ $integer: min }, 'Id', field), /minValueExclusive/);
  assert.equal(index.mismatch({ $integer: max }, 'Id', field), undefined);
  const bad = await compile('import "@spec-validation/contracts"; using Spec; ' +
    '@requires(#{gt: #[#{path:"arg.value"}, ' + max + ']}) op f(value: uint64):void;');
  assert.equal(bad.diagnostics[0].code, 'contract-argument');
  assert.match(bad.diagnostics[0].message, /integer/);
  const tooLarge = await compile('@maxLength(9007199254740993) scalar S extends string;');
  assert.equal(tooLarge.diagnostics[0].code, 'numeric-bound-limit');
});

test('Явные пути и маски дают единый отсортированный набор, пропущенная маска обнаруживается', async t => {
  const { root } = await project(t);
  const entries = Array.from({ length: 256 }, (_, i) => i + '.tsp');
  for (const file of entries) await writeFile(join(root, file), '');
  const options = { root, stage: 'compile', entries: [...entries, './1.tsp', '2*.tsp', '2*.tsp'] };
  assert.deepEqual((await input(options)).entries, entries.sort());
  await assert.rejects(input({ ...options, entries: [...entries, 'missing*.tsp'] }), InputError);
  const sparse = new Array(2 ** 31);
  await assert.rejects(input({ root, stage: 'impact', targets: sparse }), InputError);
  await assert.rejects(input({ root, stage: 'all', mutationKinds: sparse }), InputError);
  await assert.rejects(compileSpec({ root, entries: sparse }), TypeError);
});

test('У циклов, разреженных массивов и общих поддеревьев JS есть предел даже в unknown', () => {
  const { mismatch } = typeIndex({ types: [] });
  assert.equal(mismatch({ values: ['x', null, { ok: true }] }, 'unknown'), undefined);
  const cycle = {};
  cycle.child = cycle;
  assert.match(mismatch(cycle, 'unknown'), /слишком глубокий/);
  assert.match(mismatch(new Array(2 ** 31), 'unknown'), /бюджет/);
  let shared = 1;
  for (let i = 0; i < 30; i++) shared = [shared, shared];
  assert.match(mismatch(shared, 'unknown'), /бюджет/);
});

test('Превышение времени @pattern не даёт ни совпадения, ни доказательства пустоты', t => {
  const pattern = '^(a+)+$', value = 'a'.repeat(64) + '!';
  const index = typeIndex({ types: [
    { id: 'Text', kind: 'Scalar', base: 'string', pattern },
    { id: 'Choice', kind: 'Union', variants: ['string', 'Text'] },
  ] });
  const start = performance.now();
  assert.equal(index.normalize(value, 'Choice').reason, 'pattern-limit');
  t.diagnostic('Ограничение перебора RegExp — ' + Math.round(performance.now() - start) + ' мс');
  assert.equal(index.mismatch('aaaa', 'Text'), undefined);
  assert.match(index.mismatch('x', 'Text'), /нарушает pattern/);
  assert.equal(index.normalize('x', 'string', { pattern: 'a'.repeat(16_385) }).reason, 'pattern-limit');
  const domain = stringDomain([{ pattern: '^(?:(a+)+b|a+)$' }]);
  assert.deepEqual(domain.probe(64), { status: 'unknown', reason: 'pattern-limit' });
  assert.deepEqual(domain.probe(1), { status: 'witness', value: 'a' });

  const field = { name: 's', type: 'List', pattern, minLength: value.length };
  const op = { id: 'read', parameters: [field], returns: ['void'] };
  const ir = { types: [{ id: 'List', kind: 'Enum', members: ['List.item'], values: [value] }],
    operations: [op], rules: [] };
  const result = analyzeBoundaries(ir);
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result.unsupported.map(u => u.reason), ['pattern-limit']);
  const details = [];
  inputs(ir, result, false, new Set(), new Map(), details)(op);
  assert.ok(details.some(d => d.reason === 'pattern-limit'));
});

test('Наследование скаляра не расходует глубину JSON и сохраняет границы при подборе значений', async t => {
  const { compile } = await project(t);
  const ir = await compile('@minValue(1) scalar I0 extends int32;\n' +
    Array.from({ length: 75 }, (_, i) => 'scalar I' + (i + 1) + ' extends I' + i + ';').join('\n') +
    '\nop f(x:I75):void;');
  assert.deepEqual(ir.diagnostics, []);
  const index = typeIndex(ir);
  assert.deepEqual(index.normalize(1, 'I75'), { value: 1 });
  assert.match(index.mismatch(0, 'I75'), /minValue=1/);
  assert.match(index.mismatch(3, 'I75', { maxValue: 2 }), /maxValue=2/);
  const report = analyzeBoundaries(ir, [], { strong: true });
  assert.equal(report.total, 2);
  assert.deepEqual(report.unsupported, []);
  assert.deepEqual(report.diagnostics, []);
  assert.deepEqual(report.points.map(p => [p.value, p.reason]), [[0, 'outside-type'], [1, undefined], [2, undefined]]);
  const alternatives = inputs(ir, report, true, new Set())(ir.operations[0]);
  assert.deepEqual(alternatives.args, [{ x: 1 }, { x: 2 }]);
});

test('Глубокие скаляры внутри модели и общий бюджет обхода не скрывают неизвестную ветвь', t => {
  const types = Array.from({ length: 20_000 }, (_, i) =>
    ({ id: 'S' + i, kind: 'Scalar', base: i ? 'S' + (i - 1) : 'int32' }));
  types[0].minValue = 2;
  types[10000].maxValue = 4;
  types.push(
    { id: 'Row', kind: 'Model', properties: [{ name: 'x', type: 'S19999' }] },
    { id: 'Rows', kind: 'Array', element: 'S19999', minItems: 25 },
    { id: 'Tree', kind: 'Model', properties: [{ name: 'next', type: 'Tree', optional: true }] },
    { id: 'Loop', kind: 'Scalar', base: 'Loop' },
    { id: 'Choice', kind: 'Union', variants: ['int32', 'Loop'] },
  );
  const index = typeIndex({ types });
  const start = performance.now();
  assert.equal(index.mismatch({ x: 2 }, 'Row'), undefined);
  assert.match(index.mismatch({ x: 1 }, 'Row'), /minValue=2/);
  assert.match(index.mismatch({ x: 5 }, 'Row'), /maxValue=4/);
  t.diagnostic('Три проверки модели с 20 000 скалярами — ' + Math.round(performance.now() - start) + ' мс');
  let tree = {};
  for (let i = 0; i < 64; i++) tree = { next: tree };
  assert.equal(index.mismatch(tree, 'Tree'), undefined);
  assert.equal(index.normalize({ next: tree }, 'Tree').reason, 'type-limit');
  assert.equal(index.normalize(2, 'Choice').reason, 'type-limit');
  assert.equal(index.normalize(Array(25).fill(2), 'Rows').reason, 'type-limit');
  const op = { id: 'f', parameters: [{ name: 'values', type: 'Rows' }], returns: ['void'] };
  const details = [];
  inputs({ types, operations: [op], rules: [] }, {}, true, new Set(), new Map(), details, index)(op);
  assert.ok(details.some(d => d.reason === 'type-limit'));

  // Самостоятельный вызов JS может передать циклическую цепочку.
  // Все три точки остаются неизвестными, а не исключёнными из типа.
  const cycle = { id: 'int128', kind: 'Scalar', base: 'int128', minValue: 1 };
  const broken = { id: 'g', parameters: [{ name: 'x', type: cycle.id }], returns: ['void'] };
  const report = analyzeBoundaries({ types: [cycle], operations: [broken], rules: [] }, [], { strong: true });
  assert.deepEqual(report.unsupported.map(p => p.reason), ['type-limit', 'type-limit', 'type-limit']);
  assert.equal(report.reason, 'unsupported');
  assert.deepEqual(report.diagnostics, []);
});

test('Проверки JS API останавливаются на ошибке оператора до обхода непроверенных ветвей', () => {
  let deep = true;
  for (let i = 0; i < 20_000; i++) deep = { not: deep };
  const cycle = {};
  cycle.invalid = cycle;
  const operation = { id: 'f', parameters: [{ name: 'x', type: 'int32', minValue: 0 }], returns: ['void'] };
  for (const [condition, code] of [[{ invalid: deep }, 'condition.operator'], [cycle, 'condition.operator'],
    [{ eq: [deep] }, 'condition.arity'], [{ and: [true], extra: deep }, 'condition.shape'],
    [deep, 'condition.limit']]) {
    const rule = { id: 'bad', kind: 'requires', owner: 'f', args: [condition] };
    const ir = { types: [], operations: [operation], rules: [rule] };
    assert.deepEqual(analyzeSpec(ir).diagnostics.map(d => d.code), [code]);
    const boundaries = analyzeBoundaries(ir);
    assert.deepEqual(boundaries.diagnostics.map(d => d.code), [code]);
    assert.deepEqual(boundaries.unsupported.map(d => [d.rule, d.reason]), [['bad', code]]);
    assert.equal(boundaries.total, 2);
    const search = exploreBehavior(ir);
    assert.deepEqual(search.diagnostics.map(d => d.code), [code]);
    assert.equal(search.reachability.status, 'not-evaluated');
    assert.equal(search.counterexamples.reason, code);
  }
});
