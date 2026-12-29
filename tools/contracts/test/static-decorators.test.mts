import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { analyzeSpec, compileSpec } from '../src/index.mjs';
import { predicate } from '../src/coverage.mjs';

async function fixture(t: TestContext, source: string) {
  const root = await mkdtemp(join(tmpdir(), 'spec-decorators-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.tsp'), 'import "@spec-validation/contracts"; using Spec;\n' + source);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  const analysis = analyzeSpec(ir);
  const errors = analysis.diagnostics.filter(d => d.severity === 'error')
    .map(d => [d.code, d.owner, d.source?.file, d.source?.line, d.source?.column]);
  return { ir, errors, ...analysis };
}

test('явные null и false в последнем аргументе @call и @transition сохраняют смысл', async t => {
  for (const [args, value, code] of [
    ['{}', undefined], ['{},true', true], ['{},false', false, 'condition.contradiction'],
    ['{},null', null, 'condition.type'], ['{when:null}', null, 'condition.type'],
  ] as const) {
    const { ir, errors } = await fixture(t, `@protocol(P.A) enum P { A }
enum S { x } op child():void;
@call(S.x, child, ${args})
@transition(P.A, P.A, void, ${args})
op run():void;`);
    assert.deepEqual(ir.rules.slice(1).map(predicate), [value, value]);
    assert.deepEqual(errors, code ? [4, 5].map(line => [code, 'run', 'main.tsp', line, 1]) : []);
  }
});

test('terminal принимает список, after указывает на один шаг и не приводит объект к строке', async t => {
  const source = `@protocol(P.A, string, {terminal:[]}) enum P { A }
enum S { first, second } op child():void;
@transition(P.A, P.A, void)
@call(S.first, child)
@call(S.second, child, {after:S.first})
op run():void;`;
  const good = await fixture(t, source);
  assert.deepEqual(good.diagnostics, []);
  assert.ok(good.behavior.hasDirectedEdge('run#S.first', 'run#S.second'));
  const invalid = await fixture(t, source.replace('terminal:[]', 'terminal:null'));
  assert.deepEqual(invalid.errors, [['protocol.terminal', 'P', 'main.tsp', 2, 1]]);
  for (const value of ['[S.first]', '{toString:"x"}']) {
    const bad = await fixture(t, source.replace('after:S.first', 'after:' + value));
    assert.deepEqual(bad.errors, [['call.after', 'run', 'main.tsp', 6, 1]]);
    assert.equal(bad.behavior.hasDirectedEdge('run#S.first', 'run#S.second'), false);
  }
});

test('некорректный field в каждой передаче данных указывает на свой декоратор', async t => {
  const source = `model Box { id:string; }
enum S { first, second, map }
op child():Box; op consume(y:string):void; op convert(x:string):string;
@call(S.first, child) @call(S.second, consume) @call(S.map, convert)
@flow(S.first, Box, S.second, consume::parameters.y, {field:"id"})
@derive(S.first, Box, S.second, consume::parameters.y, convert, {field:"id"})
@inputFlow(run::parameters.box, S.second, consume::parameters.y, {field:"id"})
@returnFlow(S.first, Box, string, {field:"id"})
op run(box:Box):string;`;
  assert.deepEqual((await fixture(t, source)).diagnostics, []);
  const { errors } = await fixture(t, source.replaceAll('field:"id"', 'field:{toString:"x"}'));
  assert.deepEqual(errors.sort(), [6, 7, 8, 9].map(line => ['flow.field', 'run', 'main.tsp', line, 1]));
});

const first = 'interface First extends A {}', second = 'interface Second extends B {}';
const base = `namespace App;
interface Base<T> { run(x:T):void; }
alias A = Base<{value?:string}>;
alias B = Base<{value:string}>;`;
const calls = `enum S { one, two }
@call(S.one, A.run)
@call(S.two, B.run)
op go():void;`;

test('вызовы разных специализаций ведут к своим операциям при обоих порядках объявлений', async t => {
  const constrained = base.replace('value?:string', '@minLength(1) value:string')
    .replace('B = Base<{', 'B = Base<{@minLength(2) ');
  for (const header of [base, constrained]) for (const declarations of [[first, second], [second, first]]) {
    const { ir, behavior, diagnostics } = await fixture(t, [header, ...declarations, calls].join('\n'));
    assert.deepEqual(diagnostics, []);
    assert.equal(Object.hasOwn(ir.operationAliases, 'App.Base<{ value: string }>.run'), false);
    for (const [site, name] of [['one', 'First'], ['two', 'Second']]) {
      const target = 'App.' + name + '.run';
      const op = ir.operations.find(o => o.id === target)!;
      const parent = 'App.Base<' + op.parameters[0].type + '>';
      assert.equal(ir.operationAliases[parent + '.run'], target);
      assert.ok(ir.structural.hasDirectedEdge('App.' + name, parent));
      assert.ok(ir.structural.hasDirectedEdge(parent, target));
      const edges = behavior.outEdges('App.go#App.S.' + site);
      assert.deepEqual(edges.map(e => [behavior.getEdgeAttribute(e, 'kind'), behavior.target(e)]),
        [['invokes', target]]);
    }
  }
});

test('специализация без наследника не получает чужой метод, однозначный адрес остаётся прежним', async t => {
  const bad = await fixture(t, [base, first, calls].join('\n'));
  assert.deepEqual(bad.errors, [['call.callee', 'App.go', 'main.tsp', 9, 1]]);
  assert.equal(bad.behavior.hasDirectedEdge('App.go#App.S.two', 'App.First.run'), false);
  const good = await fixture(t, [base.replace('Base<{value:string}>', 'A'), first, calls].join('\n'));
  assert.deepEqual(good.diagnostics, []);
  assert.equal(good.ir.operationAliases['App.Base<{ value: string }>.run'], 'App.First.run');
  assert.deepEqual(good.ir.rules.map(r => r.args[1]), ['App.First.run', 'App.First.run']);
});

test('ссылки на метод и параметр сохраняют специализацию через цепочку шаблонов', async t => {
  const source = `namespace App;
interface Base<T> { @requires(true) run(x:T):void; }
interface Link<T> extends Base<T> {}
interface Wrapper<T> extends Link<T> {}
alias ValueA = {value?:string}; alias ValueB = {value:string};
alias A = Base<ValueA>; alias B = Base<ValueB>;
interface First extends Wrapper<ValueA> {}
interface Second extends Wrapper<ValueB> {}
enum S { one, two }
@call(S.one, A.run)
@call(S.two, B.run)
@inputFlow(go::parameters.a, S.one, A.run::parameters.x)
@inputFlow(go::parameters.b, S.two, B.run::parameters.x)
op go(a:ValueA, b:ValueB):void;`;
  const { ir, diagnostics, behavior } = await fixture(t, source);
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(ir.operations.map(o => o.id), ['App.First.run', 'App.Second.run', 'App.go']);
  for (const [site, name, type] of [['one', 'First', 'ValueA'], ['two', 'Second', 'ValueB']]) {
    const target = 'App.' + name + '.run';
    for (const ancestor of ['Base', 'Link', 'Wrapper']) {
      const id = 'App.' + ancestor + '<App.' + type + '>';
      assert.equal(ir.operationAliases[id + '.run'], target);
      assert.ok(ir.structural.hasDirectedEdge(id, target));
    }
    assert.ok(behavior.hasDirectedEdge('App.go#App.S.' + site, target));
    const flow = ir.rules.find(r => r.kind === 'inputFlow' && r.args[1] === 'App.S.' + site);
    assert.equal(flow?.args[2], target + '::parameters.x');
  }
});
