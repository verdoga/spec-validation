import test from 'node:test';
import assert from 'node:assert/strict';
import { MultiDirectedGraph } from 'graphology';
import { analyzeSpec, graphMetrics } from '../src/analysis.mjs';

const phase = (terminal = ['P.B']) => ['P', 'protocol', 'P.A', 'string', { terminal }];
const step = (from = 'P.A', to = 'P.B', result = 'Ticket', ...options) =>
  ['create', 'transition', from, to, result, ...options];
const call = (site, op, ...options) => ['run', 'call', site, op, ...options];
const first = call('S.one', 'create'), second = call('S.two', 'use', { after: 'S.one', on: 'Ticket', count: 1 });
const flow = ['run', 'flow', 'S.one', 'Ticket', 'S.two', 'use::parameters.data'];
const op = (id, returns, p) => ({ id, returns, parameters: p ? [{ name: 'data', type: p }] : [] });

function build(...rows) {
  return analyzeSpec({
    types: [{ id: 'P', kind: 'Enum', members: ['P.A', 'P.B'] },
      { id: 'Ticket', kind: 'Model', properties: [{ name: 'text', type: 'string' }] }],
    operations: [op('create', ['Ticket']), op('run', ['void'], 'int32'), op('use', ['void'], 'Ticket'),
      op('map', ['string'], 'Ticket'), op('print', ['void'], 'string')],
    rules: rows.map(([owner, kind, ...args], i) => ({ owner, kind, args, id: 'r' + i,
      source: { file: 'service.tsp', line: i + 1, column: 1 } })),
  });
}
function fails(code, ...rules) {
  const { diagnostics } = build(...rules);
  const diag = diagnostics.find(d => d.code === code);
  assert.ok(diag, code + ' missing ' + JSON.stringify(diagnostics));
  assert.equal(diag.source.file, 'service.tsp');
}
function good(...rules) {
  const output = build(...rules);
  assert.deepEqual(output.diagnostics, []);
  return output;
}

test('две проекции, происхождение, шаги и условие', () => {
  const { data, behavior, metrics } = good(phase(), step(), flow, second, first,
    ['run', 'requires', { gt: [{ path: 'arg.data' }, 0] }]);
  assert.ok(data instanceof MultiDirectedGraph && behavior instanceof MultiDirectedGraph);
  assert.ok(data.hasDirectedEdge('create::result:Ticket', 'run#S.one'));
  assert.ok(data.hasDirectedEdge('run#S.two', 'use::parameters.data'));
  assert.ok(data.hasDirectedEdge('run::parameters.data', 'r5'));
  assert.ok(behavior.hasDirectedEdge('run#S.one', 'run#S.two'));
  assert.ok(behavior.hasDirectedEdge('P.A', 'P.B'));
  assert.equal(metrics.protocols.P.edges, 1);
  assert.doesNotThrow(() => JSON.stringify([data.export(), behavior.export()]));
});

test('протокол, конечные состояния и группировка результатов', () => {
  fails('protocol.initial', ['P', 'protocol', 'Q.A']);
  fails('protocol.terminal', phase(['Q.A']));
  fails('protocol.duplicate', phase(), phase());
  fails('protocol.unreachable', phase());
  fails('protocol.dead-end', phase([]), step());
  fails('transition.terminal', phase(['P.A']), step());
  fails('transition.protocol', phase(), step('P.A', 'Q.B'));
  fails('transition.outcome', phase(), step('P.A', 'P.B', 'Bad'));
  fails('transition.overlap', phase(), step(), step('P.A', 'P.A'));
  const check = { path: 'vars.approved' };
  good(phase(), step('P.A', 'P.A', 'Ticket', {}, check), step('P.A', 'P.B', 'Ticket', { when: { not: check } }));
});

test('порядок, исходы и запреты', () => {
  fails('call.count', call('S.a', 'create', { count: 0 }));
  fails('call.after', second);
  fails('call.site', first, first);
  fails('call.on', first, call('S.b', 'use', { after: 'S.one', on: 'void' }));
  fails('call.on', first, call('S.b', 'use', { after: 'S.one', on: 'Ticket', always: true }));
  fails('call.cycle', call('S.one', 'create', { after: 'S.two' }), second);
  fails('call.parallel', first, second, ['run', 'parallel', 'S.one', 'S.two']);
  fails('call.forbidden', first, ['run', 'forbids', 'create']);
  fails('rule.option', call('S.good', 'use', { ordered: true }));
  fails('rule.option', call('S.good', 'use', { when: true }, true));
  fails('rule.duplicate', first, first);
  good(call('S.one', 'create', { when: { path: 'vars.ok' } }), ['run', 'forbids', 'create', { not: { path: 'vars.ok' } }]);
});

test('сопоставление аргументов с источником и преобразователем', () => {
  fails('flow.site', first, flow);
  fails('flow.result', first, second, ['run', 'flow', 'S.one', 'void', 'S.two', 'use::parameters.data']);
  fails('flow.parameter', first, second, ['run', 'flow', 'S.one', 'Ticket', 'S.two', 'print::parameters.data']);
  fails('flow.order', call('S.one', 'create', { after: 'S.two' }), call('S.two', 'use'), flow);
  const output = call('S.two', 'print'), copy = ['run', 'flow', 'S.one', 'Ticket', 'S.two', 'print::parameters.data'];
  fails('flow.type', first, output, copy);
  fails('flow.field', first, output, [...copy, { field: 'unknown' }]);
  good(first, output, [...copy, { field: 'text' }]);
  const derive = ['run', 'derive', ...copy.slice(2)];
  fails('flow.via', first, output, [...derive, 'use']);
  good(first, output, call('S.map', 'map'), [...derive, 'map']);
});

test('неизвестные пути и противоречивые условия', () => {
  for (const path of ['arg.bad', 'arg.data.text', 'result.x', 'steps.missing.arg']) {
    fails('condition.path', ['run', 'requires', { exists: { path } }]);
  }
  fails('condition.contradiction', ['run', 'requires', { gt: [{ path: 'arg.data' }, 2] }],
    ['run', 'requires', { le: [{ path: 'arg.data' }, 2] }]);
  good(['create', 'ensures', { exists: { path: 'result.text' } }]);
});

test('политики и ресурсные связи', () => {
  const resources = ['reads', 'writes', 'creates', 'invalidates', 'consumes', 'emits', 'handles', 'trigger',
    'acquires', 'releases', 'exclusive', 'atomic', 'authorizedBy'];
  const { behavior, data } = good(...resources.map(kind => ['run', kind, 'Ticket']),
    ['run', 'async'], ['run', 'idempotent'], ['run', 'cancellable'], ['run', 'timeout', 10],
    ['run', 'delivers', 'Ticket', 1], ['run', 'retry', 2], ['run', 'scheduled', 1]);
  assert.ok(data.hasDirectedEdge('resource:Ticket', 'run'));
  assert.ok(behavior.hasDirectedEdge('run', 'resource:Ticket'));
  for (const kind of resources) fails('rule.argument', ['run', kind, 'void']);
  for (const kind of ['retry', 'scheduled', 'timeout']) fails('rule.argument', ['run', kind, 0]);
  fails('rule.argument', ['run', 'delivers', 'Ticket', -1]);
});

test('сложность графа с двумя компонентами, циклом и параллельной дугой', () => {
  const g = new MultiDirectedGraph();
  for (const n of ['a','b','c','d']) g.addNode(n);
  for (const [a,b] of [['a','b'],['a','b'],['b','a'],['b','c']]) g.addDirectedEdge(a,b);
  assert.deepEqual(graphMetrics(g), { nodes: 4, edges: 4, branches: 2, fanIn: 2, fanOut: 2,
    components: 2, scc: 3, cyclic: 1, rank: 2 });
});

test('статическая проверка полей шага, состояний и типов операндов', () => {
  const exists = path => ['run', 'ensures', { exists: { path } }];
  good(first, exists('steps.S.one.result.text'));
  for (const path of ['steps.one.result.text','steps.S.one.result.bad','steps.S.one.arg.bad','steps.S.one.unknown']) {
    fails('condition.path', first, exists(path));
  }
  fails('condition.path', phase(), step(), ['run', 'requires', { inState: 'P.Z' }]);
  fails('condition.type', ['print', 'requires', { gt: [{ path: 'arg.data' }, 0] }]);
  const { diagnostics } = analyzeSpec({
    types: [{ id: 'Age', kind: 'Scalar', base: 'uint32' }],
    operations: [op('read', ['void'], 'Age')],
    rules: [{ id: 'u', owner: 'read', kind: 'requires', args: [{ lt: [{ path: 'arg.data' }, 0] }] }],
  });
  assert.equal(diagnostics[0].code, 'condition.contradiction');
});

test('противоречие перехода с предусловием исключает достижимость', () => {
  const qty = { path: 'arg.data' };
  const out = build(phase(), ['run','requires',{ gt: [qty, 0] }],
    ['run','transition','P.A','P.B','void', {}, { le: [qty, 0] }]);
  assert.ok(out.diagnostics.some(d => d.code === 'condition.contradiction' && d.rule === 'r2'));
  assert.deepEqual(out.metrics.protocols.P.unreachable, ['P.B']);
});

test('обязательное завершение, вызов преобразователя и полный путь ресурса', () => {
  const close = ['run', 'finally', 'use'];
  fails('call.finally', close);
  good(close, first, second);
  const output = call('S.two', 'print');
  const derive = ['run', 'derive', 'S.one', 'Ticket', 'S.two', 'print::parameters.data', 'map'];
  fails('flow.mapper', first, output, derive);
  fails('flow.order', first, output, derive, call('S.map', 'map', { after:'S.two' }));
  good(first, output, derive, call('S.map', 'map', { after:'S.one' }));
  const acquire = ['run','acquires','Ticket'], release = ['use','releases','Ticket'];
  fails('resource.unpaired', acquire);
  fails('resource.unpaired', release);
  good(acquire, release);
  const time = name => ['run', 'ensures', { within: ['create', name, 5] }];
  fails('condition.event', time('noEvent'));
  good(time('use'));
});

test('сверка inState в нужной фазе и неизвестные имена типов', () => {
  const before = state => ['create','requires',{ inState: state }];
  const after = state => ['create','ensures',{ inState: state }];
  good(phase(), step(), before('P.A'), after('P.B'));
  fails('condition.contradiction', phase(), step(), before('P.B'));
  fails('condition.contradiction', phase(), step(), after('P.A'));
  fails('condition.type', ['create', 'ensures', { is: [{ path: 'result' }, 'Unknown'] }]);
  good(['create', 'ensures', { is: [{ path: 'result' }, 'Ticket'] }]);
});

test('пропуск нуля между ветвями, смежные границы и исключение по requires', () => {
  const x = { path: 'arg.data' };
  const branch = (cmp, to) => ['run', 'transition', 'P.A', to, 'void', {}, { [cmp]: [x, 0] }];
  const positive = branch('gt','P.A'), negative = branch('lt','P.B');
  const { diagnostics } = build(phase(), positive, negative);
  const gap = diagnostics.find(d => d.code === 'transition.gap');
  assert.deepEqual(gap.witness, { path: 'arg.data', value: 0 });
  assert.equal(gap.severity,'warning');
  good(phase(), positive, branch('le','P.B'));
  good(phase(), positive, negative, ['run', 'requires', { ne: [x, 0] }]);
});

test('forEach проверяет обязательность массива, адрес параметра и тип элемента', () => {
  function verify({ path = 'arg.cart.items', element = 'string', parameter = 'use::parameters.data',
      optional = false, ...rest } = {}) {
    const input = op('run', ['void'], 'Cart');
    input.parameters[0].name = 'cart';
    return analyzeSpec({ types: [
      { id: 'List', kind: 'Array', element }, { id: 'Cart', kind: 'Model', properties: [
        { name: 'items', type: 'List', optional },
      ] },
    ], operations:[input, op('use', ['void'], 'string')], rules: [
      {id:'c', owner:'run', kind:'call', args:['S.line', 'use', { forEach:path, parameter, ...rest }]},
    ] });
  }
  const valid = verify();
  assert.deepEqual(valid.diagnostics, []);
  assert.ok(valid.data.hasDirectedEdge('run::parameters.cart', 'use::parameters.data'));
  for (const [options, code] of [[{optional:true},'collection'], [{path:'arg.cart'},'collection'],
    [{path:'arg.unknown.items'},'collection'], [{parameter:'run::parameters.cart'},'parameter'],
    [{parameter:null},'parameter'], [{count:2},'count'], [{element:'int32'},'element']]) {
    assert.equal(verify(options).diagnostics[0]?.code, 'call.' + code);
  }
});

test('forEach связывает каждое вхождение в том же порядке и не даёт покрытия пустому списку', async t => {
  const { compileSpec, simulate, parseFeature } = await import('../src/index.mjs');
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = await mkdtemp(join(tmpdir(), 'spec-foreach-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  await writeFile(join(root,'main.tsp'), `import "@spec-validation/contracts";
    using Spec; namespace Order;
    enum Step { line }
    op list(): string[];
    interface Line { process(item:string): void; }
    @call(Step.line, Line.process, {forEach: "arg.items", parameter: Line.process::parameters.item})
    op submit(items:string[]): void;`);
  const ir = await compileSpec({root, entries:['main.tsp']});
  assert.deepEqual(ir.diagnostics, []);
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);
  function run(items, values) {
    const feature = 'Feature: Cart\n Scenario: Submit\n' +
      (items ? '' : 'When I call Order.list() as data\nThen data is string[]\n') +
      'When I call Order.submit(items=' + (items ? JSON.stringify(items) : '$data') + ') as task\n' +
      values.map((value,i) => 'And I call Order.Line.process(item=' + JSON.stringify(value) +
        ') as line' + i + ' at task.Order.Step.line\n').join('') + 'Then task is void';
    const result = parseFeature(feature);
    assert.deepEqual(result.diagnostics, []);
    return simulate(ir, result.scenarios[0]);
  }
  const sequence = ['x','x','y'];
  assert.equal(run(sequence,sequence).scenario.status,'passed');
  assert.equal(run(sequence,['x','y']).diagnostics[0].code,'CALL_COUNT');
  assert.equal(run(sequence,['x','y','x']).diagnostics[0].code,'CALL_ELEMENT');
  assert.equal(run([],[]).scenario.status,'passed');
  assert.deepEqual(run([],[]).scenario.hits.calls,[]);
  assert.equal(run([],['x']).diagnostics[0].code,'CALL_COUNT');
  assert.equal(run(null,[]).scenario.status,'unknown');
});
