import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeSpec } from '../src/analysis.mjs';
import { syntacticPaths } from '../src/analysis-reads.mjs';
import { defaultLimits, withComputeLimits } from '../src/compute-limits.mjs';
import type { Rule, Spec } from '../src/model.mjs';

const source = { file: 'main.tsp', line: 1, column: 1 };
const owner = 'Example.move', foreign = 'Other.move';
const rule = (id: string, kind: string, args: unknown[], operation = owner): Rule =>
  ({ id, kind, owner: operation, args, source });
const path = (value: string) => ({ path: value });
const equal = (left: unknown, right: unknown) => ({ eq: [left, right] });

function specification(...rules: Rule[]): Spec {
  return {
    operations: [
      { id: owner, parameters: [{ name: 'flag', type: 'boolean', optional: false }], returns: ['boolean'] },
      { id: foreign, parameters: [], returns: ['void'] },
      { id: 'Work.load', parameters: [], returns: ['boolean'] },
    ],
    operationAliases: {},
    types: [
      { id: 'P', kind: 'Enum', members: ['P.A'], values: ['A'] },
      { id: 'Q', kind: 'Enum', members: ['Q.A'], values: ['A'] },
      { id: 'Snapshot', kind: 'Model', properties: [{ name: 'name', type: 'string', optional: false }] },
    ],
    rules: [rule('protocol-p', 'protocol', ['P.A'], 'P'), rule('protocol-q', 'protocol', ['Q.A'], 'Q'), ...rules],
    formalizationExceptions: [], diagnostics: [],
  };
}

test('привязки let и define сохраняют зависимость от протокола', () => {
  const target = { let: ['view', path('state'), equal(path('view.P'), 'A')] };
  const ir = specification(rule('target', 'requires', [target]));
  for (const focus of [{ rule: 'target' }, { operation: owner }]) {
    const result = analyzeSpec(ir, focus);
    assert.deepEqual(result.diagnostics, []);
    assert.deepEqual(result.focus?.dependencies.rules, ['protocol-p']);
  }

  const def = { name: 'member', params: ['view'], body: { get: [path('view'), 'P'] } };
  ir.rules.at(-1)!.args[0] = { define: [def, { let: ['selected', { call: ['member', path('state')] },
    equal(path('selected'), 'A')] }] };
  const result = analyzeSpec(ir, { rule: 'target' });
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result.focus?.dependencies.rules, ['protocol-p']);
});

test('алиас old сохраняет снимок и диагностику неверного поля', () => {
  const before = (field: string) => ({ let: ['view', path('old'), equal(path('view.data.' + field), 'x')] });
  const target = rule('target', 'requires', [before('name')]);
  const ir = specification(rule('snapshot', 'snapshot', ['Snapshot']), target);
  const focus = { rule: 'target' };
  const valid = analyzeSpec(ir, focus);
  assert.deepEqual(valid.diagnostics, []);
  assert.deepEqual(valid.focus?.dependencies.rules, ['snapshot']);

  target.args[0] = before('missing');
  const invalid = analyzeSpec(ir, focus);
  assert.deepEqual(invalid.focus?.dependencies.rules, ['snapshot']);
  const expected = analyzeSpec(ir).diagnostics.filter(d => d.rule === target.id);
  assert.deepEqual(expected.map(d => [d.code, d.conditionPath?.path]), [['condition.path', 'old.data.missing']]);
  assert.deepEqual(invalid.diagnostics, expected);
});

test('алиас event уточняет владельца шага в теле локальной функции', () => {
  const step = rule('foreign-step', 'call', ['load', 'Work.load'], foreign);
  const ownStep = rule('own-step', 'call', ['load', 'Work.load']);
  const condition = (event: string) => ({ define: [
    { name: 'loaded', params: [], body: equal(path('steps.load.result'), true) },
    { next: { let: ['name', path('event'), { and: [equal(path('name'), event), { call: ['loaded'] }] }] } },
  ] });
  const target = rule('target', 'requires', [condition(foreign)]);
  const ir = specification(target, step, ownStep);
  for (const focus of [{ rule: 'target' }, { operation: owner }]) {
    const result = analyzeSpec(ir, focus);
    assert.deepEqual(result.diagnostics, []);
    assert.deepEqual(result.focus?.dependencies.rules, ['foreign-step']);
    assert.deepEqual(result.focus?.dependencies.operations, ['Other.move', 'Work.load']);
  }

  target.args[0] = condition('Missing.move');
  const invalid = analyzeSpec(ir, { rule: 'target' });
  assert.ok(invalid.diagnostics.some(d => d.rule === target.id && d.code === 'condition.event'));
  assert.deepEqual(invalid.diagnostics.map(d => d.code), analyzeSpec(ir).diagnostics.filter(d => d.rule === target.id).map(d => d.code));
});

test('предварительный отбор обходит общие ссылки и пропускает литералы и аксессоры', () => {
  let reads = 0;
  const expr = { and: [equal(path('arg.flag'), true), { literal: { path: 'state.Q' } },
    { get not() { reads++; return path('state.P'); } }] };
  const root = { and: [expr, expr] as unknown[] };
  root.and.unshift(root);
  assert.deepEqual([...syntacticPaths(root)], ['arg.flag']);
  assert.equal(reads, 0);
});

test('точечное правило сохраняет противоречие условий без путей', () => {
  const before = () => ({ before: [owner, 'Work.load'] });
  const ir = specification(rule('target', 'requires', [before()]), rule('opposite', 'requires', [{ not: before() }]),
    rule('independent', 'requires', [{ after: [owner, 'Work.load'] }]));
  const full = analyzeSpec(ir).diagnostics.filter(d => d.code === 'condition.contradiction');
  assert.deepEqual(full.map(d => d.rule), ['target']);
  const result = analyzeSpec(ir, { rule: 'target' });
  assert.deepEqual(result.focus?.dependencies.rules, ['opposite']);
  assert.deepEqual(result.diagnostics, full);
});

test('нейтральное условие в отрицании не добавляет независимое правило', () => {
  for (const neutral of [true, { literal: true }]) {
    const a = { before: [owner, 'Work.load'] };
    const ir = specification(rule('target', 'requires', [a]),
      rule('opposite', 'requires', [{ not: { and: [a, neutral] } }]), rule('neutral', 'requires', [neutral]));
    const result = analyzeSpec(ir, { rule: 'target' });
    assert.deepEqual(result.focus?.dependencies.rules, ['opposite']);
    assert.deepEqual(result.diagnostics.map(d => [d.rule, d.code]), [['target', 'condition.contradiction']]);
  }
});

test('ложное предусловие сохраняется при выборе требования или вызова', () => {
  for (const constant of [false, { literal: false }]) {
    const impossible = rule('impossible', 'requires', [constant]);
    for (const target of [rule('target', 'requires', [path('arg.flag')]), rule('target', 'call', ['load', 'Work.load'])]) {
      const result = analyzeSpec(specification(target, impossible), { rule: 'target' });
      assert.deepEqual(result.focus?.dependencies.rules, ['impossible']);
      assert.deepEqual(result.diagnostics.map(d => [d.rule, d.code]), [['impossible', 'condition.contradiction']]);
    }
  }
});

test('выбор условия или охраны замыкает цепочку конъюнктов', () => {
  const a = equal(path('arg.flag'), true), b = equal(path('arg.other'), true);
  const other = rule('other', 'requires', [b]);
  const opposite = rule('opposite', 'requires', [{ not: { and: [a, b] } }]);
  const independent = rule('independent', 'requires', [equal(path('arg.unused'), true)]);
  for (const target of [rule('target', 'requires', [a]), rule('target', 'call', ['load', 'Work.load', { when: a }])]) {
    const ir = specification(target, other, opposite, independent);
    for (const name of ['other', 'unused']) ir.operations[0].parameters.push({ name, type: 'boolean', optional: false });
    assert.deepEqual(analyzeSpec(ir).diagnostics.filter(d => d.code === 'condition.contradiction').map(d => d.rule), ['target']);
    const result = analyzeSpec(ir, { rule: 'target' });
    assert.deepEqual(result.focus?.dependencies.rules, ['other', 'opposite']);
    assert.deepEqual(result.diagnostics.map(d => [d.rule, d.code]), [['target', 'condition.contradiction']]);
  }
});

test('соседнее условие с тем же путём другой операции остаётся вне области', () => {
  const target = rule('target', 'requires', [path('arg.flag')]);
  const unrelated = rule('unrelated', 'requires', [{ next: { and: [equal(path('event'), foreign), path('arg.flag')] } }]);
  const ir = specification(target, unrelated);
  assert.ok(analyzeSpec(ir).diagnostics.some(d => d.rule === unrelated.id && d.code === 'condition.path'));
  const result = analyzeSpec(ir, { rule: target.id });
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result.focus?.dependencies.rules, []);
});

test('отбор соседей читает общий лист выражения ограниченное число раз', () => {
  let visits = 0;
  const leaf = new Proxy(equal(path('arg.other'), 'x'.repeat(8192)), {
    getOwnPropertyDescriptor(target, key) {
      visits++;
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
  });
  let expr: unknown = leaf;
  for (let i = 0; i < 12; i++) expr = { or: [expr, expr] };
  const ir = specification(rule('target', 'requires', [path('arg.flag')]), rule('unrelated', 'requires', [expr]));
  const result = analyzeSpec(ir, { rule: 'target' });
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result.focus?.dependencies.rules, []);
  assert.ok(visits > 0 && visits < 64, 'Посещений общего листа: ' + visits);
});

test('полная и точечная проверки находят дубликаты глубоких и больших условий', () => {
  function nested() {
    let value: unknown = true;
    for (let i = 0; i < 66; i++) value = { and: [value] };
    return value;
  }
  const long = 'x'.repeat(1_010_000);
  const named = (suffix: string) => equal({ literal: long + suffix }, { literal: long + suffix });
  const wide = () => ({ and: Array.from({ length: 1050 }, () => ({ define: [
    { name: 'unused', params: Array.from({ length: 64 }, (_, i) => 'var' + i), body: true }, true,
  ] })) });
  withComputeLimits({ ...defaultLimits, 'condition-depth': 80, 'condition-nodes': 4000,
    'condition-work': 1000000 }, () => {
    for (const [first, second, different] of [[nested(), nested(), false], [named('a'), named('a'), named('b')],
      [wide(), wide(), true]]) {
      const ir = specification(rule('first', 'requires', [first]), rule('second', 'requires', [second]),
        rule('different', 'requires', [different]));
      const duplicates = (focus?: { rule: string }) => analyzeSpec(ir, focus).diagnostics
        .filter(d => d.code === 'rule.duplicate').map(d => d.rule);
      assert.deepEqual(duplicates(), ['second']);
      assert.deepEqual(duplicates({ rule: 'second' }), ['second']);
    }
  });
});
