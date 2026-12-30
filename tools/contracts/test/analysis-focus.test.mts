import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeSpec } from '../src/analysis.mjs';
import { normalizeFocus } from '../src/analysis-focus.mjs';
import { InputError } from '../src/skip-plan.mjs';
import type { Rule, Spec } from '../src/model.mjs';

const source = { file: 'main.tsp', line: 1, column: 1 };
const owner = 'Example.move';
const rule = (id: string, kind: string, args: unknown[], operation = owner): Rule =>
  ({ id, kind, owner: operation, args, source });
const move = (id: string, a: string, b: string, outcome: string, when?: unknown) =>
  rule(id, 'transition', [a, b, outcome, { when }]);
const equals = (path: string, value: unknown) => ({ eq: [{ path }, value] });

function specification(...rules: Rule[]): Spec {
  return {
    operations: [
      { id: owner, parameters: [{ name: 'value', type: 'string', optional: false }], returns: ['boolean', 'string'] },
      { id: 'Other.move', parameters: [], returns: ['void'] },
      { id: 'Work.load', parameters: [], returns: ['boolean'] },
    ],
    operationAliases: { 'Inherited.run': owner },
    types: [
      { id: 'P', kind: 'Enum', values: ['A', 'B', 'C'], members: ['P.A', 'P.B', 'P.C'] },
      { id: 'Q', kind: 'Enum', values: ['A', 'B'], members: ['Q.A', 'Q.B'] },
    ],
    rules: [rule('protocol-p', 'protocol', ['P.A', undefined, { terminal: ['P.C'] }], 'P'),
      rule('protocol-q', 'protocol', ['Q.A'], 'Q'), ...rules],
    formalizationExceptions: [], diagnostics: [],
  };
}

test('точечный выбор проверяет форму, однозначность и применимость', () => {
  const ir = specification(move('edge', 'P.A', 'P.B', 'boolean'));
  assert.equal(normalizeFocus({ operation: undefined, rule: undefined }), undefined);
  assert.throws(() => normalizeFocus({ state: 'P.A' }), InputError);
  assert.throws(() => normalizeFocus({ operation: owner, outcome: 'boolean' }), InputError);
  assert.throws(() => normalizeFocus({ operation: ' ' }), InputError);
  assert.throws(() => normalizeFocus({ missing: 'x' } as never), InputError);
  assert.throws(() => normalizeFocus({ operation: owner, rule: 'edge', state: 'P.A' }), InputError);
  assert.throws(() => analyzeSpec(ir, { operation: 'move' }), /Неоднозначная операция/);
  assert.throws(() => analyzeSpec(ir, { operation: 'missing' }), /Неизвестная операция/);
  assert.throws(() => analyzeSpec(ir, { operation: 'Other.move', rule: 'edge' }), /не относится/);
  assert.throws(() => analyzeSpec(ir, { operation: owner, state: 'Q.A' }), /неприменимо/);
  assert.throws(() => analyzeSpec(ir, { operation: owner, state: 'P.X' }), /Неизвестное состояние/);
  assert.throws(() => analyzeSpec(ir, { operation: owner, state: 'P.A', outcome: 'void' }), /Нет исхода/);
  assert.equal(analyzeSpec(ir, { operation: 'Inherited.run' }).focus?.scope.operation, owner);
  assert.equal(analyzeSpec(ir, {}).focus, undefined);
});

test('селектор исхода сохраняет все целевые состояния и не запускает охраны соседних исходов', () => {
  let reads = 0;
  const ir = specification(move('anchor', 'P.A', 'P.B', 'boolean', { get not() { reads++; return 5; } }));
  const missing = analyzeSpec(ir, { operation: owner, state: 'P.A', outcome: 'string' });
  assert.equal(reads, 0);
  assert.equal(missing.focus?.partial, true);
  assert.deepEqual(missing.focus?.selectedRules, []);
  assert.ok(missing.focus?.dependencies.rules.includes('anchor'));
  assert.deepEqual(missing.transitionOutcomes?.map(row => [row.outcome, row.status]), [['string', 'unknown']]);
  const diagnostics = missing.diagnostics.filter(d => d.code === 'transition.missing');
  assert.deepEqual(diagnostics.map(d => d.transitionMissing?.total), [1]);
  assert.ok(missing.diagnostics.every(d => !['protocol.unreachable', 'protocol.dead-end'].includes(d.code)));

  ir.rules.push(rule('post', 'ensures', [{ is: [{ path: 'result' }, 'boolean'] }]));
  const excluded = analyzeSpec(ir, { operation: owner, state: 'P.A', outcome: 'string' });
  assert.deepEqual(excluded.transitionOutcomes?.map(row => [row.outcome, row.status]), [['string', 'forbidden']]);
  assert.equal(reads, 0);
  assert.ok(excluded.usage?.['outcome-work'].total);
});

test('отдельное условие сохраняет общие противоречия и зависимости без независимых условий', () => {
  let unrelated = 0;
  const ir = specification(
    rule('first', 'requires', [equals('arg.value', 'x')]),
    rule('target', 'requires', [equals('arg.value', 'y')]),
    rule('unrelated', 'ensures', [{ get not() { unrelated++; return 10; } }]),
    rule('foreign', 'requires', [{ get not() { unrelated++; return false; } }], 'Other.move'),
  );
  const result = analyzeSpec(ir, { rule: 'target' });
  assert.equal(unrelated, 0);
  assert.deepEqual(result.focus?.selectedRules, ['target']);
  assert.deepEqual(result.focus?.dependencies.rules, ['first']);
  assert.deepEqual(result.focus?.dependencyErrors, ['first']);
  assert.ok(result.diagnostics.some(d => d.code === 'condition.contradiction' && d.rule === 'first'));
  assert.ok(result.usage?.['condition-nodes'].expensive.some(row => row.rule === 'target'));
  assert.equal(result.behavior.hasNode('Other.move'), false);
});

test('условие сохраняет снимок, область шагов и объявление протокола', () => {
  const before = { and: [{ inState: 'P.A' }, equals('old.data.name', 'x'), equals('steps.load.result', true)] };
  const ir = specification(rule('target', 'requires', [before]), rule('snapshot', 'snapshot', ['Snapshot']),
    rule('step', 'call', ['load', 'Work.load']));
  ir.types.push({ id: 'Snapshot', kind: 'Model', properties: [{ name: 'name', type: 'string', optional: false }] });
  const result = analyzeSpec(ir, { rule: 'target' });
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result.focus?.dependencies.rules, ['protocol-p', 'snapshot', 'step']);
  assert.deepEqual(result.focus?.dependencies.operations, ['Work.load']);
  assert.deepEqual(result.focus?.dependencies.protocols, ['P']);
  assert.equal(result.behavior.getNodeAttribute('Work.load', 'kind'), 'Operation');
});

test('область правила может быть параметром, моделью или протоколом', () => {
  const ir = specification(move('edge', 'P.A', 'P.B', 'boolean'));
  const parameter = owner + '::parameters';
  ir.types.push({ id: 'Item', kind: 'Model', properties: [] });
  ir.rules.push({ ...rule('parameter', 'invariant', [equals('self', 'x')], parameter + '.value'),
    subject: { kind: 'ModelProperty', model: parameter, name: 'value', type: 'string' } });
  ir.rules.push({ ...rule('model', 'invariant', [true], 'Item'), subject: { kind: 'Model', type: 'Item' } });
  assert.deepEqual(analyzeSpec(ir, { operation: owner, rule: 'parameter' }).diagnostics, []);
  assert.equal(analyzeSpec(ir, { rule: 'model' }).focus?.scope.operation, undefined);
  const protocol = analyzeSpec(ir, { rule: 'protocol-p' });
  assert.deepEqual(protocol.focus?.selectedRules, ['protocol-p']);
  assert.deepEqual(Object.keys(protocol.metrics.protocols), ['P']);
  assert.deepEqual(protocol.metrics.protocols.P.unreachable, ['P.C']);
});

test('некорректная соседняя дуга сама по себе не делает выбранный исход применимым', () => {
  for (const edge of [
    move('edge', 'P.A', 'Q.B', 'boolean'),
    move('edge', 'P.A', 'P.B', 'void'),
    move('edge', 'P.C', 'P.B', 'boolean'),
  ]) {
    assert.throws(() => analyzeSpec(specification(edge), { operation: owner, state: edge.args[0], outcome: 'string' }),
      /неприменимо/);
  }
});

test('выбор вызова сохраняет связанный запрет', () => {
  const ir = specification(rule('step', 'call', ['load', 'Work.load']), rule('ban', 'forbids', ['Work.load']));
  const result = analyzeSpec(ir, { rule: 'step' });
  assert.deepEqual(result.diagnostics.map(d => [d.rule, d.code]), [['ban', 'call.forbidden']]);
  assert.deepEqual(result.focus?.dependencyErrors, ['ban']);
});

test('поиск дублей выбранного правила учитывает значения объектов аргументов', () => {
  for (const [kind, args] of [
    ['timeout', () => [1]],
    ['requires', () => [{ eq: [1, 1] }]],
    ['reads', () => ['Resource', true]],
    ['returnFlow', () => ['load', 'boolean', 'boolean', { index: 'last' }]],
  ] as const) {
    const ir = specification(rule('step', 'call', ['load', 'Work.load']), rule('first', kind, args()), rule('second', kind, args()));
    assert.deepEqual(analyzeSpec(ir, { rule: 'second' }).diagnostics.map(d => [d.rule, d.code]), [['second', 'rule.duplicate']]);
  }
});

test('проверка выбранного исхода использует соседний действительный запрет для группового вывода', () => {
  const ir = specification(move('edge', 'P.A', 'P.B', 'boolean'),
    rule('bad', 'outcome', ['P.A', 'void', 'forbidden']),
    rule('ban-string', 'outcome', ['P.A', 'string', 'forbidden']),
    rule('ban-boolean', 'outcome', ['P.A', 'boolean', 'forbidden']));
  const result = analyzeSpec(ir, { operation: owner, state: 'P.A', outcome: 'string' });
  assert.ok(result.diagnostics.some(d => d.reason === 'inconsistent-contract' && d.rules?.includes('ban-boolean')));
  assert.ok(result.diagnostics.every(d => d.rule !== 'bad'));
  assert.ok(result.focus?.dependencies.rules.includes('ban-boolean'));
  assert.ok(!result.focus?.dependencies.rules.includes('bad'));
});

test('для парности ресурса достаточно соседней декларации', () => {
  let read = 0;
  const ir = specification(rule('open', 'acquires', ['Resource']),
    rule('close', 'releases', ['Resource', { get not() { read++; return 1; } }], 'Other.move'));
  const result = analyzeSpec(ir, { rule: 'open' });
  assert.deepEqual(result.diagnostics, []);
  assert.ok(result.focus?.dependencies.rules.includes('close'));
  assert.equal(read, 0);
});
