import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { compileSpec } from '../src/compiler.mjs';
import { conditionArgumentLimits, conditionDag, conditionInterner, restoreConditionDag,
  type ConditionArgument } from '../src/condition-dag.mjs';
import { conditionOrigin } from '../src/condition-origin.mjs';
import { defaultLimits, normalizeLimits, withComputeLimits } from '../src/compute-limits.mjs';
import { inspect } from '../src/expression-check.mjs';
import { fingerprint, readPreparedModel, writePrepared } from '../src/prepared-cache.mjs';
import { checkTiming } from '../src/timing.mjs';

test('Интернирование сохраняет порядок полей, позиции, знак нуля и прототип', () => {
  const empty = Object.assign(Object.create(null), { b: 1, a: 2 });
  const protoKey = Object.fromEntries([['__proto__', { literal: true }]]);
  const sparse = new Array<ConditionArgument>(2);
  sparse[1] = null;
  const input = [{ b: 1, a: 2 }, { a: 2, b: 1 }, { b: 1, a: 2 }, empty,
    { n: -0 }, { n: 0 }, [true, false], [false, true], sparse, [null, null], protoKey];
  const [first, reversed, repeat, nullPrototype, negative, positive, forward, backward, holes, dense, field] =
    conditionInterner().intern(input) as typeof input;

  assert.equal(first, repeat);
  assert.notEqual(first, reversed);
  assert.deepEqual(Object.keys(first), ['b', 'a']);
  assert.deepEqual(Object.keys(reversed), ['a', 'b']);
  assert.notEqual(first, nullPrototype);
  assert.equal(Object.getPrototypeOf(nullPrototype), null);
  assert.notEqual(positive, negative);
  assert.ok(Object.is(negative.n, -0));
  assert.ok(Object.is(positive.n, 0));
  assert.notEqual(forward, backward);
  assert.deepEqual(forward, [true, false]);
  assert.deepEqual(backward, [false, true]);
  assert.notEqual(holes, dense);
  assert.equal(holes.length, 2);
  assert.equal(Object.hasOwn(holes, 0), false);
  assert.equal(Object.hasOwn(dense, 0), true);
  assert.equal(Object.getPrototypeOf(field), Object.prototype);
  assert.deepEqual(Object.getOwnPropertyDescriptor(field, '__proto__')?.value, { literal: true });
  assert.ok(input.every(node => conditionDag(node) && Object.isFrozen(node)));
});

test('Восстановление пересчитывает метаданные каждого контейнера и сохраняет повторы', () => {
  const leaf = { literal: 'abc' };
  const shared = { and: [leaf, leaf] };
  const restored = structuredClone({ when: shared });
  assert.equal(conditionDag(restored), undefined);
  restoreConditionDag(restored);

  assert.deepEqual(conditionDag(restored), { expandedNodes: 7, expandedText: 27, depth: 4 });
  assert.deepEqual(conditionDag(restored.when), { expandedNodes: 6, expandedText: 23, depth: 3 });
  assert.deepEqual(conditionDag(restored.when.and[0]), { expandedNodes: 2, expandedText: 10, depth: 1 });
  assert.equal(restored.when.and[0], restored.when.and[1]);
  assert.ok(Object.isFrozen(restored.when.and));
  assert.equal(conditionDag(restored.when.and[0].literal), undefined);
});

test('Проверка DAG блокирует циклы, слишком большие аргументы и некорректные дескрипторы', () => {
  const cycle: { child?: ConditionArgument } = {};
  cycle.child = cycle;
  const grow = (leaf: ConditionArgument, levels: number, next: (child: ConditionArgument) => ConditionArgument) => {
    for (let i = 0; i < levels; i++) leaf = next(leaf);
    return leaf;
  };
  const chain = grow({}, conditionArgumentLimits.depth + 1, child => ({ child }));
  const expansion = grow({ literal: true }, 30, child => ({ and: [child, child] }));
  const text = grow('x'.repeat(5000), 12, child => [child, child]);
  const wide = Array.from({ length: conditionArgumentLimits.edges + 1 }, (_, i) => i);
  const complex = [[...wide.slice(0, 50_000)], [...wide.slice(50_000, 100_000)]];
  const getter = { get body() { assert.fail('Проверка прочитала аксессор'); } };
  for (const [value, error] of [
    [cycle, /Циклический/], [chain, /глубина/], [expansion, /размер/], [text, /размер текста/],
    [wide, /размер/], [complex, /размер/], [getter, /Недопустимое свойство/],
    [[Infinity], /точно представить/], [new Date(), /JSON-значения/],
  ] as const) {
    assert.throws(() => restoreConditionDag(value), error);
    assert.equal(conditionDag(value), undefined);
    assert.equal(Object.isFrozen(value), false);
  }
  assert.throws(() => conditionInterner().intern(cycle), /Циклический/);
  assert.throws(() => conditionInterner().intern(complex), /размер/);
});

test('Извлечение сжимает крупные условия из значений и опций без потери происхождения', async t => {
  const root = await mkdtemp(join(tmpdir(), 'spec-condition-dag-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const levels = 15;
  const pairs = Array.from({ length: levels }, (_, i) =>
    `model M${i + 1} { and: [M${i}, M${i}]; }\nconst V${i + 1} = #{ and: #[V${i}, V${i}] };`).join('\n');
  await writeFile(join(root, 'main.tsp'), `import "@spec-validation/contracts";
    using Spec;
    enum Site { run }
    op child(item: string): void;
    model M0 { literal: true; }
    const V0 = #{ literal: true };
    ${pairs}
    @call(Site.run, child, {forEach: "arg.items"; parameter: child::parameters.item; when: M${levels};})
    op typed(items: string[]): void;
    @requires(V${levels}) op valued(): void;
    @call(Site.run, child, {when: M2}) op small(): void;
  `);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  const typed = ir.rules.find(rule => rule.owner === 'typed')!;
  const options = typed.args[2];
  const valued = ir.rules.find(rule => rule.owner === 'valued')!;
  const small = ir.rules.find(rule => rule.owner === 'small')!.args[2];

  assert.equal(options.parameter, 'child::parameters.item');
  assert.deepEqual(Object.keys(options), ['forEach', 'parameter', 'when']);
  assert.ok(Object.isFrozen(options));
  assert.equal(conditionDag(options)?.expandedNodes, 4 * 2 ** levels + 1);
  for (let expression of [options.when, valued.args[0]]) {
    assert.deepEqual(conditionDag(expression), {
      expandedNodes: 4 * 2 ** levels - 2, expandedText: 10 * 2 ** levels - 3, depth: 2 * levels + 1,
    });
    for (let i = 0; i < levels; i++) {
      assert.equal(expression.and.length, 2);
      assert.equal(expression.and[0], expression.and[1]);
      expression = expression.and[0];
    }
    assert.deepEqual(expression, { literal: true });
  }
  const left = conditionOrigin(ir.conditionSources, typed, '$.and[0]');
  const right = conditionOrigin(ir.conditionSources, typed, '$.and[1]');
  assert.ok(left && right);
  assert.deepEqual(left.definition, right.definition);
  assert.notDeepEqual(left.references, right.references);
  assert.notEqual(options.when, valued.args[0]);
  assert.notEqual(small.when.and[0], small.when.and[1]);
  assert.equal(conditionDag(small), undefined);
  assert.equal(Object.isFrozen(small.when), false);
});

test('Адаптивное сжатие применяется к крупному повторяющемуся предикату', async t => {
  const root = await mkdtemp(join(tmpdir(), 'spec-condition-adaptive-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pairs = Array.from({ length: 11 }, (_, i) => `
    model M${i + 1} { and: [M${i}, M${i}]; }
    const V${i + 1} = #{ and: #[V${i}, V${i}] };
    const C${i + 1} = #{ and: #[C${i}, C${i}] };
    const T${i + 1} = #{ \`if\`: #[true, T${i}, T${i}] };
  `).join('');
  const unique = Array.from({ length: 700 }, (_, i) => `#{eq: #[${i}, ${i}]}`).join(', ');
  const flat = Array(3000).fill('V0').join(', ');
  await writeFile(join(root, 'main.tsp'), `import "@spec-validation/contracts";
    using Spec;
    enum Site { run }
    op child(): void;
    model M0 { path: "arg.flag"; }
    const V0 = #{ path: "arg.flag" };
    const C0 = true;
    const T0 = 1;
    ${pairs}
    model Defined { define: [{name: "pick"; params: []; body: M11;}, {call: ["pick"]}]; }
    @requires(V11) op repeated(flag: boolean): void;
    @requires(V10) op belowLimit(flag: boolean): void;
    @requires(#{not: V10}) op atLimit(flag: boolean): void;
    @requires(#{and: #[${unique}]}) op unique(): void;
    @requires(#{and: #[${flat}]}) op flat(flag: boolean): void;
    @requires(#{define: #[#{name: "f", params: #["x"], body: #{path: "x"}}, #{call: #["f", C11]}]})
    op functionArgument(): void;
    @timeout(T11) @retry(T11) @scheduled(T11) op timing(): void;
    @call(Site.run, child, {note: {literal: true}; when: Defined;}) op member(flag: boolean): void;
    @call(Site.run, child, {note: M11; when: M10;}) op sibling(flag: boolean): void;
    @call(Site.run, child, {note: M11; when: M10;}, V11) op positional(flag: boolean): void;
  `);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  const args = (owner: string) => ir.rules.find(rule => rule.owner === owner)!.args;
  const unchanged = (node: object) => {
    assert.equal(conditionDag(node), undefined);
    assert.equal(Object.isFrozen(node), false);
  };

  const repeated = args('repeated')[0];
  assert.equal(conditionDag(repeated)?.expandedNodes, 8190);
  assert.equal(repeated.and[0], repeated.and[1]);

  const belowLimit = args('belowLimit')[0];
  unchanged(belowLimit);
  unchanged(belowLimit.and[0]);
  assert.notEqual(belowLimit.and[0], belowLimit.and[1]);
  assert.deepEqual(inspect(belowLimit, {}, true).diagnostics, []);

  const atLimit = args('atLimit')[0];
  assert.ok(conditionDag(atLimit));
  const expandedInspection = structuredClone(atLimit);
  const limit = defaultLimits['condition-nodes'];
  assert.equal(inspect(expandedInspection, {}, true).diagnostics[0]?.conditionLimit?.observed, limit);
  assert.deepEqual(withComputeLimits(normalizeLimits({ 'condition-nodes': limit + 1 }),
    () => inspect(expandedInspection, {}, true).diagnostics), []);
  assert.deepEqual(inspect(atLimit, {}, true).diagnostics, []);

  const distinct = args('unique')[0];
  unchanged(distinct);
  unchanged(distinct.and);
  unchanged(distinct.and[0]);
  assert.deepEqual(distinct.and.at(-1), { eq: [699, 699] });

  const broad = args('flat')[0];
  assert.equal(conditionDag(broad)?.expandedNodes, 6002);
  assert.equal(broad.and.length, 3000);
  assert.equal(broad.and[0], broad.and[2999]);
  assert.deepEqual(inspect(broad, {}, true).diagnostics, []);

  const called = args('functionArgument')[0];
  assert.ok(conditionDag(called));
  assert.equal(called.define[1].call[0], 'f');
  assert.equal(called.define[1].call[1].and[0], called.define[1].call[1].and[1]);
  assert.deepEqual(inspect(called, {}, true).diagnostics, []);

  const timing = ir.rules.filter(rule => rule.owner === 'timing');
  assert.deepEqual(timing.map(rule => rule.kind), ['timeout', 'retry', 'scheduled']);
  const issues: unknown[] = [];
  for (const rule of timing) {
    assert.equal(conditionDag(rule.args[0])?.expandedNodes, 8189);
    assert.deepEqual(checkTiming(rule, {}, (...issue) => issues.push(issue)), []);
  }
  assert.deepEqual(issues, []);

  const options = args('member')[2];
  unchanged(options);
  unchanged(options.note);
  assert.deepEqual(Object.keys(options), ['note', 'when']);
  assert.ok(conditionDag(options.when));
  const body = options.when.define[0].body;
  assert.equal(body.and[0], body.and[1]);

  const sibling = args('sibling')[2];
  unchanged(sibling);
  unchanged(sibling.when);
  unchanged(sibling.note);
  assert.notEqual(sibling.note.and[0], sibling.note.and[1]);

  const positional = args('positional');
  unchanged(positional[2]);
  unchanged(positional[2].when);
  unchanged(positional[2].note);
  assert.ok(conditionDag(positional[3]));
});

test('Глубина адаптивного when учитывает обёртку при записи кеша компиляции', async t => {
  const root = await mkdtemp(join(tmpdir(), 'spec-condition-dag-depth-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entries = ['main.tsp'], file = join(root, 'compile.cache');
  const depth = conditionArgumentLimits.depth;
  const pairs = Array.from({ length: 11 }, (_, i) => `alias P${i + 1} = {or: [P${i}, P${i}]};`).join('\n');
  const chain = Array.from({ length: depth - 3 }, (_, i) => `model D${i + 1} {not: D${i};}`).join('\n');
  await writeFile(join(root, entries[0]), `import "@spec-validation/contracts";
    using Spec;
    enum Site { step }
    op callee(): void;
    alias P0 = true;
    ${pairs}
    model D0 {on: true;}
    ${chain}
    @call(Site.step, callee, {when: {and: [P11, D${depth - 4}];};}) op boundary(): void;
    @call(Site.step, callee, {when: {and: [P11, D${depth - 3}];};}) op deeper(): void;
  `);
  const ir = await compileSpec({ root, entries, prepare: file });
  assert.deepEqual(ir.diagnostics, []);

  const when = (rules: typeof ir.rules, owner: string) => rules.find(rule => rule.owner === owner)!.args[2].when;
  assert.equal(conditionDag(when(ir.rules, 'boundary'))?.depth, depth - 1);
  const deeper = when(ir.rules, 'deeper');
  assert.equal(conditionDag(deeper), undefined);
  assert.equal(Object.isFrozen(deeper), false);
  assert.notEqual(deeper.and[0].or[0], deeper.and[0].or[1]);

  await writePrepared(file, { root, entries, fingerprint: await fingerprint(root, entries), ir });
  const restored = await readPreparedModel(file, { root, entries });
  assert.equal(conditionDag(when(restored.rules, 'boundary'))?.depth, depth - 1);
  assert.equal(conditionDag(when(restored.rules, 'deeper')), undefined);
  assert.deepEqual(when(restored.rules, 'deeper'), deeper);
});
