import type { BoundaryPoint, BoundaryReport, Spec } from '../src/index.mjs';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyzeBoundaries, analyzeSpec, compileSpec, parseFeature, runValidation, simulate } from '../src/index.mjs';

async function fixture(t: TestContext, source: string) {
  const root = await mkdtemp(join(tmpdir(), 'spec-boundary-expr-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.tsp'), 'import "@spec-validation/contracts"; using Spec; namespace App;\n' + source);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);
  return { ir, root };
}

function run(ir: Spec, text: string) {
  const parsed = parseFeature('Feature: Limits\nScenario: Observations\n' + text, 'example.feature');
  assert.deepEqual(parsed.diagnostics, []);
  const { scenario, diagnostics } = simulate(ir, parsed.scenarios[0]);
  assert.deepEqual(diagnostics, []);
  return scenario;
}

const byPath = (report: BoundaryReport, path: string) => report.points.filter(p => p.path === path);
const aliases = (points: readonly BoundaryPoint[]) => points.map(p => p.evidence.map(row => row.alias));

test('Условие anyOf подтверждают только посещённые элементы текущего вызова', async t => {
  const { ir, root } = await fixture(t, `
    model Entry { n: int32; }
    @requires(#{anyOf: #[#{path:"arg.items"}, #{le: #[2, #{path:"item.n"}]}]})
    op pick(items: Entry[]): void;`);
  const early = 'When I call App.pick(items=[{"n":1},{"n":1},{"n":2},{"n":3}]) as first\nThen first is void';
  const above = 'When I call App.pick(items=[{"n":3}]) as next\nThen next is void';
  const fail = run(ir, 'When I call App.pick(items=[{"n":1}]) as absent\nThen violation PRECONDITION_FAILED');
  const all = analyzeBoundaries(ir, [run(ir, early + '\n' + above), fail], { strong: true });
  assert.deepEqual(all.unsupported, []);
  assert.equal(all.percent, 100);
  assert.deepEqual(all.points.map(p => p.value), [1, 2, 3]);
  assert.ok(all.points.every(p => p.path === 'item.n' && p.type === 'int32' && p.operator === 'ge'));
  assert.deepEqual(aliases(all.points), [['first', 'absent'], ['first'], ['next']]);
  await writeFile(join(root, 'limits.feature'), 'Feature: Limits\nScenario: Early exit\n' + early);
  const weak = await runValidation({ root, stage: 'boundaries', thresholds: { boundaries: 100 } });
  assert.deepEqual(weak.diagnostics.map(d => d.code), ['BOUNDARIES_LOW']);
  assert.deepEqual(weak.boundaries.missing, [all.points[2].id]);
});

test('Локальные счётчики, параметры функции и накопитель свёртки используют фактические числа', async t => {
  const { ir } = await fixture(t, `
    @ensures(#{define: #[#{name:"enough", params:#["rows"],
      body: #{ge: #[#{count: #{path:"rows"}}, 1]}},
      #{or: #[#{call: #["enough", #{path:"arg.left"}]}, #{call: #["enough", #{path:"arg.right"}]}]}]})
    @ensures(#{let: #["total", #{count: #{filter: #[#{path:"arg.left"}, "n", #{lt: #[#{path:"n"}, 2]}]}},
      #{le: #[0, #{path:"total"}]}]})
    @ensures(#{eq: #[#{reduce: #[#{path:"arg.right"}, 0,
      #{\`if\`: #[#{ge: #[#{path:"acc"}, 1]}, #{add: #[#{path:"acc"}, #{path:"item"}]}, 1]}]}, 3]})
    op tally(left:int32[], right:int32[]):void;`);
  const result = analyzeBoundaries(ir, [run(ir, `When I call App.tally(left=[1,2],right=[1,1,1]) as a
Then a is void
When I call App.tally(left=[],right=[1,1,1]) as b
Then b is void`)]);
  assert.deepEqual(result.unsupported, []);
  assert.deepEqual(aliases(byPath(result, 'rows')), [['b'], [], ['a']]);
  assert.deepEqual(aliases(byPath(result, 'n')), [['a'], ['a'], []]);
  assert.deepEqual(byPath(result, 'total').map(p => p.available), [false, true, true]);
  assert.deepEqual(aliases(byPath(result, 'total')), [[], ['b'], ['a']]);
  assert.deepEqual(byPath(result, 'acc').map(p => p.value), [0, 1, 2]);
  assert.deepEqual(aliases(byPath(result, 'acc')), [['a', 'b'], ['a', 'b'], ['a', 'b']]);
});

test('if/is исключает лишь невозможную ветвь и сохраняет оба варианта объединения', async t => {
  const { ir, root } = await fixture(t, `
    model Group { @maxItems(1) ids: int32[]; }
    model Alternate { @minItems(2) ids: int32[]; flag: boolean; }
    const p = #{path:"arg.data"};
    const isList = #{\`is\`: #[p, "array"]};
    const nonempty = #{gt: #[#{count: p}, 0]};
    @ensures(#{\`if\`: #[isList, nonempty, true]}) op check(data:Group): void;
    @requires(#{\`if\`: #[isList, nonempty, #{ge: #[#{count: #{path:"arg.data.ids"}}, 1]}]})
    op either(data:Group | Alternate | int32[]):void;`);
  const strong = await runValidation({ root, stage: 'strong' });
  assert.deepEqual(strong.diagnostics, []);
  const scenario = run(ir, `When I call App.check(data={"ids":[]}) as grouped
Then grouped is void
When I call App.either(data={"ids":[5]}) as first
Then first is void
When I call App.either(data={"ids":[5,6],"flag":true}) as second
Then second is void
When I call App.either(data=[1]) as list
Then list is void`);
  const rejected = run(ir, 'When I call App.either(data=[]) as empty\nThen violation PRECONDITION_FAILED');
  const result = analyzeBoundaries(ir, [scenario, rejected]);
  assert.deepEqual(result.unsupported, []);
  const list = byPath(result, 'arg.data');
  assert.ok(list.every(p => p.operation === 'App.either'));
  assert.deepEqual(list.map(p => p.available), [false, true, true]);
  assert.deepEqual(aliases(list), [[], ['empty'], ['list']]);
  assert.deepEqual(aliases(byPath(result, 'arg.data.ids').filter(p => p.operator === 'ge')), [[], ['first'], ['second']]);
});

test('result, последний steps и вся history отражают разные наблюдения детей', async t => {
  const { ir } = await fixture(t, `
    model Values { entries: int32[]; }
    model Response { values: Values; }
    enum Phase { fetch }
    @ensures(#{\`if\`: #[#{\`is\`: #[#{path:"result"}, "object"]},
      #{ge: #[#{count: #{path:"result.values.entries"}}, 0]}, true]})
    op fetch():Response | false;
    @call(Phase.fetch, fetch, {count: 2})
    @ensures(#{ge: #[#{count: #{path:"steps.App.Phase.fetch.result.values.entries"}}, 0]})
    @ensures(#{forAll: #[#{path:"history.App.Phase.fetch"},
      #{le: #[0, #{count: #{path:"item.result.values.entries"}}]}]})
    op collect():void;`);
  const result = analyzeBoundaries(ir, [run(ir, `When I call App.collect() as parent
When I call App.fetch() as first at parent.App.Phase.fetch
Then first is App.Response = {"values":{"entries":[7]}}
When I call App.fetch() as last at parent.App.Phase.fetch
Then last is App.Response = {"values":{"entries":[]}}
Then parent is void
When I call App.fetch() as skipped
Then skipped is false`)]);
  assert.deepEqual(result.unsupported, []);
  assert.deepEqual(aliases(byPath(result, 'result.values.entries')), [[], ['last'], ['first']]);
  assert.deepEqual(aliases(byPath(result, 'steps.App.Phase.fetch.result.values.entries')), [[], ['parent'], []]);
  assert.deepEqual(aliases(byPath(result, 'item.result.values.entries')), [[], ['parent'], ['parent']]);
});

test('Число из let сохраняет шкалу аргумента, точную дробь и большие целые', async t => {
  const { ir } = await fixture(t, `
    @ensures(#{let: #["large", #{path:"arg.id"},
      #{le: #[#{integer:"9007199254740992"}, #{path:"large"}]}]})
    @ensures(#{let: #["half", #{add: #[#{path:"arg.part"}, 0.25]}, #{eq: #[#{path:"half"}, 0.5]}]})
    @ensures(#{let: #["difference", #{sub: #[#{path:"arg.id"}, #{integer:"9007199254740992"}]},
      #{ge: #[#{path:"difference"}, 0]}]})
    op read(id:uint64, part:float64):void;`);
  const result = analyzeBoundaries(ir, [run(ir, `When I call App.read(id={"$integer":"9007199254740992"},part=0.25) as row
Then row is void`)]);
  assert.deepEqual(result.unsupported, []);
  for (const path of ['large', 'half', 'difference']) {
    assert.deepEqual(aliases(byPath(result, path)), [[], ['row'], []]);
  }
  assert.deepEqual(JSON.parse(JSON.stringify(byPath(result, 'large').map(p => p.value))),
    [9007199254740991, { $integer: '9007199254740992' }, { $integer: '9007199254740993' }]);
  assert.deepEqual(byPath(result, 'half').map(p => p.value), [0.49999999999999994, 0.5, 0.5000000000000001]);
  assert.deepEqual(byPath(result, 'difference').map(p => p.value), [-1, 0, 1]);
});

test('Неизвестный тип и сравнение в будущем по-прежнему препятствуют strong', async t => {
  const { root } = await fixture(t, `
    @ensures(#{eq: #[#{path:"arg.raw"}, 1]}) op inspect(raw:unknown): void;
    @ensures(#{define: #[#{name:"positive", params:#["n"], body:#{gt: #[#{path:"n"}, 0]}},
      #{eventually: #{call: #["positive", #{path:"arg.x"}]}}]}) op later(x:int32):void;`);
  const result = await runValidation({ root, stage: 'strong' });
  assert.equal(result.ok, false);
  assert.deepEqual(result.boundaries.unsupported.map(row => row.reason).sort(), ['temporal-context', 'unsupported-domain']);
  assert.ok(result.diagnostics.some(d => d.code === 'STRONG_INCOMPLETE'));
});

test('Динамический ключ модели и кортежи после reduce сохраняют тип выбранного поля', async t => {
  const { ir } = await fixture(t, `
    model Row { @maxItems(2) labels:int32[]; }
    model Groups { left:Row[]; right:Row[]; }
    @ensures(#{forAll: #[#["left", "right"], "key",
      #{let: #["selected", #{filter: #[#{get: #[#{path:"arg.groups"}, #{path:"key"}]}, true]},
        #{forAll: #[#{path:"selected"}, "entry", #{ge: #[2, #{count: #{path:"entry.labels"}}]}]}]}]})
    @ensures(#{eq: #[#{reduce: #[#{path:"arg.data"}, #[false, #[]], "n", "pair",
      #[#{ge: #[#{count: #{path:"pair.1"}}, 1]},
        #{flatMap: #[#[#{path:"pair.1"}, #[#{path:"n"}]], #{path:"item"}]}]]},
      #[true, #{path:"arg.data"}]]})
    op process(groups:Groups, data:int32[]):void;`);
  const row = run(ir, `When I call App.process(groups={"left":[{"labels":[1]}],"right":[{"labels":[1,2]}]},data=[3,4,5]) as call
Then call is void`);
  const result = analyzeBoundaries(ir, [row]);
  assert.deepEqual(result.unsupported, []);
  assert.deepEqual(byPath(result, 'entry.labels').map(p => p.available), [true, true, false]);
  assert.deepEqual(aliases(byPath(result, 'entry.labels')), [['call'], ['call'], []]);
  assert.deepEqual(aliases(byPath(result, 'pair.1')), [['call'], ['call'], ['call']]);
});

test('Рекурсивный вызов передаёт новое число в позицию кортежа', async t => {
  const { ir } = await fixture(t, `
    @ensures(#{define: #[#{name:"walk", params:#["pair"],
      body: #{\`if\`: #[#{gt: #[#{path:"pair.1"}, 1]},
        #{call: #["walk", #["next", #{sub: #[#{path:"pair.1"}, 1]}]]}, true]}},
      #{call: #["walk", #["start", 3]]}]})
    op walk():void;`);
  const result = analyzeBoundaries(ir, [run(ir, 'When I call App.walk() as visit\nThen visit is void')]);
  assert.deepEqual(result.unsupported, []);
  assert.deepEqual(result.points.map(p => p.value), [0, 1, 2]);
  assert.deepEqual(aliases(result.points), [[], ['visit'], ['visit']]);
});

test('Ограничение первого аргумента не распространяется на все рекурсивные вызовы', async t => {
  const { ir } = await fixture(t, `
    const walk = #{define: #[#{name:"walk", params:#["n"],
      body: #{\`if\`: #[#{gt: #[#{path:"n"}, 1]}, #{call: #["walk", #{sub: #[#{path:"n"}, 1]}]}, true]}},
      #{call: #["walk", #{path:"arg.x"}]}]};
    @ensures(walk) op typed(@minValue(3) x:int32):void;
    @requires(#{ge: #[#{path:"arg.x"}, 3]}) @ensures(walk) op guarded(x:int32):void;`);
  const scenario = run(ir, `When I call App.typed(x=3) as a
Then a is void
When I call App.guarded(x=3) as b
Then b is void`);
  const report = analyzeBoundaries(ir, [scenario]);
  assert.deepEqual(report.unsupported, []);
  const points = byPath(report, 'n');
  assert.equal(points.length, 6);
  assert.ok(points.every(p => p.available));
  assert.deepEqual(aliases(points), [[], ['a'], ['a'], [], ['b'], ['b']]);
});

test('После первого шага reduce накопитель меняет null на целое, strong требует пропущенного соседа', async t => {
  const { root } = await fixture(t, `
    @ensures(#{eq: #[#{reduce: #[#{path:"arg.x"}, null,
      #{\`if\`: #[#{\`is\`: #[#{path:"acc"}, "null"]}, #{path:"item"},
        #{\`if\`: #[#{gt: #[#{path:"acc"}, 0]}, #{path:"item"}, 0]}]}]}, 2]})
    op fold(@minItems(2) @maxItems(2) x:int32[]):void;`);
  const file = join(root, 'fold.feature');
  const examples = `Feature: Fold
Scenario: Positive
When I call App.fold(x=[1,2]) as positive
Then positive is void
Scenario: Zero
When I call App.fold(x=[0,2]) as zero
Then violation POSTCONDITION_FAILED`;
  await writeFile(file, examples);
  const weak = await runValidation({ root, stage: 'strong' });
  assert.deepEqual(weak.scenarios.map(s => s.status), ['passed', 'negative']);
  assert.deepEqual(weak.boundaries.unsupported, []);
  const points = byPath(weak.boundaries, 'acc');
  assert.deepEqual(points.map(p => p.value), [-1, 0, 1]);
  assert.deepEqual(aliases(points), [[], ['zero'], ['positive']]);
  assert.deepEqual(weak.boundaries.missing, [points[0].id]);
  assert.ok(weak.diagnostics.some(d => d.code === 'BOUNDARIES_LOW'));
  await writeFile(file, examples + `
Scenario: Negative
When I call App.fold(x=[-1,2]) as negative
Then violation POSTCONDITION_FAILED`);
  const full = await runValidation({ root, stage: 'strong' });
  assert.deepEqual(full.diagnostics, []);
  assert.equal(full.boundaries.percent, 100);
  assert.deepEqual(aliases(byPath(full.boundaries, 'acc')), [['negative'], ['zero'], ['positive']]);
});

test('Рекурсивный вызов меняет массив на count, число остаётся неотрицательным', async t => {
  const { ir } = await fixture(t, `
    @ensures(#{define: #[#{name:"f", params:#["n"],
      body: #{\`if\`: #[#{\`is\`: #[#{path:"n"}, "number"]},
        #{gt: #[#{path:"n"}, 0]}, #{call: #["f", #{count: #{path:"n"}}]}]}},
      #{call: #["f", #{path:"arg.x"}]}]})
    op check(x:int32[]):void;`);
  const good = run(ir, 'When I call App.check(x=[4]) as one\nThen one is void');
  const empty = run(ir, 'When I call App.check(x=[]) as zero\nThen violation POSTCONDITION_FAILED');
  const weak = analyzeBoundaries(ir, [good], { strong: true });
  assert.deepEqual(weak.unsupported, []);
  assert.deepEqual(weak.points.map(p => p.value), [-1, 0, 1]);
  assert.deepEqual(weak.points.map(p => p.available), [false, true, true]);
  assert.deepEqual(weak.missing, [weak.points[1].id]);
  const full = analyzeBoundaries(ir, [good, empty], { strong: true });
  assert.deepEqual(aliases(full.points), [[], ['zero'], ['one']]);
  assert.equal(full.percent, 100);
});

test('Неизвестный тип следующего накопителя не позволяет подтвердить анализ границ', async t => {
  const { root } = await fixture(t, `
    @ensures(#{eq: #[#{reduce: #[#{path:"arg.x"}, null,
      #{\`if\`: #[#{\`is\`: #[#{path:"acc"}, "null"]}, #{path:"item"},
        #{\`if\`: #[#{gt: #[#{path:"acc"}, 0]}, #{path:"item"}, null]}]}]}, 2]})
    op fold(x:unknown[]):void;`);
  const result = await runValidation({ root, stage: 'strong' });
  assert.deepEqual(result.boundaries.unsupported.map(x => [x.path, x.reason]), [['acc', 'unsupported-domain']]);
  assert.ok(result.diagnostics.some(d => d.code === 'STRONG_INCOMPLETE'));
});

test('Ветви if с общим источником в let не требуют разворачивать все пути к числу и массиву', async t => {
  function shared(seed: string, target: string) {
    let expr = '#{gt: #[' + target + ', 0]}';
    for (let i = 16; i > 0; i--) {
      const previous = '#{path: "x' + (i - 1) + '"}';
      const value = '#{`if`: #[#{path: "arg.flag"}, ' + previous + ', ' + previous + ']}';
      expr = '#{let: #["x' + i + '", ' + value + ', ' + expr + ']}';
    }
    return '#{let: #["x0", ' + seed + ', ' + expr + ']}';
  }
  const { ir } = await fixture(t, `
    @ensures(${shared('1', '#{path: "x16"}')})
    @ensures(${shared('#[1]', '#{count: #{path: "x16"}}')})
    op check(flag:boolean):void;`);
  const scenario = run(ir, 'When I call App.check(flag=false) as a\nThen a is void');
  const result = analyzeBoundaries(ir, [scenario], { strong: true });
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result.unsupported, []);
  const points = result.points.filter(p => p.available);
  assert.deepEqual(points.map(p => p.measure).sort(), ['items', 'value']);
  assert.deepEqual(aliases(points), [['a'], ['a']]);
});

test('При обмене рекурсивных параметров выбор для одного из них не обрезает другой', async t => {
  const { ir } = await fixture(t, `
    @ensures(#{define: #[#{name:"swap", params:#["a","b","i"], body: #{and: #[
      #{ge: #[#{path:"a"}, 0]}, #{ge: #[#{path:"b"}, 0]},
      #{\`if\`: #[#{gt: #[#{path:"i"}, 0]},
        #{call: #["swap", #{path:"b"}, #{path:"a"}, #{sub: #[#{path:"i"}, 1]}]}, true]}]}},
      #{call: #["swap", 0, 1, 1]}]})
    op exchange():void;`);
  const example = run(ir, 'When I call App.exchange() as visit\nThen visit is void');
  const result = analyzeBoundaries(ir, [example], { strong: true });
  assert.deepEqual(result.unsupported, []);
  for (const name of ['a', 'b']) {
    const points = byPath(result, name).filter(p => p.available);
    assert.deepEqual(points.map(p => p.value), [0, 1]);
    assert.deepEqual(aliases(points), [['visit'], ['visit']]);
  }
});

test('Чрезмерная ширина кортежа по-прежнему исчерпывает бюджет анализа типов', () => {
  const types = [{ id: 'Wide', kind: 'Tuple', elements: Array(100001).fill('int32') }];
  const operations = [{ id: 'read', parameters: [], returns: ['Wide'] }];
  const condition = { and: [true, { forAll: [{ path: 'result' }, { gt: [{ path: 'item' }, 0] }] }] };
  const rules = [{ id: 'limit', kind: 'ensures', owner: 'read', args: [condition] }];
  const report = analyzeBoundaries({ operations, types, rules }, [], { strong: true });
  assert.deepEqual(report.unsupported.map(x => [x.rule, x.reason]), [['limit', 'condition.limit']]);
  assert.deepEqual(report.diagnostics.map(x => x.code), ['condition.limit']);
  const { kind, threshold, observed, path } = report.diagnostics[0].conditionLimit;
  assert.equal(kind, 'boundary-work');
  assert.equal(threshold, 100000);
  assert.ok(observed > threshold);
  assert.match(path, /^\$\.and\[1\]/);
});

test('Глубина поиска источников имеет собственный предел', () => {
  const operation = { id: 'read', parameters: [{ name: 'flag', type: 'boolean' }], returns: ['void'] };
  const branch = (value: unknown) => ({ if: [{ path: 'arg.flag' }, value, 0] });
  const body = branch(branch(branch({ path: 'a' })));
  let value: unknown = 1;
  for (let i = 0; i < 45; i++) value = { call: ['copy', value] };
  const condition = { define: [{ name: 'copy', params: ['a'], body }, { let: ['n', value, { gt: [{ path: 'n' }, 0] }] }] };
  const rules = [{ id: 'deep-source', kind: 'ensures', owner: 'read', args: [condition] }];
  const report = analyzeBoundaries({ operations: [operation], types: [], rules });
  assert.deepEqual(report.diagnostics.map(d => d.conditionLimit), [
    { kind: 'boundary-depth', threshold: 128, observed: 129, path: '$.define[1].let[2]' },
  ]);
});
