import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyzeSpec } from '../src/analysis.mjs';
import { compileSpec } from '../src/compiler.mjs';
import { parseFeature } from '../src/gherkin.mjs';
import { simulate } from '../src/trace.mjs';

const path = (name: string) => ({ path: 'arg.' + name });
const eq = (name: string, x: unknown) => ({ eq: [path(name), x] });
const bool = (name: string) => ({ name, type: 'boolean' });
const pair = [bool('a'), bool('b')];
const a = path('a'), b = path('b');

function check(parameters, guards, { types = [], required = [], outcomes, returns = ['void'] } = {}) {
  const { diagnostics } = analyzeSpec({
    types: [{ id: 'P', kind: 'Enum', members: ['P.Start'] }, ...types],
    operations: [{ id: 'run', parameters, returns }],
    rules: [
      { id: 'p', owner: 'P', kind: 'protocol', args: ['P.Start'] },
      ...required.map((expr, i) => ({ id: 'r' + i, owner: 'run', kind: 'requires', args: [expr] })),
      ...guards.map((expr, i) => ({
        id: 'g' + i, owner: 'run', kind: 'transition',
        args: ['P.Start', 'P.Start', outcomes?.[i] ?? 'void', {}, expr],
      })),
    ],
  });
  return diagnostics;
}

test('пропуск выявляется в группе, а не для каждой отдельной ветви или другого исхода', () => {
  const guards = [a, { and: [{ not: a }, b] }];
  const [gap] = check(pair, guards);
  assert.equal(gap.code, 'transition.gap');
  assert.deepEqual(gap.witness, { arg: { a: false, b: false } });
  assert.deepEqual(check(pair, guards, { required: [{ or: [a, b] }] }), []);
  assert.deepEqual(check(pair, [a]), []);
  assert.deepEqual(check(pair, [a, a], { returns: ['true', 'false'], outcomes: ['true', 'false'] }), []);
  assert.deepEqual(check(pair, [a, { not: a }]), []);
});

test('пересечение получает собственное свидетельство только на допустимых входах', () => {
  const [gap, overlap] = check(pair, [a, b]);
  assert.equal(gap.code, 'transition.gap');
  assert.equal(overlap.code, 'transition.overlap');
  assert.equal(overlap.severity, 'warning');
  assert.equal(overlap.transitionOverlap.status, 'confirmed');
  assert.equal(overlap.transitionOverlap.reason, 'common-input');
  assert.deepEqual(overlap.witness, { arg: { a: true, b: true } });
  assert.deepEqual(check(pair, [a, b], { required: [{ xor: [a, b] }] }), []);
  assert.deepEqual(check(pair, [a, { eq: [{ div: [1, 0] }, 1] }]), []);
  const [always] = check([{ name: 's', type: 'string' }], [true, eq('s', 'abc')]);
  assert.equal(always.code, 'transition.overlap');
  assert.equal(always.severity, 'error');
  assert.deepEqual(always.witness, { path: 'arg.s', value: 'abc' });
  assert.deepEqual(check([{ name: 's', type: 'string', maxLength: 2 }], [true, eq('s', 'abc')]), []);
});

test('общий вход включает обязательные аргументы за пределами охран', () => {
  const [gap, overlap] = check([...pair, bool('required')], [a, b]);
  assert.equal(gap.code, 'transition.gap');
  assert.deepEqual(gap.witness, { arg: { a: false, b: false, required: false } });
  assert.equal(overlap.transitionOverlap.status, 'confirmed');
  assert.deepEqual(overlap.witness, { arg: { a: true, b: true, required: false } });
  const types = [{ id: 'Document', kind: 'Model', properties: [{ name: 'name', type: 'string' }] }];
  const [possibleGap, unresolved] = check([...pair, { name: 'document', type: 'Document' }], [a, b], { types });
  assert.equal(possibleGap.code, 'transition.gap');
  assert.equal(possibleGap.reason, 'incomplete-input');
  assert.equal(possibleGap.witness, undefined);
  assert.deepEqual(possibleGap.value, { arg: { a: false, b: false } });
  assert.equal(unresolved.transitionOverlap.status, 'unknown');
  assert.equal(unresolved.witness, undefined);
});

test('перечисление со значениями, объединение, литерал и унаследованные границы целого', () => {
  const types = [
    { id: 'Mode', kind: 'Enum', members: ['Mode.A', 'Mode.B'], values: [10, 20] },
    { id: 'Choice', kind: 'Union', variants: ['"x"', 'null'] },
    { id: 'Scale', kind: 'Scalar', base: 'int32', minValueExclusive: 0 },
    { id: 'Size', kind: 'Scalar', base: 'Scale', maxValueExclusive: 4 },
  ];
  const params = [{ name: 'mode', type: 'Mode' }, { name: 'choice', type: 'Choice' },
    { name: 'ok', type: 'true' }, { name: 'n', type: 'Size', maxValue: 2 }];
  const guards = [eq('mode', 10), { and: [eq('mode', 20),
    { or: [eq('choice', 'x'), { not: path('ok') }, { lt: [path('n'), 2] }] }] }];
  const result = check(params, guards, { types });
  assert.deepEqual(result.map(d => d.code), ['transition.gap']);
  assert.deepEqual(result[0].witness, { arg: { mode: 20, choice: null, ok: true, n: 2 } });
  assert.deepEqual(check(params, guards, { types, required: [{ ne: [path('n'), 2] }] }), []);
  assert.deepEqual(check(params, [eq('mode', 10), eq('mode', 20)], { types }), []);
});

test('широкие целые проверяются на границах, в узком диапазоне проверяется каждая точка', () => {
  const x = path('x');
  const guards = [{ lt: [x, 500001] }, { gt: [x, 500001] }];
  const [gap] = check([{ name: 'x', type: 'uint32' }], guards);
  assert.deepEqual(gap.witness, { path: 'arg.x', value: 500001 });
  const square = { mul: [x, x] };
  const [inside] = check([{ name: 'x', type: 'int32', minValue: 0, maxValue: 100 }],
    [{ lt: [square, 196] }, { gt: [square, 196] }]);
  assert.deepEqual(inside.witness, { path: 'arg.x', value: 14 });
});

test('бюджет рассчитывается до декартова произведения и до запуска проверок', () => {
  const params = Array.from({ length: 60 }, (_, i) => bool('p' + i));
  const all = { and: params.map(p => path(p.name)) };
  const [large] = check(params, [all, { not: all }]);
  assert.equal(large.code, 'transition.limit');
  assert.equal(large.severity, 'warning');
  assert.equal(large.reason, 'combinations');
  assert.equal(large.checked, 0);
  const cost = { and: Array.from({ length: 120 }, (_, i) => path('p' + i % 10)) };
  const [heavy] = check(params.slice(0, 10), [cost, { not: cost }]);
  assert.equal(heavy.code, 'transition.limit');
  assert.equal(heavy.reason, 'work');
  assert.equal(heavy.checked, 0);
});

test('тысячи разных равенств проверяются по индексу, виден пропуск у последнего значения', () => {
  const n = 5000;
  const params = [{ name: 'x', type: 'int32', minValue: 0, maxValue: n - 1 }];
  const guards = Array.from({ length: n }, (_, i) => eq('x', i));
  assert.deepEqual(check(params, guards), []);
  const [gap] = check(params, guards.slice(0, -1));
  assert.equal(gap.code, 'transition.gap');
  assert.deepEqual(gap.witness, { path: 'arg.x', value: n - 1 });
});

test('вне конечных доменов сохраняется проверка безусловной охраны и противоположных условий', () => {
  const unknown = { path: 'vars.flag' };
  const [conflict] = check([], [unknown, true]);
  assert.equal(conflict.code, 'transition.overlap');
  assert.equal(conflict.severity, 'warning');
  assert.equal(conflict.transitionOverlap.status, 'unknown');
  assert.ok(!conflict.witness);
  assert.deepEqual(check([], [unknown, { not: unknown }]), []);
  const [maybe] = check([], [unknown, { path: 'vars.other' }]);
  assert.equal(maybe.code, 'transition.overlap');
  assert.equal(maybe.severity, 'warning');
  assert.equal(maybe.transitionOverlap.reason, 'enumeration-unavailable');
  assert.ok(!maybe.witness);
});

test('пример справки показывает конкретный пропущенный вход и отказ протокола', async t => {
  const page = await readFile(new URL('../../../docs/contracts/graphs/guards.md', import.meta.url), 'utf8');
  const source = page.match(/```typespec\n([\s\S]*?)\n```/)[1];
  const feature = page.match(/```gherkin\n([\s\S]*?)\n```/)[1];
  const root = await mkdtemp(join(tmpdir(), 'spec-guards-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.tsp'), source);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  const result = analyzeSpec(ir);
  assert.deepEqual(result.diagnostics.map(d => d.code), ['transition.gap']);
  assert.deepEqual(result.diagnostics[0].witness, { arg: { a: false, b: false } });
  const { scenarios, diagnostics } = parseFeature(feature);
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(scenarios.map(s => simulate(ir, s).scenario.status), ['passed', 'negative']);
});

test('свидетельство пропуска и пересечения должно пройти инвариант параметра', async t => {
  const root = await mkdtemp(join(tmpdir(), 'spec-guards-self-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.tsp'), `import "@spec-validation/contracts";
    using Spec;
    namespace Gate;
    @protocol(Phase.On) enum Phase { On }
    const a = #{path: "arg.a"};
    const b = #{path: "arg.b"};
    const currentValue = #{path: "self"};
    @transition(Phase.On, Phase.On, void, {}, a)
    @transition(Phase.On, Phase.On, void, {}, #{and: #[#{not: a}, b]})
    op complete(@invariant(currentValue) a: boolean, b: boolean): void;
    @transition(Phase.On, Phase.On, void, {}, #{not: a})
    @transition(Phase.On, Phase.On, void, {}, b)
    op disjoint(@invariant(currentValue) a: boolean, b: boolean): void;
    @transition(Phase.On, Phase.On, void, {}, a)
    @transition(Phase.On, Phase.On, void, {}, b)
    op overlap(@invariant(currentValue) a: boolean, b: boolean): void;
    @transition(Phase.On, Phase.On, void, {}, a)
    @transition(Phase.On, Phase.On, void, {}, b)
    op unavailable(a: boolean, b: boolean, @invariant(#{gt: #[#{div: #[currentValue, 0]}, 1]}) n: int32): void;
    @transition(Phase.On, Phase.On, void, {}, a)
    @transition(Phase.On, Phase.On, void, {}, b)
    op third(a: boolean, b: boolean, @invariant(currentValue) c: boolean): void;`);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  const { diagnostics } = analyzeSpec(ir);
  const rows = (owner: string) => diagnostics.filter(d => ir.rules.find(r => r.id === d.rule)?.owner === 'Gate.' + owner);
  assert.deepEqual(rows('complete'), []);
  assert.deepEqual(rows('disjoint').map(d => d.code), ['transition.gap']);
  assert.deepEqual(rows('disjoint')[0].witness.arg, { a: true, b: false });
  assert.deepEqual(rows('overlap').map(d => d.code), ['transition.overlap']);
  assert.deepEqual(rows('overlap')[0].witness.arg, { a: true, b: true });
  assert.deepEqual(rows('unavailable'), []);
  assert.deepEqual(rows('third').map(d => d.code), ['transition.gap', 'transition.overlap']);
  assert.ok(rows('third').every(d => d.witness.arg.c === true));
  const { scenarios } = parseFeature(`Feature: Gate
    Scenario: Invalid example
      When I call Gate.complete(a=false,b=false) as x
      Then violation INVARIANT_FAILED
    Scenario: Valid example
      When I call Gate.disjoint(a=true,b=false) as x
      Then violation TRANSITION_FORBIDDEN`);
  assert.deepEqual(scenarios.map(s => simulate(ir, s).scenario.status), ['negative', 'negative']);
});

test('Охраны проверяют унаследованный скаляр за 64 уровнями и ограничивают общую работу', () => {
  const types = Array.from({ length: 76 }, (_, i) => ({
    id: 'I' + i, kind: 'Scalar', base: i ? 'I' + (i - 1) : 'int32',
  }));
  types[0].minValue = 1;
  types[40].maxValue = 3;
  const parameters = [{ name: 'x', type: 'I75' }];
  const gaps = check(parameters, [eq('x', 1), eq('x', 3)], { types });
  assert.deepEqual(gaps.map(d => [d.code, d.witness]), [['transition.gap', { path: 'arg.x', value: 2 }]]);
  assert.deepEqual(check(parameters, [eq('x', 1), eq('x', 2), eq('x', 3)], { types }), []);
  types[40].maxValue = 4000;
  const [limit] = check(parameters, [eq('x', 1), eq('x', 2)], { types });
  assert.equal(limit.code, 'transition.limit');
  assert.equal(limit.reason, 'work');
});
