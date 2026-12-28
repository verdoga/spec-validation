import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { analyzeSpec } from '../src/analysis.mjs';
import { compileSpec } from '../src/compiler.mjs';
import {
  conditionPaths, evaluateCondition, expressionType, validateCondition, validateExpression,
} from '../src/conditions.mjs';

const path = name => ({ path: name });
const rows = path('arg.rows');
const options = { resolvePath: name => ({
  'arg.rows': 'array', 'arg.rows.0': 'object', 'arg.rows.0.values': 'array', 'arg.rows.0.values.0': 'number',
  'arg.rows.0.label': 'string', 'arg.rows.0.active': 'boolean',
  'arg.tuple': 'array', 'arg.tuple.0': 'string', 'arg.tuple.1': 'number',
})[name] };

test('квантор, let и параметры функции проецируются в путь элемента модели', () => {
  const fn = { name: 'active', params: ['row'], body: path('row.active') };
  const enabled = { call: ['active', path('item')] };
  const expr = { define: [fn, { let: ['list', rows,
    { forAll: [path('list'), { implies: [enabled,
      { anyOf: [path('item.values'), 'n', { gt: [path('n'), 0] }] }] }] }] }] };
  assert.deepEqual(validateCondition(expr, options), []);
  assert.deepEqual(conditionPaths(expr), [
    'arg.rows', 'arg.rows.0', 'arg.rows.0.active', 'arg.rows.0.values', 'arg.rows.0.values.0',
  ]);
  const bad = { define: [{ ...fn, body: path('row.label') }, { forAll: [rows, enabled] }] };
  assert.equal(validateCondition(bad, options)[0].code, 'condition.type');
});

test('преобразования сохраняют типы элементов, в том числе у вложенных массивов', () => {
  const filtered = { filter: [rows, path('item.active')] };
  const values = { flatMap: [filtered, 'row', path('row.values')] };
  const mapped = { map: [filtered, path('item.label')] };
  const grouped = { groupBy: [rows, path('item.label')] };
  const group = { forAll: [grouped, { anyOf: [path('item.items'), 'row', path('row.active')] }] };
  assert.deepEqual(validateCondition(group, options), []);
  assert.ok(conditionPaths(group).includes('arg.rows.0.active'));
  assert.equal(expressionType({ at: [values, 0] }, options), 'number');
  assert.equal(expressionType({ at: [path('arg.tuple'), 1] }, options), 'number');
  assert.equal(expressionType({ at: [['a', 1], 0] }), 'string');
  assert.deepEqual(validateExpression({ sum: values }, options), []);
  for (const bad of [{ sum: mapped }, { sum: [1, 'a'] }, { acyclic: rows }, { cartesian: values },
    { concat: values }, { anyOf: [values, path('item')] },
    { filter: [rows, path('item.label')] }, { map: [rows, { length: path('item.active') }] }]) {
    assert.equal(validateExpression(bad, options)[0].code, 'condition.type');
  }
});

test('выбор ветви, свёртка, граф и литеральный ключ сохраняют проверку пути', () => {
  const y = path('arg.y'), z = path('arg.z'), edges = path('arg.edges');
  const types = {
    'arg.y': 'object', 'arg.z': 'object', 'arg.rows': 'array', 'arg.rows.0': 'object',
    'arg.edges': 'array', 'arg.edges.0': 'array', 'arg.edges.0.0': 'object',
  };
  for (const [source, expected] of [
    [{ if: [true, y, z] }, ['arg.y.typo', 'arg.z.typo']],
    [{ reduce: [rows, y, path('item')] }, ['arg.y.typo', 'arg.rows.0.typo']],
    [{ at: [{ descendants: [edges, y] }, 0] }, ['arg.edges.0.0.typo']],
  ]) {
    const seen = [];
    const expr = { let: ['x', source, { absent: { get: [path('x'), { literal: 'typo' }] } }] };
    validateCondition(expr, { resolvePath(p) { seen.push(p); return types[p]; } });
    assert.deepEqual(seen.filter(p => p.endsWith('.typo')), expected);
  }
  const unsafe = { get: [y, { literal: 'constructor' }] };
  assert.equal(validateExpression(unsafe)[0].code, 'condition.path');
});

test('TypeSpec const переиспользуется, опечатка в absent над связанным элементом обнаруживается', async t => {
  const root = await mkdtemp(join(tmpdir(), 'spec-expression-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'test.tsp'), `import "@spec-validation/contracts";
using Spec;
namespace Demo;

model Line { quantity: int32; }
model Order { lines: Line[]; }
const positive = #{
  name: "positive", params: #["n"],
  body: #{gt: #[#{path: "n"}, 0]}
};
@requires(#{define: #[positive, #{call: #["positive", #{path: "arg.quantity"}]}]})
op add(quantity: int32): void;

@requires(#{define: #[positive, #{forAll: #[#{path: "arg.rows"}, "row",
  #{forAll: #[#{path: "row.lines"}, #{call: #["positive", #{path: "item.quantity"}]}]}
]}]})
op save(rows: Order[]): void;`);
  const ir = await compileSpec({ root, entries: ['test.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);
  const rule = ir.rules.find(row => row.owner === 'Demo.save');
  for (const quantity of [0, 1]) {
    assert.equal(evaluateCondition(rule.args[0], { arg: { rows: [{ lines: [{ quantity }] }] } }), quantity > 0);
  }
  const lines = { flatMap: [rows, path('item.lines')] };
  for (const source of [lines, { filter: [lines, true] }, { map: [lines, path('item')] }]) {
    const expr = { forAll: [source, 'line', { absent: path('line.quantitty') }] };
    const bad = analyzeSpec({ ...ir, rules: [{ ...rule, args: [expr] }] });
    const error = bad.diagnostics.find(d => d.code === 'condition.path');
    assert.match(error?.message ?? '', /arg\.rows\.0\.lines\.0\.quantitty/);
  }
});
