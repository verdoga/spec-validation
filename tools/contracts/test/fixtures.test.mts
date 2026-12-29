import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { analyzeBoundaries, analyzeSpec, compileSpec, evaluateCondition, parseFeature, simulate } from '../src/index.mjs';
import { traceCalls } from '../src/trace.mjs';
import { typeIndex } from '../src/trace-types.mjs';

const prelude = 'import "@spec-validation/contracts"; using Spec; namespace App;\n';
const parse = (text: string) => parseFeature('Feature: X\n Scenario: Y\n' + text);

async function fixture(t: TestContext, source: string) {
  const root = await mkdtemp(join(tmpdir(), 'spec-fixtures-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.tsp'), prelude + source);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);
  function run(steps: string, error?: string) {
    const parsed = parse(steps);
    assert.deepEqual(parsed.diagnostics, []);
    const input = parsed.scenarios[0], saved = structuredClone(input);
    const { diagnostics, scenario } = simulate(ir, input);
    assert.deepEqual(input, saved);
    assert.deepEqual(diagnostics.map(d => d.code), error ? [error] : [], steps + JSON.stringify(diagnostics));
    if (!error) assert.equal(scenario.status, 'passed');
    return { scenario, error: diagnostics[0] };
  }
  return { run, ir };
}

test('Точные границы TypeSpec и целые на входе, в ссылках, условиях и результате', async t => {
  const { run, ir } = await fixture(t,
    '@minValue(9007199254740993) @maxValueExclusive(9007199254740995) scalar Id extends uint64;\n' +
    'model Packet { @minValueExclusive(9007199254740992) @maxValue(9007199254740994) id: Id; }\n' +
    '@requires(#{gt: #[#{path:"arg.packet.id"}, #{integer:"9007199254740992"}]})\n' +
    '@ensures(#{eq: #[#{path:"result"}, #{add: #[#{path:"arg.packet.id"}, 1]}]})\n' +
    'op next(packet:Packet): Id; op use(id:Id):void;');
  const good = 'Given a App.Packet {"id":{"$integer":"9007199254740993"}} as p\n' +
    'When I call App.next(packet=$p) as x\nThen x is App.Id = {"$integer":"9007199254740994"}\n' +
    'When I call App.use(id=$x) as y\nThen y is void';
  const { scenario } = run(good);
  assert.doesNotThrow(() => JSON.stringify(traceCalls(ir, scenario)));
  assert.deepEqual(ir.types.find(t => t.id === 'App.Id').exactBounds,
    { minValue: '9007199254740993', maxValueExclusive: '9007199254740995' });
  const boundary = analyzeBoundaries(ir, [scenario]);
  assert.deepEqual(boundary.unsupported, []);
  const minimum = boundary.points.filter(p => p.operator === 'minValue' && p.path === 'arg.packet.id');
  assert.deepEqual(minimum.map(p => p.value.$integer), ['9007199254740992', '9007199254740993', '9007199254740994']);
  assert.deepEqual(minimum.map(p => p.evidence.map(e => e.alias)), [[], ['x'], []]);
  assert.match(run(good.replace('0993', '0992'), 'TYPE_MISMATCH').error.message, /minValueExclusive=9007199254740992/);
  assert.match(run(good.replace('0994', '0995'), 'RESULT_VALUE').error.message, /maxValueExclusive=9007199254740995/);
  run(good.replace('0994', '0993'), 'POSTCONDITION_FAILED');
  assert.match(run(good.replace('id=$x', 'id={"$integer":"9007199254740992"}'),
    'TYPE_MISMATCH').error.message, /minValue=9007199254740993/);
  assert.equal(parse(good.replace('{"$integer":"9007199254740993"}', '9007199254740993')).diagnostics[0].code,
    'GHERKIN_STEP');
});

test('Границы разрядов и обычные одноимённые свойства не получают смысл маркера', async t => {
  const { run } = await fixture(t, 'model Raw { $integer:string; $opaque:string; $type:string; }\n' +
    '@requires(#{eq: #[#{path:"arg.data.$integer"}, "x"]})\n' +
    'op save(n:integer, signed:int64, unsigned:uint64, data:Raw):void;');
  const large = '8'.repeat(100);
  const good = 'When I call App.save(n={"$integer":"' + large + '"}, signed={"$integer":"-9223372036854775808"},' +
    ' unsigned={"$integer":"18446744073709551615"}, data={"$integer":"x","$opaque":"p","$type":"X"}) as x\n' +
    'Then x is void';
  run(good);
  for (const [from, to] of [
    ['-9223372036854775808', '-9223372036854775809'], ['-9223372036854775808', '9223372036854775808'],
    ['18446744073709551615', '18446744073709551616'], ['18446744073709551615', '-1'],
    [large, '0.5'], [large, '0' + large], [large, '3'.repeat(4097)], [large, '3","extra":"1'],
  ]) run(good.replace(from, to), 'TYPE_MISMATCH');
});

test('Непрозрачная идентичность зависит от скаляра и токена', async t => {
  const { run } = await fixture(t, 'scalar File; scalar Other;\n' +
    'model Raw { $opaque:string; }\nmodel Pair { a:File; b:File; other:Other; raw:Raw; }\n' +
    '@requires(#{and: #[#{sameInstance: #[#{path:"arg.p.a"}, #{path:"arg.p.b"}]},' +
    ' #{ne: #[#{path:"arg.p.a"}, #{path:"arg.p.other"}]}, #{ne: #[#{path:"arg.p.a"}, #{path:"arg.p.raw"}]}]})\n' +
    '@ensures(#{eq: #[#{path:"arg.p.a"}, #{path:"result"}]})\n' +
    'op read(p:Pair):File; op open(f:File):void;');
  const token = '{"$opaque":"file1"}';
  const good = 'Given a App.Pair {"a":' + token + ',"b":' + token + ',"other":' + token + ',"raw":' + token + '} as p\n' +
    'When I call App.read(p=$p) as r\nThen r is App.File = ' + token + '\n' +
    'When I call App.open(f=$p.a) as y\nThen y is void';
  run(good);
  run(good.replace('file1', 'file2'), 'PRECONDITION_FAILED');
  run(good.replace('$p.a', '$p.other'), 'TYPE_MISMATCH');
  run(good.replace('$p.a', '$p.raw'), 'TYPE_MISMATCH');
  for (const replacement of ['"file1"', '{"$opaque":""}', '{"$opaque":1}', '{"$opaque":"file1","x":1}']) {
    run(good.replace(token, replacement), 'TYPE_MISMATCH');
  }
});

test('Вложенный наследник сохраняет тип, поля и инварианты в ссылке и в результате', async t => {
  const { run } = await fixture(t, 'model Base { n:int32; }\n' +
    '@invariant(#{gt: #[#{path:"self.n"}, 0]}) model Child extends Base { tag:string; }\n' +
    'model Sibling extends Base { tag:string; } model Envelope { rows:Base[]; }\n' +
    '@requires(#{and: #[#{\u0060is\u0060: #[#{path:"arg.env.rows.0"},"App.Child"]},' +
    ' #{isAssignable: #[#{path:"arg.env.rows.0"},"App.Base"]}]})\n' +
    '@ensures(#{\u0060is\u0060: #[#{path:"result"},"App.Child"]})\n' +
    'op route(env:Envelope): Base; op child(c:Child):void;');
  const child = '{"$type":"App.Child","n":1,"tag":"a"}';
  const good = 'Given a App.Envelope {"rows":[' + child + ']} as ctx\n' +
    'When I call App.route(env=$ctx) as x\nThen x is App.Base = ' + child + '\n' +
    'When I call App.child(c=$ctx.rows.0) as y\nThen y is void';
  run(good);
  run(good.replace('"n":1', '"n":0'), 'INVARIANT_FAILED');
  run(good.replace('App.Child', 'App.Sibling').replace('$ctx.rows.0', '$x'), 'PRECONDITION_FAILED');
  run(good.replace('App.Child', 'App.Sibling'), 'TYPE_MISMATCH');
  run(good.replace('App.Child', 'App.Missing'), 'TYPE_MISMATCH');
  run(good.replace('"n":1', '"n":1,"x":"extra"'), 'TYPE_MISMATCH');
  run(good.replace('"$type":"App.Child",', ''), 'TYPE_MISMATCH');
  run(good.replace('= ' + child, '= ' + child.replace('"n":1', '"n":0')), 'INVARIANT_FAILED');
  run('When I call App.child(c=' + child.replace('Child', 'Sibling') + ') as x\nThen x is void', 'TYPE_MISMATCH');
});

test('Тег выбирает единственный инвариант при совпадающих формах union', async t => {
  const { run } = await fixture(t, 'model A { @invariant(#{gt: #[#{path:"self"}, 3]}) n:int32; }\n' +
    'model B { @invariant(#{gt: #[#{path:"self"}, 1]}) n:int32; }\n' +
    'model Row { data:A|B; } op save(r:Row): void;');
  const good = 'When I call App.save(r={"data":{"$type":"App.B","n":2}}) as x\nThen x is void';
  assert.match(run(good).scenario.hits.conditions[0], /App\.B\.n@/);
  run(good.replace('App.B', 'App.A'), 'INVARIANT_FAILED');
  run(good.replace('App.B', 'App.Row'), 'TYPE_MISMATCH');
  run(good.replace('"$type":"App.B",', ''), 'CONDITION_UNKNOWN');
});

test('Толкование маркеров одинаково во всех ветвях union, в том числе внутри модели', async t => {
  const { run } = await fixture(t, 'model Raw { $integer:string; }\n' +
    'model A { id:int32; } model B { @invariant(#{ne:#[#{path:"self.$integer"},"1"]}) id:Raw; }\n' +
    'op one(x: int32|uint64|Raw):void; op two(x:Raw|uint64|int32):void;\n' +
    'op three(x:A|B):void; op four(x:B|A):void;\n' +
    'model Nested { row:(A|B)[]; } model Plain { row:A[]; } op five(x:Plain|Nested):void;\n' +
    'op six(x:int32|uint64|int64):void;\n' +
    'model Box { item:Raw|int32; } op seven(x:Box):void;');
  const call = (op: string, x: unknown) => 'When I call App.' + op + '(x=' + x + ') as r\nThen r is void';
  const token = '{"$integer":"1"}', value = '{"id":' + token + '}';
  for (const op of ['one', 'two']) {
    assert.match(run(call(op, token), 'TYPE_MISMATCH').error.message, /неоднозначная фикстура/);
    run(call(op, '1'));
  }
  for (const op of ['three', 'four']) {
    assert.match(run(call(op, value), 'TYPE_MISMATCH').error.message, /неоднозначная фикстура/);
    run(call(op, '{"$type":"App.A","id":' + token + '}'));
    run(call(op, '{"$type":"App.B","id":' + token + '}'), 'INVARIANT_FAILED');
  }
  run(call('five', '{"row":[' + value + ']}'), 'TYPE_MISMATCH');
  run(call('six', token));
  run('Given a App.Box {"item":{"$type":"App.Raw","$integer":"1"}} as b\n' + call('seven', '$b'));
});

test('Ссылки на кортеж, массив и Record проверяются до использования', async t => {
  const { run } = await fixture(t, 'model Batch { pair:[string,int32]; rows:string[]; tags:Record<string>; }\n' +
    'op get():Batch; op take(a:string,b:string,c:string):void;');
  const good = 'When I call App.get() as b\nThen b is App.Batch = {"pair":["a",3],"rows":["r"],"tags":{"x":"b"}}\n' +
    'When I call App.take(a=$b.pair.0,b=$b.rows.0,c=$b.tags.x) as x\nThen x is void';
  run(good);
  run(good.replace('pair.0', 'pair.1'), 'TYPE_MISMATCH');
  for (const [key, other] of [['pair.0', 'pair.2'], ['rows.0', 'rows.01'], ['rows.0', 'rows.1'],
    ['tags.x', 'tags.y'], ['tags.x', 'tags.constructor']]) run(good.replace(key, other), 'INVALID_REFERENCE');
  run(good.replace(/ = \{.+\}/, ''), 'INVALID_REFERENCE');
});

test('Глубокая фикстура и дорогая проверка отклоняются с явной причиной', () => {
  const value = '['.repeat(5000) + '1' + ']'.repeat(5000);
  const error = parse('When I call App.save(r=' + value + ') as x\nThen x is void').diagnostics[0];
  assert.equal(error.code, 'GHERKIN_STEP');
  assert.match(error.message, /Глубина JSON/);
  const properties = Array.from({ length: 1000 }, (_, i) => ({ name: 'missing' + i, type: 'string' }));
  const types = Array.from({ length: 505 }, (_, i) => ({ id: 'M' + i, kind: 'Model', properties }));
  types.push({ id: 'Choice', kind: 'Union', variants: types.map(t => t.id) });
  assert.match(typeIndex({ types }).normalize({}, 'Choice').error, /бюджет проверки фикстуры/);
});

test('Серия проверок всех потомков не материализует все цепочки предков', () => {
  const types = Array.from({ length: 10_000 }, (_, i) =>
    ({ id: 'T' + i, kind: 'Model', base: i ? 'T' + (i - 1) : undefined }));
  types.push({ id: 'Other', kind: 'Model', base: 'T0' });
  const { accepts, assignable } = typeIndex({ types });
  const expr = { isAssignable: [{ path: 'result' }, 'T0'] };
  for (const { id } of types) {
    assert.equal(accepts('T0', id), true);
    assert.equal(evaluateCondition(expr, { assignable, metadata: { result: { type: id } } }), true);
  }
  assert.equal(accepts('Other', 'T9999'), false);
  assert.equal(accepts('T1', 'Other'), false);
  assert.deepEqual(assignable.T3, ['T2', 'T1', 'T0']);
});
