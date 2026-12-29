import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runValidation } from '../src/index.mjs';
import { compileSpec } from '../src/compiler.mjs';
import { parseFeature, runScenarios } from '../src/gherkin.mjs';
import { simulate } from '../src/trace.mjs';
import { minimizeScenarios } from '../src/minimize.mjs';
import { assessMutations } from '../src/mutations.mjs';
import { assessSensitivity } from '../src/sensitivity.mjs';

async function load(name: string, features: string[]) {
  const root = fileURLToPath(new URL('../examples/' + name + '/', import.meta.url));
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  const { scenarios, diagnostics } = await runScenarios(ir, { root, features });
  assert.deepEqual(diagnostics, []);
  return { ir, scenarios };
}
const dispatch = await load('dispatch', ['dispatch.feature', 'rejection.feature']);
const bulletin = await load('bulletin', ['release.feature', 'preview.feature']);
const approval = await load('approval', ['approval.feature']);

test('Одинаковые названия и повтор файла не вытесняют граничную точку и ожидаемые отказы', () => {
  const { ir, scenarios } = dispatch;
  const rows = scenarios.map(s => ({ ...s, name: 'Одинаковое название' }));
  const extra = rows.map(s => ({ ...s, id: 'second/' + s.id }));
  const before = JSON.stringify([ir.rules, rows, extra]);
  const report = minimizeScenarios(ir, [...rows, ...extra], { strong: true });
  assert.equal(report.verified, true);
  assert.equal(report.optimal, true);
  assert.equal(report.kept.length, 5);
  assert.equal(report.removed.length, 5);
  assert.deepEqual(report.kept.map(s => s.replace('second/', '')), scenarios.map(s => s.id));
  assert.ok(report.essential.find(r => r.scenario.endsWith('dispatch.feature:19'))
    .unique.some(k => k.startsWith('boundary:') && k.endsWith(':at')));
  assert.equal(JSON.stringify([ir.rules, rows, extra]), before);
});

test('Ранняя остановка после первого обнаружения не делает его уникальным', () => {
  const { ir, scenarios } = dispatch;
  const result = minimizeScenarios(ir, scenarios);
  for (const id of ['dispatch.feature:18', 'dispatch.feature:19']) {
    const row = result.essential.find(r => r.scenario === id);
    assert.ok(!row.unique.some(key => /^(mutation|sensitivity):/.test(key)));
  }
  const b = minimizeScenarios(bulletin.ir, bulletin.scenarios);
  assert.deepEqual(b.removed, ['preview.feature:2']);
  assert.ok(b.essential.every(r => !r.unique.some(key => key.includes('invertCondition'))));
  const a = minimizeScenarios(approval.ir, approval.scenarios, { strong: true });
  assert.deepEqual(a.removed, ['approval.feature:23']);
  assert.equal(a.obligations, 38);
});

test('Единственный чувствительный сценарий защищён от замены слабым дублем', () => {
  const { ir, scenarios } = bulletin;
  const strong = scenarios[0];
  const weak = simulate(ir, { ...strong, id: 'blind.feature:1', steps: strong.steps.filter(s => s.action !== 'state') }).scenario;
  assert.equal(weak.status, 'passed');
  assert.equal(assessMutations(ir, [weak]).survived, 1);
  const result = minimizeScenarios(ir, [weak, strong]);
  assert.deepEqual(result.kept, [strong.id]);
  assert.deepEqual(result.removed, [weak.id]);
  assert.equal(result.verified, true);
});

test('Неполные оценки, повторы идентификатора и некорректный исходник оставляют весь набор', () => {
  const { ir, scenarios } = bulletin;
  const limited = { budget: 0 };
  for (const [suite, options, reason] of [
    [scenarios, { mutations: assessMutations(ir, scenarios, limited) }, 'mutation-budget'],
    [scenarios, { sensitivity: assessSensitivity(ir, scenarios, limited) }, 'sensitivity-budget'],
    [[...scenarios, scenarios[0]], {}, 'duplicate-id'],
    [[{ ...scenarios[0], status: 'invalid' }], {}, 'invalid-scenarios'],
    [[], {}, 'no-scenarios'],
  ]) {
    const result = minimizeScenarios(ir, suite, options);
    assert.equal(result.reason, reason);
    assert.equal(result.verified, false);
    assert.deepEqual(result.kept, suite.map(s => s.id));
    assert.deepEqual(result.removed, []);
  }
});

test('Точный поиск улучшает жадный выбор, а резерв на большом наборе сообщает ограничение', () => {
  const ir = { rules: [], types: [], operations: [...'abcdef'].map(id => ({ id, parameters: [], returns: ['void'] })) };
  function make(ops: string, index: number) {
    const text = [...ops].map(op => 'When I call ' + op + '() as ' + op + '\nThen ' + op + ' is void').join('\n');
    const parsed = parseFeature('Feature: X\nScenario: X\n' + text, index + '.feature');
    assert.deepEqual(parsed.diagnostics, []);
    return simulate(ir, parsed.scenarios[0]).scenario;
  }
  const suite = ['abcd', 'e', 'f', 'abe', 'cdf'].map(make);
  const result = minimizeScenarios(ir, suite);
  assert.deepEqual(result.kept, ['3.feature:2', '4.feature:2']);
  assert.equal(result.optimal, true);
  const more = [...suite, ...Array.from({ length: 20 }, (_, i) => make('a', i + 5))];
  const large = minimizeScenarios(ir, more);
  assert.equal(large.optimal, false);
  assert.equal(large.verified, true);
  assert.equal(large.reason, 'greedy-size');
  assert.equal(large.kept.length, 3);
  const exact = minimizeScenarios(ir, more, { strong: true });
  assert.equal(exact.optimal, true);
  assert.deepEqual(exact.kept, result.kept);
});

test('Отдельный API strong и полная цепочка видят свидетельство после тысячи повторов', async t => {
  const root = await mkdtemp(join(tmpdir(), 'spec-strong-minimize-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.tsp'), `
    import "@spec-validation/contracts";
    using Spec;
    @protocol(P.Start, int32, {terminal: [P.Done]}) enum P { Start, Done }
    @transition(P.Start, P.Done, void) op go(n:int32):void;
  `);
  const weak = Array.from({ length: 1000 }, (_, i) => '      | ' + i + ' |').join('\n');
  await writeFile(join(root, 'example.feature'), `Feature: Guard
  Scenario Outline: Return <n>
    When I call go(n=<n>) as job
    Then job is void
    Examples:
      | n |
${weak}
  Scenario: Confirm state
    When I call go(n=1000) as job
    Then job is void
    And state P.Done
`);
  const report = await runValidation({ root, stage: 'strong' });
  assert.equal(report.ok, true, JSON.stringify(report.diagnostics));
  assert.equal(report.mutations.replays, 1001);
  assert.equal(report.sensitivity.replays, 1001);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  const independent = minimizeScenarios(ir, report.scenarios, { strong: true });
  assert.deepEqual(independent, report.minimize);
  assert.deepEqual(independent.kept, [report.scenarios.at(-1).id]);
});
