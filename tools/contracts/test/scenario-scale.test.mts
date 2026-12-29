import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { assessMutations, assessSensitivity, minimizeScenarios, parseFeature,
  runValidation, simulate } from '../src/index.mjs';
import { createSimulator } from '../src/trace.mjs';

const operation = (id: string) => ({ id, parameters: [], returns: ['void'] });
const step = (op: string, alias = 'x') => ({ action: 'call', op, alias, parameters: [], expected: { type: 'void' } });
const feature = (parameters: string) => 'Feature: Sample\nScenario: Run\nWhen I call test(' + parameters +
  ') as x\nThen x is void';

test('разреженное покрытие сохраняет первого из равных свидетелей без прохода по IR на строку', t => {
  for (const n of [100, 200, 400, 800]) {
    const operations = Array.from({ length: n }, (_, i) => operation('Demo.op' + i));
    const rules = operations.map(({ id }) => ({ id: 'ensures:' + id, owner: id, kind: 'ensures',
      args: [{ eq: [{ path: 'index' }, 0] }] }));
    let reads = 0;
    const ir = { types: [], operations, get rules() { reads++; return rules; } };
    const scenarios = operations.flatMap(({ id }, i) => [1, 2].map(j => ({
      id: id + '.' + j, status: 'passed', steps: [step(id)], hits: { conditions: [rules[i].id] },
    })));
    const start = performance.now();
    const mutations = assessMutations(ir, scenarios);
    const result = minimizeScenarios(ir, scenarios, { mutations });
    t.diagnostic(n + ' операций, ' + scenarios.length + ' сценариев за ' +
      Math.round(performance.now() - start) + ' мс, обращений к правилам ' + reads);
    assert.ok(reads < 100);
    assert.equal(mutations.detected, n);
    assert.equal(mutations.replays, n);
    assert.equal(result.verified, true);
    assert.equal(result.reason, 'greedy-size');
    assert.equal(result.obligations, n * 4);
    assert.deepEqual(result.kept, operations.map(op => op.id + '.1'));
    assert.deepEqual(result.removed, operations.map(op => op.id + '.2'));
  }
});

test('две тысячи переходов одной операции, независимые повторы и обновление внешнего IR', t => {
  const n = 2000, op = 'Demo.advance';
  const members = Array.from({ length: n + 1 }, (_, i) => 'Phase.X' + i);
  const rules = [{ id: 'p', kind: 'protocol', owner: 'Phase', args: [members[0]] }];
  const steps = [];
  for (let i = 0; i < n; i++) {
    rules.push({ id: 'r' + i, kind: 'transition', owner: op, args: [members[i], members[i + 1], 'void'] });
    steps.push(step(op, 's' + i));
  }
  const ir = { operations: [operation(op)], rules, types: [{ id: 'Phase', kind: 'Enum', members }] };
  const input = { id: 'state', steps };
  const start = performance.now();
  const { scenario } = simulate(ir, input);
  t.diagnostic(n + ' переходов за ' + Math.round(performance.now() - start) + ' мс');
  assert.equal(scenario.status, 'passed');
  assert.deepEqual(scenario.hits.transitions, rules.slice(1).map(r => r.id));
  const replay = createSimulator(ir);
  const first = replay.calls(scenario);
  assert.equal(first[0].old.Phase, 'X0');
  assert.equal(first.at(-1).new.Phase, 'X2000');
  const one = { id: 'one', steps: [steps[0], { action: 'state', initial: false, state: members[1] }] };
  const result = replay.run(one).scenario;
  assert.equal(result.status, 'passed');
  assert.equal(assessSensitivity(ir, [result]).detected, 1);
  assert.equal(assessMutations(ir, [result]).detected, 1);
  rules[1] = { ...rules[1], args: [members[0], members[2], 'void'] };
  assert.equal(simulate(ir, one).diagnostics[0].code, 'STATE_MISMATCH');
  assert.equal(first.at(-1).new.Phase, 'X2000');
});

test('последняя неполная ветвь дерева выбора сохраняет оценку после покрытия первой строки', () => {
  const ir = { operations: ['a', 'b', 'c'].map(operation), rules: [], types: [] };
  const scenarios = Array.from({ length: 26 }, (_, i) => ({
    id: 's' + i, status: 'passed', steps: i < 24 ? [step('a', 'a'), step('b', 'b')] : [step('c')],
  }));
  const result = minimizeScenarios(ir, scenarios);
  assert.equal(result.verified, true);
  assert.deepEqual(result.kept, ['s0', 's24']);
});

test('глубина и число элементов JSON ограничены до создания громоздкой фикстуры', () => {
  const nested = (n: number) => '['.repeat(n) + '0' + ']'.repeat(n);
  const parse = (value: string) => parseFeature(feature('a=' + value)).diagnostics;
  assert.deepEqual(parse(nested(64)), []);
  assert.deepEqual(parse('[{"a":[1,2],"b":"[\\\"x\\\"]"},{"a":1}]'), []);
  assert.match(parse(nested(50_000))[0].message, /Глубина JSON/);
  assert.match(parse('[{"a":[],"\\u0061":1}]')[0].message, /Повтор ключа/);
  assert.match(parse('[' + '0,'.repeat(500_000) + '0]')[0].message, /Слишком много/);
  assert.deepEqual(parse('[' + '0,'.repeat(499_999) + '0]'), []);
});

test('общая ссылка на массив не обходит тип, ограничения поля и инварианты', t => {
  const n = 4000, op = 'Demo.accept';
  const array = { name: 'items', type: 'int32[]' };
  const strict = { ...array, minItems: n + 1 };
  const ir = { types: [], rules: [], operations: [
    { ...operation(op), parameters: [array] }, { ...operation('strict'), parameters: [strict] },
  ] };
  const given = { action: 'given', alias: 'rows', type: array.type, value: Array.from({ length: n }, (_, i) => i) };
  const input = (id: string, i: number) => ({ ...step(id, 's' + i), parameters: [{ name: 'items', ref: 'rows' }] });
  const steps = [given];
  for (let i = 0; i < n; i++) steps.push(input(op, i));
  const observed = [];
  const start = performance.now(), before = process.memoryUsage().heapUsed;
  const { scenario } = simulate(ir, { id: 'bulk', steps }, undefined, observed);
  t.diagnostic(n + ' ссылок на массив длины ' + n + ' за ' + Math.round(performance.now() - start) +
    ' мс, изменение занятой кучи ' + Math.round((process.memoryUsage().heapUsed - before) / 1048576) + ' МиБ');
  assert.equal(scenario.status, 'passed');
  assert.equal(observed.length, n);
  assert.ok(observed.every(o => o.arg.items === observed[0].arg.items));
  assert.notEqual(observed[0].arg.items, given.value);
  const pair = { id: 'two', steps: [given, input(op, 0), input('strict', 1)] };
  assert.match(simulate(ir, pair).diagnostics[0].message, /minItems/);
  delete strict.minItems;
  strict.type = 'string[]';
  assert.equal(simulate(ir, pair).diagnostics[0].code, 'TYPE_MISMATCH');
  strict.type = 'int32[]';
  ir.rules.push({ id: 'bound', kind: 'invariant', owner: 'strict::parameters.items',
    subject: { model: 'strict::parameters', name: 'items', type: 'int32[]' },
    args: [{ gt: [{ count: { path: 'self' } }, n] }] });
  assert.equal(simulate(ir, pair).diagnostics[0].code, 'INVARIANT_FAILED');
  ir.rules[0].args[0].gt[1] = n - 1;
  pair.steps.push(input('strict', 2));
  assert.deepEqual(simulate(ir, pair).scenario.hits.conditions, ['bound', 'bound']);
});

test('крупный файл с ошибками передаёт все диагностики в отчёт без переполнения стека', async t => {
  const root = await mkdtemp(join(tmpdir(), 'spec-arguments-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const count = 135_000;
  const args = Array.from({ length: count }, (_, i) => 'p' + i + '=$missing').join(',');
  await writeFile(join(root, 'args.feature'), feature(args));
  const result = await runValidation({ root, stage: 'gherkin' });
  assert.equal(result.ok, false);
  assert.equal(result.diagnostics.length, count);
  assert.ok(result.diagnostics.every(d => d.code === 'UNKNOWN_ALIAS' && d.source.line === 3));
});

test('прямой API отклоняет многократное ожидание отказа без рекурсии по префиксам', () => {
  const ir = { operations: [operation('run')], types: [], rules: [] };
  const steps = [];
  for (let i = 0; i < 10_000; i++) {
    steps.push(step('run', 's' + i), { action: 'violation', code: 'PRECONDITION_FAILED' });
  }
  const result = simulate(ir, { id: 'many', steps });
  assert.equal(result.scenario.status, 'invalid');
  assert.equal(result.diagnostics[0].code, 'VIOLATION_POSITION');
});

test('прямой API не пропускает отдельное ожидание отказа в середине успешной трассы', () => {
  const ir = { operations: [operation('run')], types: [], rules: [] };
  const steps = [step('run', 'one'), step('run', 'two')];
  assert.equal(simulate(ir, { id: 'plain', steps }).scenario.status, 'passed');
  steps.splice(1, 0, { action: 'violation', code: 'PRECONDITION_FAILED', source: { line: 42 } });
  const result = simulate(ir, { id: 'early', steps });
  assert.equal(result.scenario.status, 'invalid');
  assert.equal(result.diagnostics[0].code, 'VIOLATION_POSITION');
  assert.equal(result.diagnostics[0].source.line, 42);
});

test('на глубокой ветви vars различает дальнего предка и независимый ранний результат', t => {
  const n = 3000, site = 'S.next', path = { path: 'vars.other' };
  const ir = { types: [], operations: [
    { ...operation('source'), returns: ['1'] }, { ...operation('root'), returns: ['1'] },
    { ...operation('visit'), parameters: [{ name: 'more', type: 'boolean' }] },
  ], rules: [
    { id: 'first', owner: 'root', kind: 'call', args: [site, 'visit'] },
    { id: 'next', owner: 'visit', kind: 'call', args: [site, 'visit', { when: { path: 'arg.more' } }] },
    { id: 'seen', owner: 'visit', kind: 'requires', args: [{ eq: [path, 1] }] },
  ] };
  const steps = ['other', 'owner'].map((alias, i) => ({
    ...step(i ? 'root' : 'source', alias), expected: { action: 'result', alias, type: '1' },
  }));
  for (let i = 0; i < n; i++) steps.push({
    action: 'call', op: 'visit', alias: 'v' + i, parent: i ? 'v' + (i - 1) : 'owner', site,
    parameters: [{ name: 'more', value: i + 1 < n }],
  });
  steps.push(steps[0].expected, steps[1].expected);
  const input = { id: 'deep', steps }, start = performance.now();
  const first = createSimulator(ir).run(input);
  assert.equal(first.scenario.status, 'passed');
  assert.equal(first.scenario.hits.conditions.filter(id => id === 'seen').length, n);
  path.path = 'vars.owner';
  const blocked = createSimulator(ir).run(input);
  assert.equal(blocked.scenario.status, 'unknown');
  assert.equal(blocked.diagnostics[0].rule, 'seen');
  t.diagnostic('Два прогона по ' + n + ' уровней за ' + Math.round(performance.now() - start) + ' мс');
});
