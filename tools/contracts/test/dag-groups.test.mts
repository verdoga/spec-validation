import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { analyzeSpec } from '../src/analysis.mjs';
import { ruleSignatures } from '../src/analysis-signatures.mjs';
import { compileSpec } from '../src/compiler.mjs';
import { normalizeLimits, withComputeLimits } from '../src/compute-limits.mjs';
import { conditionDag, restoreConditionDag } from '../src/condition-dag.mjs';
import { conditionGroupIssue } from '../src/conditions.mjs';
import { possibleAnswers } from '../src/formalization-conditions.mjs';
import type { Rule } from '../src/model.mjs';

const path = (value: string) => ({ path: value });
const lower = () => ({ gt: [path('arg.a'), 0] });
const upper = () => ({ le: [path('arg.a'), 0] });

function dag<T extends object>(node: T): T {
  restoreConditionDag(node);
  return node;
}

function repeat(node: object, levels: number, op: 'and' | 'or' = 'and') {
  for (let i = 0; i < levels; i++) node = { [op]: [node, node] };
  return node;
}

test('Большие предусловия TypeSpec сохраняют совместность, противоречие и повтор правила', async t => {
  const root = await mkdtemp(join(tmpdir(), 'spec-dag-groups-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const declarations = Array.from({ length: 15 }, (_, i) => `const T${i + 1} = #{and: #[T${i}, T${i}]};`);
  await writeFile(join(root, 'main.tsp'), `import "@spec-validation/contracts";
    using Spec;
    const T0 = #{gt: #[#{path: "arg.a"}, 0]};
    ${declarations.join('\n')}
    @requires(T15) op accepted(a: int32): void;
    @requires(T15) @requires(#{le: #[#{path:"arg.a"}, 0]}) op conflicting(a: int32): void;
    @requires(T15) @requires(T15) op repeated(a: int32): void;
  `);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  const accepted = ir.rules.filter(rule => rule.owner === 'accepted');
  const conflicting = ir.rules.filter(rule => rule.owner === 'conflicting');
  const repeated = ir.rules.filter(rule => rule.owner === 'repeated');
  assert.ok(conditionDag(accepted[0].args[0]));
  const { diagnostics } = analyzeSpec(ir);
  assert.deepEqual(diagnostics.map(d => [d.rule, d.code, d.source]), [
    [repeated[1].id, 'rule.duplicate', repeated[1].source],
    [conflicting[0].id, 'condition.contradiction', conflicting[0].source],
  ]);
  assert.match(diagnostics[1].message, /Нет совместного значения для arg\.a/);

  const focused = analyzeSpec(ir, { rule: conflicting[1].id });
  assert.deepEqual(focused.focus?.dependencies.rules, [conflicting[0].id]);
  assert.deepEqual(focused.diagnostics.map(d => [d.rule, d.code]), [[conflicting[0].id, 'condition.contradiction']]);
});

test('Смешанная группа сопоставляет отрицание целой конъюнкции и сохраняет дизъюнкты', () => {
  const leaf = () => ({ gt: [path('arg.b'), 0] });
  const disjunction = dag(repeat(leaf(), 15, 'or'));
  const positive = { or: [disjunction, disjunction] };
  const other = repeat(leaf(), 15, 'or');
  const negative = dag({ not: { and: [repeat(lower(), 15), { or: [other, other] }] } });

  assert.deepEqual(conditionGroupIssue([lower(), negative]), undefined);
  assert.deepEqual(conditionGroupIssue([positive, negative]), undefined);
  assert.deepEqual(conditionGroupIssue([positive, { le: [path('arg.b'), 0] }]), undefined);
  const issue = conditionGroupIssue([lower(), positive, negative]);
  assert.deepEqual([issue?.code, issue?.path, issue?.message], [
    'condition.contradiction', 'group', 'Встретились условие и его отрицание',
  ]);
});

test('Порядок полей литерала влияет на совпадение термов и вывод о возможных ответах', () => {
  const term = (value: object) => ({ eq: [{ keys: { literal: value } }, path('arg.order')] });
  const a = () => term({ second: 2, first: 1 });
  const b = () => term({ first: 1, second: 2 });
  const positive = dag(repeat(a(), 15));
  assert.equal(conditionGroupIssue([positive, { not: a() }])?.code, 'condition.contradiction');
  assert.equal(conditionGroupIssue([positive, { not: b() }]), undefined);
  const answers = (left: object, right: object) =>
    possibleAnswers(dag({ and: [left, { not: right }] }), new WeakMap());
  assert.deepEqual(answers(a(), a()), { canPass: false, canFail: true });
  assert.deepEqual(answers(a(), b()), { canPass: true, canFail: true });
});

test('Предел работы группы остаётся действующим для графов и прежним для дерева', () => {
  const ordinary = repeat(lower(), 15);
  const marked = dag(repeat(lower(), 15));
  assert.equal(conditionGroupIssue([ordinary, upper()])?.code, 'condition.limit');
  assert.equal(conditionGroupIssue([marked, upper()])?.code, 'condition.contradiction');
  const limits = normalizeLimits({ 'condition-work': 8 });
  const issue = withComputeLimits(limits, () => conditionGroupIssue([marked, upper()]));
  assert.deepEqual(issue?.conditionLimit, { kind: 'work', threshold: 8, observed: 8, path: 'group' });
});

test('Сигнатура правила сравнивает независимые DAG по JSON и сохраняет бюджет произвольной ссылки', () => {
  const call = (when: unknown, site = 'load'): Rule => ({
    id: site, owner: 'go', kind: 'call', args: [site, 'work', { when }], source: { file: 'main.tsp', line: 1, column: 1 },
  });
  const signature = ruleSignatures();
  const marked = dag(repeat(lower(), 16));
  const id = signature(call(marked));
  assert.notEqual(id, undefined);
  assert.equal(signature(call(dag(repeat(lower(), 16))), id), id);
  assert.notEqual(signature(call(dag(repeat(upper(), 16)))), id);
  assert.notEqual(signature(call(marked, 'save')), id);
  assert.equal(signature(call(repeat(lower(), 16))), undefined);

  const small = () => ({ and: [lower(), upper()] });
  const equivalent = signature(call(dag(small())));
  assert.notEqual(equivalent, undefined);
  assert.equal(signature(call(small()), equivalent), equivalent);
  assert.notEqual(signature(call({ and: [upper(), lower()] })), equivalent);
  assert.notEqual(signature(call(dag({ literal: { a: 1, b: 2 } }))),
    signature(call(dag({ literal: { b: 2, a: 1 } }))));
});

test('Возможные ответы одного фрагмента остаются независимыми в разных привязках', () => {
  const fragment = repeat(path('flag'), 15, 'or');
  const condition = dag({ and: [{ let: ['flag', true, fragment] }, { let: ['flag', false, fragment] }] });
  assert.deepEqual(possibleAnswers(condition, new WeakMap()), { canPass: false, canFail: true });
});
