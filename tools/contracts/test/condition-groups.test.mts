import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runValidation } from '@spec-validation/contracts';
import { analyzeSpec } from '../src/analysis.mjs';
import { normalizeLimits, withComputeLimits, type ComputeLimits } from '../src/compute-limits.mjs';
import type { Rule, Spec } from '../src/model.mjs';

const eq = (value: boolean | string, path = 'arg.enabled') => ({ eq: [{ path }, value] });
const rule = (id: string, kind: string, ...args: unknown[]): Rule =>
  ({ id, kind, args, owner: 'run', source: { file: 'main.tsp', line: 1, column: 1 } });
const call = (guard: unknown) => rule('step', 'call', 'load', 'worker', { when: guard });
const ban = (guard: unknown) => rule('ban', 'forbids', 'worker', guard);
function specification(...rules: Rule[]): Spec {
  return {
    types: [], rules, diagnostics: [], operationAliases: {}, formalizationExceptions: [],
    operations: [
      { id: 'run', parameters: [{ name: 'enabled', type: 'boolean', optional: false }], returns: ['boolean'] },
      { id: 'worker', parameters: [], returns: ['void'] },
    ],
  };
}
const check = (rules: readonly Rule[], limits: Partial<ComputeLimits> = { 'condition-nodes': 5 }) =>
  withComputeLimits(normalizeLimits(limits), () => analyzeSpec(specification(...rules)));
const codes = (rules: Rule[]) => check(rules).diagnostics.map(d => [d.rule, d.code]);

test('check находит общее противоречие под независимым пределом узлов в полном и точечном режиме', async t => {
  const root = await mkdtemp(join(tmpdir(), 'contracts-condition-groups-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.tsp'), `import "@spec-validation/contracts";
    using Spec;
    @requires(#{eq: #[#{path: "arg.enabled"}, true]})
    @requires(#{eq: #[#{path: "arg.enabled"}, false]})
    op run(enabled: boolean): void;`);
  const options = { root, stage: 'check' as const, limits: { 'condition-nodes': 5 } };
  const full = await runValidation(options);
  assert.equal(full.ok, false);
  assert.deepEqual(full.diagnostics.map(d => [d.owner, d.code]), [['run', 'condition.contradiction']]);
  const selected = await runValidation({ ...options, operation: 'run' });
  assert.equal(selected.focus?.selectedRules.length, 2);
  for (const rule of selected.focus!.selectedRules) {
    const focused = await runValidation({ ...options, rule });
    assert.equal(focused.ok, false);
    assert.deepEqual(focused.diagnostics, full.diagnostics);
    assert.equal(focused.usage?.['condition-nodes'].hits, 0);
  }
});

test('инварианты модели, поля и параметра проверяются совместно только для одного владельца', async t => {
  const root = await mkdtemp(join(tmpdir(), 'contracts-invariant-groups-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const both = (path: string) => `
    @invariant(#{eq: #[#{path: "${path}"}, true]})
    @invariant(#{eq: #[#{path: "${path}"}, false]})`;
  await writeFile(join(root, 'main.tsp'), `import "@spec-validation/contracts";
    using Spec;
    ${both('self.enabled')}
    model Toggle {
      ${both('self')} enabled: boolean;
      @invariant(#{eq: #[#{path: "self"}, true]}) left: boolean;
      @invariant(#{eq: #[#{path: "self"}, false]}) right: boolean;
    }
    op run(${both('self')} enabled: boolean): void;`);
  const options = { root, stage: 'check' as const, limits: { 'condition-nodes': 5 } };
  const full = await runValidation(options);
  assert.deepEqual(full.diagnostics.map(d => [d.owner, d.code]).sort(), [
    ['Toggle', 'condition.contradiction'],
    ['Toggle.enabled', 'condition.contradiction'],
    ['run::parameters.enabled', 'condition.contradiction'],
  ]);
  const selected = await runValidation({ ...options, operation: 'run' });
  assert.deepEqual(selected.diagnostics.map(d => [d.owner, d.code]), [
    ['run::parameters.enabled', 'condition.contradiction'],
  ]);
  for (const diagnostic of full.diagnostics) {
    const focused = await runValidation({ ...options, rule: diagnostic.rule! });
    assert.deepEqual(focused.diagnostics.map(d => [d.owner, d.code]), [[diagnostic.owner, diagnostic.code]]);
  }
});

test('постусловия и охрана проверяются вместе с соответствующими условиями', () => {
  assert.deepEqual(codes([rule('first', 'ensures', eq(true, 'result')),
    rule('second', 'invariant', eq(false, 'result'))]), [['first', 'condition.contradiction']]);
  assert.deepEqual(codes([call(eq(false)), rule('first', 'requires', eq(true))]),
    [['step', 'condition.contradiction']]);
  assert.deepEqual(codes([rule('first', 'requires', eq(true)), call(eq(true))]), []);
});

test('предел глубины применяется к каждому условию независимо', () => {
  const enabled = { path: 'arg.enabled' };
  const result = check([rule('first', 'requires', enabled), rule('second', 'requires', { not: enabled })],
    { 'condition-depth': 1 });
  assert.deepEqual(result.diagnostics.map(d => [d.rule, d.code]), [['first', 'condition.contradiction']]);
  assert.equal(result.usage?.['condition-depth'].hits, 0);
});

test('истина в отрицании конъюнкции не требует отдельного предусловия', () => {
  const eventOrder = { before: ['run', 'worker'] };
  const first = rule('first', 'requires', eventOrder);
  for (const neutral of [true, { literal: true }]) {
    const inverse = rule('inverse', 'requires', { not: { and: [eventOrder, neutral] } });
    for (const rules of [[first, inverse], [first, rule('neutral', 'requires', true), inverse]]) {
      const ir = specification(...rules);
      const expected = [['first', 'condition.contradiction']];
      assert.deepEqual(analyzeSpec(ir).diagnostics.map(d => [d.rule, d.code]), expected);
      const focused = analyzeSpec(ir, { rule: 'first' });
      assert.deepEqual(focused.diagnostics.map(d => [d.rule, d.code]), expected);
      assert.deepEqual(focused.focus?.dependencies.rules, ['inverse']);
    }
  }
  for (const falsity of [false, { literal: false }]) {
    const inverse = rule('inverse', 'requires', { not: { and: [eventOrder, falsity] } });
    const ir = specification(first, inverse);
    assert.deepEqual(analyzeSpec(ir).diagnostics, []);
    assert.deepEqual(analyzeSpec(ir, { rule: 'first' }).diagnostics, []);
  }
});

test('запрет проверяет совместность с действительной охраной независимо от порядка правил', () => {
  assert.deepEqual(codes([ban(eq(true)), call(eq(true))]), [['ban', 'call.forbidden']]);
  assert.deepEqual(codes([ban(eq(true)), call(eq(false))]), []);
  assert.deepEqual(codes([ban(eq(true, 'arg.missing')), call(eq(false, 'arg.missing'))]),
    [['ban', 'condition.path'], ['step', 'condition.path']]);
  assert.deepEqual(codes([ban(undefined), call(eq(false, 'arg.missing'))]), [['step', 'condition.path']]);
  assert.deepEqual(codes([ban(undefined), call(false)]), [['step', 'condition.contradiction']]);
});

test('запрет не срабатывает, если предусловие исключает охрану вызова', () => {
  const before = rule('first', 'requires', eq(true)), denied = ban(undefined);
  for (const rules of [[before, denied, call(eq(false))], [before, call(eq(false)), denied]]) {
    assert.deepEqual(codes(rules), [['step', 'condition.contradiction']]);
    const focused = withComputeLimits(normalizeLimits({ 'condition-nodes': 5 }),
      () => analyzeSpec(specification(...rules), { rule: 'ban' }));
    assert.deepEqual(focused.diagnostics.map(d => [d.rule, d.code]), [['step', 'condition.contradiction']]);
    const limited = check(rules, { 'condition-nodes': 5, 'condition-work': 5 });
    assert.deepEqual(limited.diagnostics.map(d => [d.rule, d.code]), [['step', 'condition.limit']]);
    assert.equal(limited.usage?.['condition-work'].hits, 1);
  }
  assert.deepEqual(codes([before, denied, call(eq(true))]), [['ban', 'call.forbidden']]);
});

test('исчерпание общего бюджета имеет групповой контекст и не доказывает совместность запрета', () => {
  const options = { 'condition-nodes': 5, 'condition-work': 5 };
  for (const [rules, anchor, context] of [
    [[rule('first', 'requires', eq(true)), rule('second', 'requires', eq(false))], 'first', /Предусловия/],
    [[rule('first', 'requires', eq(true)), call(eq(false))], 'step', /Охрана call/],
    [[ban(eq(true)), call(eq(true))], 'ban', /Запрет вызова worker и охрана шага load/],
  ] as const) {
    const result = check(rules, options);
    assert.deepEqual(result.diagnostics.map(d => [d.rule, d.owner, d.code, d.severity]),
      [[anchor, 'run', 'condition.limit', 'error']]);
    const [diagnostic] = result.diagnostics;
    assert.match(diagnostic.message, context);
    assert.equal(diagnostic.path, undefined);
    assert.equal(diagnostic.conditionOrigin, undefined);
    assert.deepEqual(diagnostic.conditionLimit, { kind: 'work', path: 'group', threshold: 5, observed: 5 });
    assert.equal(result.usage?.['condition-nodes'].hits, 0);
    assert.equal(result.usage?.['condition-work'].hits, 1);
  }
});

test('длинные строки сравниваются в пределах общего бюджета', () => {
  const prefix = 'a'.repeat(65536);
  const compare = (value: string) => eq(value, 'arg.text');
  const project = (other: string) => {
    const ir = specification(rule('first', 'requires', compare(prefix + 'a')),
      rule('second', 'requires', compare(other)));
    ir.operations[0].parameters.push({ name: 'text', type: 'string', optional: false });
    return ir;
  };
  const broken = project(prefix + 'b');
  assert.deepEqual(analyzeSpec(broken).diagnostics.map(d => d.code), ['condition.contradiction']);
  const compatible = project(prefix + 'a');
  compatible.rules[1].args[0] = { ne: [{ path: 'arg.text' }, prefix + 'b'] };
  assert.deepEqual(analyzeSpec(compatible).diagnostics, []);
  const limited = withComputeLimits(normalizeLimits({ 'condition-work': 100 }), () => analyzeSpec(broken));
  assert.deepEqual(limited.diagnostics.map(d => [d.code, d.conditionLimit?.path]), [['condition.limit', 'group']]);
});

test('составные части сравнения используют допустимую глубину исходного условия', () => {
  const nested = (depth: number): unknown =>
    depth === 0 ? { path: 'arg.enabled' } : { not: nested(depth - 1) };
  const result = (depth: number) => check([
    rule('first', 'requires', { eq: [nested(70), true] }),
    rule('second', 'requires', { eq: [nested(depth), false] }),
  ], { 'condition-depth': 128 });
  assert.deepEqual(result(70).diagnostics.map(d => d.code), ['condition.contradiction']);
  assert.deepEqual(result(71).diagnostics, []);
});

test('невалидный операнд даёт собственную диагностику и не участвует в выводе о группе', () => {
  const invalid = rule('bad', 'requires', { not: { not: eq(true) } });
  assert.deepEqual(codes([invalid, rule('valid', 'requires', eq(false))]), [['bad', 'condition.limit']]);
  assert.deepEqual(codes([rule('bad', 'requires', false), rule('valid', 'requires', eq(false))]),
    [['bad', 'condition.contradiction']]);
  assert.deepEqual(codes([rule('bad', 'requires', eq(true, 'arg.missing')), call(eq(false, 'arg.missing'))]),
    [['bad', 'condition.path'], ['step', 'condition.path']]);
});
