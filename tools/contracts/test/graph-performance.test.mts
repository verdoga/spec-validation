import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { analyzeSpec } from '../src/analysis.mjs';
import { analyzeBoundaries } from '../src/boundaries.mjs';
import { boundaryInputs } from '../src/boundary-types.mjs';
import { exploreBehavior } from '../src/exploration.mjs';
import { sampleAccess, samplePaths, sampleTypes } from '../src/exploration-paths.mjs';
import { inputs } from '../src/exploration-values.mjs';
import { expandImpact } from '../src/impact.mjs';
import { impactWalker } from '../src/impact-walk.mjs';
import { writeJsonReport } from '../src/json-report.mjs';
import { stringDomain } from '../src/string-domain.mjs';

const op = (id: string, parameters: { name: string; type: string }[] = []) => ({ id, parameters, returns: ['void'] });
const rule = (id: string, owner: string, kind: string, ...args: unknown[]) => ({ id, owner, kind, args });
function measure<T>(t: TestContext, label: string, fn: () => T) {
  global.gc?.();
  const start = performance.now(), before = process.memoryUsage().heapUsed;
  const result = fn();
  t.diagnostic(label + ' — ' + Math.round(performance.now() - start) + ' мс, изменение кучи ' +
    Math.round((process.memoryUsage().heapUsed - before) / 1048576) + ' МиБ');
  return result;
}

test('независимые предпосылки, порядок отказов и глубокое условие при прямом вызове', t => {
  for (const n of [200, 1600, 6400]) {
    const parameters = Array.from({ length: n }, (_, i) => ({ name: 'x' + i, type: 'int32' }));
    const rules = parameters.map(({ name }) => rule(name, 'f', 'requires', { ge: [{ path: 'arg.' + name }, 1] }));
    const ir = { operations: [op('f', parameters)], types: [], rules };
    const result = measure(t, n + ' предпосылок', () => analyzeBoundaries(ir));
    assert.equal(result.total, 3 * n);
    assert.equal(result.points.at(-1).path, 'arg.x' + (n - 1));
    const check = { gt: [{ path: 'arg.x0' }, 0] };
    rules.push(rule('after', 'f', 'ensures', check));
    let expr = check;
    for (let i = 0; i < 20000; i++) expr = { not: expr };
    rules.push(rule('deep', 'f', 'requires', expr));
    const partial = analyzeBoundaries(ir);
    assert.deepEqual(partial.points.slice(-3).map(p => p.reason), ['precondition', 'precondition', undefined]);
    assert.deepEqual(partial.unsupported.map(r => [r.rule, r.reason]), [['deep', 'condition.limit']]);
    assert.deepEqual(partial.diagnostics.map(d => d.code), ['condition.limit']);
    if (n === 200) {
      const direct = { ...ir, rules: rules.slice(-1) };
      assert.deepEqual(analyzeSpec(direct).diagnostics.map(d => d.code), ['condition.limit']);
      assert.deepEqual(exploreBehavior(direct).diagnostics.map(d => d.code), ['condition.limit']);
    }
  }
});

test('индекс порядка совпадает с полным обходом для каждой пары, включая разрывы и цикл', () => {
  const n = 21;
  const operations = [op('root'), op('part')];
  const rules = [], edges = [];
  for (let i = 0; i < n; i++) {
    const after = i < 3 ? (i + 1) % 3 : i % 4 === 0 ? undefined : (i - 1) % 6;
    if (after !== undefined) edges.push([after, i]);
    rules.push(rule('c' + i, 'root', 'call', 's' + i, 'part', after === undefined ? {} : { after: 's' + after }));
  }
  const reached = Array.from({ length: n }, (_, i) => {
    const seen = new Set([i]);
    for (const x of seen) for (const [from, to] of edges) if (x === from) seen.add(to);
    return seen;
  });
  const expected = [];
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
    const id = 'p' + i + '-' + j;
    rules.push(rule(id, 'root', 'parallel', 's' + i, 's' + j));
    if (reached[i].has(j) || reached[j].has(i)) expected.push(id);
  }
  const { diagnostics } = analyzeSpec({ types: [], operations, rules });
  assert.equal(diagnostics.filter(d => d.code === 'call.cycle').length, 1);
  assert.deepEqual(diagnostics.filter(d => d.code === 'call.parallel').map(d => d.rule), expected);
});

test('сводки по общим путям совпадают с независимым BFS по каждому выходу и циклу', () => {
  const data = { operations: ['a', 'b', 'c'], invocations: { a: [{ scenario: 'one' }], c: [{ scenario: 'one' }] },
    rules: [{ id: 'check', owner: 'c', condition: true }], flows: [],
    dependencies: [['u', 'v'], ['w', 'v'], ['v', 'field'], ['field', 'a'], ['field', 'b'],
      ['b', 'v'], ['p', 'q'], ['q', 'p']].map(([source, target]) => ({ source, target, graph: 'structural' })) };
  data.dependencies.push({ source: 'a', target: 'c', graph: 'behavior', kind: 'call', rule: 'check' });
  const index = impactWalker(data);
  for (const target of ['u', 'p', 'w', 'q', 'v', 'field', 'a', 'b', 'c', 'u']) {
    const detail = impactWalker(data).details(target);
    const { counts } = index.walk(target);
    for (const [name, count] of Object.entries(counts)) assert.equal(count, detail[name].length, target + ' ' + name);
  }
  assert.equal(data.dependencies.filter(index.visited).length, data.dependencies.length);
});

test('одна развёрнутая строка с 20 000 операциями не требует массива из 200 млн рёбер', t => {
  const operations = Array.from({ length: 20000 }, (_, i) => 'op' + i);
  const dependencies = operations.slice(1).map((target, i) => ({
    source: operations[i], target, graph: 'behavior', kind: 'call',
  }));
  const saved = { mode: 'compact', results: [{ target: operations[0] }], operations, dependencies,
    invocations: {}, rules: [], flows: [] };
  const full = measure(t, '20 000 операций', () => expandImpact(saved, operations[0]));
  assert.equal(full.paths.length, operations.length);
  assert.deepEqual(full.direct, [operations[0]]);
  assert.deepEqual(full.paths[0].steps, []);
  assert.deepEqual(full.paths.at(-1).steps, dependencies);
  assert.equal(JSON.parse(JSON.stringify(full.paths[200])).steps.length, 200);
});

test('все префиксы наблюдаемой трассы и все ловушки сохраняются при нулевом бюджете', t => {
  const n = 5000;
  const members = Array.from({ length: n + 1 }, (_, i) => 'P.X' + i);
  const rules = [rule('p', 'P', 'protocol', members[0], undefined, { terminal: ['P.Finish'] })];
  const steps = [], operations = [];
  for (let i = 0; i < n; i++) {
    const id = 'step' + i;
    operations.push(op(id));
    rules.push(rule('r' + i, id, 'transition', members[i], members[i + 1], 'void'));
    steps.push({ action: 'call', op: id, alias: id, parameters: [], expected: { type: 'void' } });
  }
  const ir = { types: [{ id: 'P', kind: 'Enum', members: [...members, 'P.Finish'] }], operations, rules };
  const scenarios = [{ id: 'observed', status: 'passed', steps }];
  const { reachability, counterexamples } = measure(t, n + ' префиксов', () =>
    exploreBehavior(ir, { boundaries: {}, scenarios, budget: 0 }));
  assert.equal(reachability.confirmed, n + 1);
  assert.equal(reachability.unreachable, 1);
  assert.equal(counterexamples.total, n + 1);
  const paths = reachability.protocols.P.paths;
  assert.equal(paths['P.X100'].steps.length, 100);
  assert.equal(paths['P.X100'].steps.at(-1).operation, 'step99');
  const end = counterexamples.results.at(-1);
  assert.equal(end.reason, 'dead-end');
  assert.equal(end.length, n);
  assert.equal(end.scenario, 'observed');
  assert.deepEqual(end.steps, paths[members.at(-1)].steps);
});

test('синтетические контрпримеры различают исходный ключ и чужое состояние', () => {
  const operations = [op('try', [{ name: 'id', type: 'int32' }])];
  for (const instances of [false, true]) {
    const types = ['P', 'Q'].map(id => ({ id, kind: 'Enum', members: [id + '.Start', id + '.End'] }));
    const rules = types.map(({ id }) => rule(id, id, 'protocol', id + '.Start', 'int32', { instances }));
    rules.push(rule('a', 'try', 'transition', 'P.Start', 'P.End', 'void', { when: false }),
      rule('b', 'try', 'transition', 'P.Start', 'P.Start', 'void', { when: false }),
      rule('pre', 'try', 'requires', { inState: 'P.Start' }));
    const run = () => exploreBehavior({ types, operations, rules }, { boundaries: {} });
    const good = run();
    assert.equal(good.reachability.independent, true);
    assert.deepEqual(good.counterexamples.results.map(r => r.code), ['exploration.gap']);
    rules.at(-1).args[0] = { inState: 'Q.End' };
    const blocked = run();
    assert.equal(blocked.reachability.independent, false);
    assert.equal(blocked.counterexamples.total, 0);
    rules.at(-1).args[0] = { inState: 'Q.Start' };
    assert.deepEqual(run().counterexamples.results.map(r => r.code), ['exploration.gap']);
  }
});

test('выборка большого перечисления и тысяч длин массива останавливается по лимиту значений', () => {
  const values = Array.from({ length: 150000 }, (_, i) => 'v' + i);
  const types = [{ id: 'Tag', kind: 'Enum', members: values, values },
    { id: 'List', kind: 'Array', element: 'int32' }];
  const operation = op('f', [{ name: 'tag', type: 'Tag' }, { name: 'list', type: 'List' }]);
  const points = Array.from({ length: 4000 }, (_, i) => ({
    operation: 'f', path: 'arg.list', value: i + 1, measure: 'items', available: true,
  }));
  const limited = new Set(), details = [];
  const sample = inputs({ types, operations: [operation], rules: [] }, { points }, false, limited, new Map(), details);
  const { args } = sample(operation);
  assert.equal(args.length, 32);
  assert.deepEqual(args[0], { tag: values[0], list: [] });
  assert.deepEqual(details.filter(x => x.limit === 'values').map(x => x.path), ['arg.tag', 'arg.list']);
  assert.deepEqual([...limited], ['values', 'combinations']);
});

test('выборка читает граничные подсказки по операции, сохраняя адреса коллекций и общие ключи', () => {
  const start = op('start', [{ name: 'id', type: 'int32' }, { name: 'values', type: 'List' }]);
  const finish = op('finish', [{ name: 'id', type: 'int32' }]);
  const types = [
    { id: 'List', kind: 'Array', element: 'Element' },
    { id: 'Element', kind: 'Union', variants: ['Pair', 'boolean'] },
    { id: 'Pair', kind: 'Tuple', elements: ['int32', 'int32'] },
  ];
  const rules = [rule('p', 'P', 'protocol', 'P.Start', 'int32'),
    rule('a', 'start', 'transition', 'P.Start', 'P.Middle', 'void'),
    rule('b', 'finish', 'transition', 'P.Middle', 'P.End', 'void')];
  const point = (operation: string, path: string, value: number) => ({
    operation, path, value, available: true, measure: 'value' as const,
  });
  const local = point('start', 'item', 9);
  boundaryInputs.set(local, [{ path: 'arg.values.*.1', measure: 'value' }]);
  const unused = { ...point('unused', '', 0), get path(): string { throw new Error('Подсказка другой операции'); } };
  const points = [point('start', 'arg.values.3.1', 7), unused, point('finish', 'arg.id', 11),
    point('start', 'arg.values[]<Pair>[0]', 8), local];
  const sample = inputs({ types, operations: [start, finish, op('unused')], rules }, { points }, false, new Set());
  const { args } = sample(start);
  assert.deepEqual(args.slice(0, 3), [
    { id: 11, values: [] },
    { id: 0, values: [] },
    { id: 11, values: [[8, 9], [8, 9], [8, 9], [8, 7]] },
  ]);
  assert.deepEqual(sample(finish).args[0], { id: 11 });
});

test('поиск пути в общих элементах объединений обходится без произведения ветвей', () => {
  const width = 1000, types = new Map();
  for (let i = 0; i < 3; i++) {
    const variants = Array.from({ length: width }, (_, j) => `A${i}_${j}`);
    types.set('U' + i, { kind: 'Union', variants });
    for (const variant of variants) types.set(variant, { kind: 'Array', element: i === 2 ? 'int32' : 'U' + (i + 1) });
  }
  const paths = samplePaths(sampleTypes(types), 6, 4096, 4094)(op('f', [{ name: 'x', type: 'U0' }]));
  const address = 'arg.x.0.0.0';
  // Считаем чтения индекса из адреса, чтобы проверка не зависела от времени выполнения.
  let reads = 0;
  const counted = Object.assign(new String(address), {
    slice(start: number, end: number) {
      assert.ok(++reads <= 3 * width + 10);
      return address.slice(start, end);
    },
  });
  assert.equal(paths(counted as unknown as string), sampleAccess.value);
  assert.equal(paths('arg.x.0.0.4095'), 0);
  assert.equal(paths('arg.x.0.00.0'), 0);
  assert.equal(paths('arg.x.0.0.0.extra'), 0);
  assert.equal(paths('arg.x<A0_0>[]<A1_0>[]<A2_0>[]'), sampleAccess.value);
  assert.equal(paths('arg.x<A0_missing>[]<A1_0>[]<A2_0>[]'), 0);
  assert.equal(paths(address), sampleAccess.value);
});

test('общий узел учитывает позицию в адресе и больший остаток работы', () => {
  const types = new Map([
    ['Offsets', { kind: 'Model', properties: [{ name: 'a', type: 'Shared' }, { name: 'a.b', type: 'Shared' }] }],
    ['Work', { kind: 'Model', properties: [{ name: 'a.b', type: 'Long' }, { name: 'a', type: 'Short' }] }],
    ['Long', { kind: 'Model', properties: [{ name: 'c', type: 'Shared' }] }],
    ['Short', { kind: 'Model', properties: [{ name: 'b.c', type: 'Shared' }] }],
    ['Shared', { kind: 'Model', properties: [{ name: 'deep', type: 'Leaf' }] }],
    ['Leaf', { kind: 'Model', properties: [{ name: 'leaf', type: 'int32' }] }],
  ]);
  const paths = samplePaths(sampleTypes(types), 6, 8, 4094);
  const offsets = paths(op('f', [{ name: 'x', type: 'Offsets' }]));
  const work = paths(op('f', [{ name: 'x', type: 'Work' }]));
  assert.equal(offsets('arg.x.a.b.deep.leaf'), sampleAccess.value);
  assert.equal(work('arg.x.a.b.c.deep.leaf'), sampleAccess.value);
  assert.equal(work('arg.x.a.b.c.deep.missing'), 0);
});

test('длинная цепочка ограничений строки и глубокий поток JSON обходятся без рекурсии', async () => {
  const chain = Array(150000).fill({ minLength: 2 });
  assert.equal(stringDomain(chain).probe().value, 'xx');
  chain.push({ maxLength: 1 });
  assert.equal(stringDomain(chain).probe().status, 'impossible');
  let deep = '😀';
  for (let i = 0; i < 40000; i++) deep = [deep];
  let encoded = '';
  const sink = () => new Writable({ write(chunk, _, done) { encoded += chunk.toString(); done(); } });
  await writeJsonReport({ deep }, sink());
  assert.equal(encoded, '{"deep":' + '['.repeat(40000) + '"😀"' + ']'.repeat(40000) + '}\n');
  const cyclic = {};
  cyclic.loop = cyclic;
  await assert.rejects(writeJsonReport(cyclic, sink()), TypeError);
});
