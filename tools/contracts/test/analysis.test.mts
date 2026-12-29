import test from 'node:test';
import assert from 'node:assert/strict';
import { MultiDirectedGraph } from 'graphology';
import { analyzeSpec, graphMetrics } from '../src/analysis.mjs';

const phase = (terminal = ['P.B']) => ['P', 'protocol', 'P.A', 'string', { terminal }];
const step = (from = 'P.A', to = 'P.B', result = 'Ticket', ...options: unknown[]) =>
  ['create', 'transition', from, to, result, ...options];
const call = (site: string, op: string, ...options: unknown[]) => ['run', 'call', site, op, ...options];
const first = call('S.one', 'create'), second = call('S.two', 'use', { after: 'S.one', on: 'Ticket', count: 1 });
const flow = ['run', 'flow', 'S.one', 'Ticket', 'S.two', 'use::parameters.data'];
const op = (id: string, returns: string[], p?: string) => ({ id, returns, parameters: p ? [{ name: 'data', type: p }] : [] });

function build(...rows: unknown[][]) {
  return analyzeSpec({
    types: [{ id: 'P', kind: 'Enum', members: ['P.A', 'P.B'] },
      { id: 'Ticket', kind: 'Model', properties: [{ name: 'text', type: 'string' }] }],
    operations: [op('create', ['Ticket']), op('run', ['void'], 'int32'), op('use', ['void'], 'Ticket'),
      op('map', ['string'], 'Ticket'), op('print', ['void'], 'string')],
    rules: rows.map(([owner, kind, ...args], i) => ({ owner, kind, args, id: 'r' + i,
      source: { file: 'service.tsp', line: i + 1, column: 1 } })),
  });
}
function fails(code: string, ...rules: unknown[][]) {
  const { diagnostics } = build(...rules);
  const diag = diagnostics.find(d => d.code === code);
  assert.ok(diag, code + ' missing ' + JSON.stringify(diagnostics));
  assert.equal(diag.source.file, 'service.tsp');
}
function good(...rules: unknown[][]) {
  const output = build(...rules);
  assert.deepEqual(output.diagnostics, []);
  return output;
}

test('неизвестный владелец сохраняет все зависимые пути и независимые ошибки условия', () => {
  const exists = (path: string) => ({ exists: { path } });
  const { diagnostics } = build(
    ['absent', 'call', 'S.check', 'print'],
    ['absent', 'ensures', { and: [
      exists('arg.data'), exists('arg.data'), exists('result.value'),
      { forAll: [{ path: 'arg.rows' }, exists('item.text')] },
      { literal: true }, exists('parent.id'), exists('self.value'),
      exists('steps.S.check.arg.data'), exists('steps.S.check.arg.missing'), exists('arg..data'),
      { typo: true }, {}, { eq: [true] }, { gt: [{ count: true }, 0] },
    ] }],
    ['run', 'ensures', exists('arg.missing')]);
  const [call, rule] = diagnostics;
  assert.deepEqual([call.code, call.uncheckedPaths], ['rule.owner', []]);
  assert.deepEqual([rule.code, rule.severity, rule.rule, rule.owner], ['rule.owner', 'error', 'r1', 'absent']);
  assert.deepEqual(rule.uncheckedPaths.map(x => x.path),
    ['arg.data', 'arg.data', 'result.value', 'arg.rows', 'arg.rows.0.text']);
  assert.equal(rule.uncheckedPaths.at(-1).selector, 'arg.rows.*.text');
  assert.equal(new Set([call.id, rule.id, ...rule.uncheckedPaths.map(x => x.id)]).size, 7);
  for (const path of rule.uncheckedPaths) {
    assert.equal(path.status, 'unchecked');
    assert.deepEqual(path.dependsOn, [rule.id]);
  }
  const independent = diagnostics.slice(2);
  assert.deepEqual(independent.map(d => d.code).sort(), ['condition.arity', 'condition.operator',
    ...Array(5).fill('condition.path'), 'condition.shape', 'condition.type']);
  for (const path of ['parent.id', 'self.value', 'steps.S.check.arg.missing', 'arg.missing']) {
    assert.ok(independent.some(d => d.code === 'condition.path' && d.message.endsWith('путь ' + path)));
  }
  assert.equal(independent.at(-1).rule, 'r2');
});

test('у модели и параметра без владельца откладывается лишь self, включая повторные правила', () => {
  const subject = { kind: 'ModelProperty', model: 'run::parameters', name: 'entry', type: 'string' };
  const self = { path: 'self.name' };
  const ir = { types: [], operations: [], rules: [
    { id: 'model', owner: 'Row', subject: { kind: 'Model', type: 'Row' }, kind: 'invariant',
      args: [{ and: [{ exists: self }, { exists: { path: 'arg.value' } }] }] },
    { id: 'first', owner: 'run::parameters.entry', subject, kind: 'invariant', args: [{ exists: self }] },
    { id: 'next', owner: 'run::parameters.entry', subject, kind: 'invariant', args: [{ absent: self }] },
  ] };
  const { diagnostics } = analyzeSpec(ir);
  assert.deepEqual(diagnostics.map(d => d.code), ['rule.owner', 'rule.owner', 'rule.owner', 'condition.path']);
  for (const error of diagnostics.slice(0, 3)) {
    assert.deepEqual(error.uncheckedPaths.map(p => [p.path, p.dependsOn]), [['self.name', [error.id]]]);
  }
  assert.match(diagnostics.at(-1).message, /arg\.value/);
  ir.types.push({ id: 'Row', kind: 'Model', properties: [{ name: 'name', type: 'string' }] });
  ir.operations.push({ id: 'run', parameters: [{ name: 'entry', type: 'string' }], returns: ['void'] });
  assert.deepEqual(analyzeSpec(ir).diagnostics.map(d => [d.rule, d.code]),
    [['model', 'condition.path'], ['first', 'condition.path'], ['next', 'condition.path']]);
});

test('лимит времени и forEach не теряют ошибки формы и чужого источника без операции', () => {
  const inputs = (forEach: unknown) => ['missing', 'call', 'S.read', 'print', { parameter: 'print::parameters.data', forEach }];
  const { diagnostics } = build(['missing', 'timeout', { path: 'arg.limit' }],
    inputs({ map: [{ path: 'arg.items' }, { path: 'item.text' }] }));
  assert.deepEqual(diagnostics.map(d => [d.code, d.uncheckedPaths?.map(p => p.path)]),
    [['rule.owner', ['arg.limit']], ['rule.owner', ['arg.items', 'arg.items.0.text']]]);
  fails('call.collection', inputs('result.values'));
  fails('call.collection', inputs({ map: [{ path: 'arg.items' }, { path: 'old.data.unknown' }] }));
  fails('call.element', inputs({ map: [{ path: 'arg.items' }, 42] }));
});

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
  const exists = (path: string) => ['run', 'ensures', { exists: { path } }];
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
  const time = (name: string) => ['run', 'ensures', { within: ['create', name, 5] }];
  fails('condition.event', time('noEvent'));
  good(time('use'));
});

test('сверка inState в нужной фазе и неизвестные имена типов', () => {
  const before = (state: string) => ['create','requires',{ inState: state }];
  const after = (state: string) => ['create','ensures',{ inState: state }];
  good(phase(), step(), before('P.A'), after('P.B'));
  fails('condition.contradiction', phase(), step(), before('P.B'));
  fails('condition.contradiction', phase(), step(), after('P.A'));
  fails('condition.type', ['create', 'ensures', { is: [{ path: 'result' }, 'Unknown'] }]);
  good(['create', 'ensures', { is: [{ path: 'result' }, 'Ticket'] }]);
});

test('пропуск нуля между ветвями, смежные границы и исключение по requires', () => {
  const x = { path: 'arg.data' };
  const branch = (cmp: string, to: string) => ['run', 'transition', 'P.A', to, 'void', {}, { [cmp]: [x, 0] }];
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
  function run(items: string[] | undefined, values: string[]) {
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
