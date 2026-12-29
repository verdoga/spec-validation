import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeSpec } from '../src/analysis.mjs';
import type { Rule, Spec } from '../src/model.mjs';

const source = { file: 'main.tsp', line: 8, column: 1 };
const state = (inState: string) => ({ inState });
const rule = (id: string, kind: string, ...args: unknown[]): Rule => ({ id, kind, owner: 'move', args, source });
const step = (id: string, to = 'P.B', guard?: unknown) =>
  rule(id, 'transition', 'P.A', to, to === 'P.B' ? 'void' : 'string', {}, guard);
function specification(...rules: Rule[]): Spec {
  const protocols = ['P', 'Q'];
  return {
    operations: ['move', 'other'].map(id => ({ id, parameters: [], returns: ['void', 'string'] })),
    types: protocols.map(id => ({ id, kind: 'Enum', values: [], members: ['A', 'B', 'C'].map(m => id + '.' + m) })),
    rules: [...protocols.map(owner => ({ ...rule(owner, 'protocol', owner + '.A'), owner })), ...rules],
    operationAliases: {}, diagnostics: [], formalizationExceptions: [],
  };
}
const errors = (ir: Spec) => analyzeSpec(ir).diagnostics.filter(d => d.severity === 'error');
const conflicts = (ir: Spec) => errors(ir).map(d => [d.rule, d.code, d.message.split(' ').at(-1)]);

test('проверяем нужную фазу перехода и не переносим результат на другой исход или запуск', () => {
  const after = state('P.B');
  const ir = specification(step('b'), step('c', 'P.C'), rule('before', 'requires', state('P.A')),
    rule('after', 'ensures', after), rule('change', 'ensures', { exited: 'P.A' }));
  assert.deepEqual(conflicts(ir), [['c', 'condition.contradiction', 'after']]);
  after.inState = 'P.C';
  assert.deepEqual(conflicts(ir), [['b', 'condition.contradiction', 'after']]);
  for (const value of ['P.A', 'P.B']) {
    assert.deepEqual(conflicts(specification(rule('both', 'invariant', state(value)), step('b'))),
      [['b', 'condition.contradiction', 'both']]);
  }
});

test('первое противоречие среди условий владельца имеет приоритет над собственной охраной', () => {
  const bad = step('bad', 'P.B', state('P.C'));
  const first = rule('first', 'requires', state('P.B')), last = rule('last', 'ensures', state('P.A'));
  const [conflict] = errors(specification(bad, first, last));
  assert.deepEqual([conflict.rule, conflict.code, conflict.source], ['bad', 'condition.contradiction', source]);
  assert.match(conflict.message, /противоречит first$/);
  assert.deepEqual(conflicts(specification(last, first, bad)), [['bad', 'condition.contradiction', 'last']]);
  assert.deepEqual(conflicts(specification(bad, step('good', 'P.C', state('P.A')))),
    [['bad', 'condition.contradiction', 'bad']]);
});

test('учитываем лишь определённую ложь одного протокола и сохраняем ошибку формы', () => {
  const wrong = state('P.B');
  for (const other of ['state.Q', 'old.Q', 'new.Q']) {
    const mixed = { and: [wrong, { eq: [{ path: other }, 'A'] }] };
    assert.deepEqual(errors(specification(step('b'), rule('mixed', 'requires', mixed))), []);
  }
  const unknown = { or: [wrong, { path: 'vars.flag' }] };
  assert.deepEqual(errors(specification(step('b'), rule('unknown', 'requires', unknown),
    { ...rule('foreign', 'requires', wrong), owner: 'other' }, rule('other', 'requires', state('Q.B')))), []);
  const invalid = rule('invalid', 'requires', { and: [wrong, { not: 1 }] });
  const issues = errors(specification(step('b'), invalid));
  assert.deepEqual(issues.map(d => [d.rule, d.code, d.source]), [['invalid', 'condition.type', source]]);
  assert.match(issues[0].message, /\$\.and\[1\]/);
});

test('число чтений условия другого протокола не растёт с количеством переходов', () => {
  function reads(n: number) {
    let count = 0;
    const ir = specification(rule('q', 'ensures', { get inState() { count++; return 'Q.B'; } }));
    const names = Array.from({ length: n }, (_, i) => 'P.S' + i);
    ir.types[0].members = names;
    ir.rules[0].args = [names[0]];
    names.forEach((name, i) => ir.rules.push(rule(name, 'transition', name, names[(i + 1) % n], 'void')));
    assert.deepEqual(errors(ir), []);
    return count;
  }
  const one = reads(1);
  assert.ok(one > 0);
  assert.equal(reads(128), one);
});
