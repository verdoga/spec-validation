import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyzeSpec, compileSpec, parseFeature, runScenarios, runValidation, simulate, type Spec } from '../src/index.mjs';

const root = fileURLToPath(new URL('../examples/releases/', import.meta.url));
const entries = ['main.tsp'], features = ['recovery.feature'];
const source = () => readFile(join(root, entries[0]), 'utf8');
const feature = () => readFile(join(root, features[0]), 'utf8');

async function temporary(t: TestContext, text: string) {
  const dir = await mkdtemp(join(tmpdir(), 'spec-recovery-plan-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, entries[0]), text);
  return dir;
}

async function load(root: string) {
  const ir = await compileSpec({ root, entries });
  assert.deepEqual(ir.diagnostics, []);
  return ir;
}

function modify(ir: Spec, patch: Record<string, unknown>): Spec {
  return { ...ir, rules: ir.rules.map(rule => rule.kind === 'recoveryPlan'
    ? { ...rule, args: [{ ...rule.args[0], ...patch }] } : rule) };
}

test('проверяет оба среза каждой записи и фиксации и различает два поколения', async () => {
  const ir = await load(root);
  const analysis = analyzeSpec(ir);
  assert.deepEqual(analysis.diagnostics, []);
  const [result] = analysis.recoveryPlans;
  assert.equal(result.operation, 'ReleaseDesk.publish');
  assert.equal(result.status, 'verified');
  assert.equal(result.reason, 'abstract-fault-model');
  assert.equal(result.faultPoints, 6);
  const { nodes, edges } = analysis.behavior.export();
  const phase = new Map(nodes.filter(node => node.attributes.kind === 'RecoveryPhase')
    .map(node => [node.key, node.attributes.phase]));
  const faults = edges.filter(edge => ['recoveryFaultBefore', 'recoveryFaultAfter'].includes(edge.attributes.kind));
  assert.equal(faults.length, 6);
  assert.deepEqual(faults.map(edge => edge.attributes.written).slice(0, 5), [0, 1, 1, 2, 2]);
  assert.equal(phase.get(faults.at(-1).target), 'pending-new');
  const restores = edges.filter(edge => edge.attributes.kind === 'recoveryRestore');
  assert.deepEqual(restores.map(edge => [phase.get(edge.source), phase.get(edge.target)]),
    [['pending-old', 'stable-old'], ['pending-new', 'stable-new']]);
  assert.equal(edges.filter(edge => edge.attributes.kind === 'recoverySite').length, 6);
});

test('ослабление запрета чтения даёт точную трассу смешанной публикации', async t => {
  const dir = await temporary(t, (await source()).replace('pendingRead: "blocked"', 'pendingRead: "allow"'));
  for (const stage of ['check', 'strong']) {
    const result = await runValidation({ root: dir, stage, requireFormalization: false });
    assert.equal(result.ok, false);
    const errors = result.diagnostics.filter(d => d.severity === 'error');
    assert.equal(errors.length, 1, JSON.stringify(errors));
    const [error] = errors;
    assert.equal(error.code, 'recovery.pending-read');
    assert.match(error.message, /manifest=new, summary=old/);
    assert.deepEqual(error.value, { trace: [
      'write ReleaseDesk.Site.manifest', 'fault after ReleaseDesk.Site.manifest before ReleaseDesk.Site.commit',
      'rollback failed ReleaseDesk.Site.rollback', 'read ReleaseDesk.Site.read',
    ], committed: false, pending: true, written: 1, fields: { manifest: 'new', summary: 'old' } });
    assert.equal(error.source.file, 'main.tsp');
    assert.equal(result.recoveryPlans[0].status, 'violated');
    assert.equal(result.summary.verification.checks.recoveryPlans.errors, 1);
  }
});

test('неверное поколение отката и каждого восстановления сообщается отдельно', async () => {
  const ir = await load(root);
  for (const [option, value, code] of [
    ['rollbackRestores', 'new', 'recovery.rollback'],
    ['recoverBeforeCommit', 'new', 'recovery.before-commit'],
    ['recoverAfterCommit', 'old', 'recovery.after-commit'],
  ]) {
    const result = analyzeSpec(modify(ir, { [option]: value }));
    assert.deepEqual(result.diagnostics.map(d => d.code), [code]);
    assert.equal(result.diagnostics[0].value.actual, value);
    assert.equal(result.recoveryPlans[0].faultPoints, 6);
  }
});

test('ссылки на обязательные поля и одиночные вызовы и их исходы проверяются', async t => {
  const text = await source();
  for (const [code, invalid] of [
    ['recovery.snapshot', text.replace('@snapshot(Publication)', '')],
    ['recovery.site', text.replace('read: "ReleaseDesk.Site.read"', 'read: "ReleaseDesk.Site.missing"')],
    ['recovery.site', text.replace('read: "ReleaseDesk.Site.read"', 'read: "ReleaseDesk.Site.recover"')],
    ['recovery.site', text.replace('@call(Site.manifest, replace)', '@call(Site.manifest, replace, { count: 2 })')],
    ['recovery.field', text.replace('field: "summary"', 'field: "manifest"')],
    ['recovery.field', text.replace('summary: string;', 'summary?: string;')],
    ['recovery.value', text.replace('value: "value"', 'value: "missing"')],
    ['recovery.type', text.replace('summary: string;', 'summary: int32;')],
    ['recovery.outcome', text.replace('op undo(): Done | Interrupted;', 'op undo(): Done;')],
    ['recovery.outcome', text.replace('op open(): Publication | RecoveryRequired;', 'op open(): Done | RecoveryRequired;')],
    ['recovery.options', text.replace('pendingRead: "blocked"', 'pendingRead: "unknown"')],
  ]) {
    const ir = await load(await temporary(t, invalid));
    const { diagnostics, recoveryPlans } = analyzeSpec(ir);
    assert.ok(diagnostics.some(d => d.code === code && d.rule && d.source?.line), JSON.stringify(diagnostics));
    assert.equal(recoveryPlans[0].status, 'unchecked');
    assert.equal(recoveryPlans[0].faultPoints, undefined);
  }
  const ir = await load(root);
  const sparse = analyzeSpec(modify(ir, { writes: Array(10_000_000) }));
  assert.deepEqual(sparse.diagnostics.map(d => d.code), ['recovery.options']);
});

test('пропуск модели восстановления связан с ошибками именно её правила', async t => {
  const text = (await source()).replace('@call(Site.manifest, replace)', '@call(Site.manifest, replace, { count: 0 })')
    .replace('op publish(', '@requires(#{path:"arg.unrelated"}) op publish(') +
    '\n@recoveryPlan(#{}) op another():void;\n';
  const root = await temporary(t, text);
  for (const stage of ['check', 'strong']) {
    const report = await runValidation({ root, stage, requireFormalization:false });
    assert.equal(report.ok, false);
    const omission = report.summary?.omissions?.find(item => item.reason === 'unchecked-plan');
    assert.ok(omission?.diagnosticIndices);
    assert.equal(omission.kind, 'diagnostic');
    assert.deepEqual(omission.sections, ['recoveryPlans']);
    const causes = omission.diagnosticIndices.map(index => report.diagnostics[index]);
    assert.deepEqual(causes.map(item => item.code).sort(), ['recovery.dependency', 'recovery.options']);
    const unchecked = report.recoveryPlans.filter(plan => plan.status === 'unchecked');
    assert.deepEqual(new Set(causes.map(item => item.rule)), new Set(unchecked.map(plan => plan.rule)));
    const dependency = causes.find(item => item.code === 'recovery.dependency');
    const call = report.diagnostics.find(item => item.code === 'call.count');
    const unrelated = report.diagnostics.find(item => item.code === 'condition.path');
    assert.ok(call?.rule && dependency?.rules?.includes(call.rule));
    assert.equal(unrelated?.owner, dependency.owner);
  }
});

test('Gherkin сверяет порядок, запрет чтения и наблюдаемые поля снимка', async () => {
  const ir = await load(root);
  const valid = await runScenarios(ir, { root, features });
  assert.deepEqual(valid.diagnostics, []);
  assert.deepEqual(valid.scenarios.map(item => item.status), ['passed', 'passed', 'passed']);
  const text = await feature();
  for (const [code, invalid] of [
    ['RECOVERY_PENDING_READ', text.replace('read is ReleaseDesk.RecoveryRequired',
      'read is ReleaseDesk.Publication = {"manifest":"m2","summary":"s1"}')],
    ['RECOVERY_SNAPSHOT', text.replace('snapshot after publication = {"manifest":"m2","summary":"s2"}',
      'snapshot after publication = {"manifest":"m1","summary":"s1"}')],
    ['RECOVERY_READ', text.replace('read is ReleaseDesk.Publication = {"manifest":"m2","summary":"s2"}',
      'read is ReleaseDesk.Publication = {"manifest":"m2","summary":"s1"}')],
    ['RECOVERY_OUTCOME', text.replace('publication is ReleaseDesk.Interrupted', 'publication is ReleaseDesk.Done')],
    ['RECOVERY_ORDER', text.replace(`    Then manifest is ReleaseDesk.Done\n    When I call ReleaseDesk.replace(value="s2") as summary at publication.ReleaseDesk.Site.summary`,
      `    When I call ReleaseDesk.replace(value="s2") as summary at publication.ReleaseDesk.Site.summary\n    Then manifest is ReleaseDesk.Done`)],
    ['RECOVERY_ORDER', text.replace('    Then summary is ReleaseDesk.Done\n',
      '    Then summary is ReleaseDesk.Done\n    And publication is ReleaseDesk.Done\n')
      .replace('    And publication is ReleaseDesk.Done\n    And snapshot after', '    And snapshot after')],
    ['RECOVERY_ORDER', text.replace('    Then summary is ReleaseDesk.Done\n',
      '    Then summary is ReleaseDesk.Done\n    And snapshot after publication = {"manifest":"m2","summary":"s2"}\n')
      .replace('    And publication is ReleaseDesk.Done\n    And snapshot after publication = {"manifest":"m2","summary":"s2"}',
        '    And publication is ReleaseDesk.Done')],
  ]) {
    const parsed = parseFeature(invalid);
    assert.deepEqual(parsed.diagnostics, []);
    const outcomes = parsed.scenarios.flatMap(scenario => simulate(ir, scenario).diagnostics);
    assert.deepEqual(outcomes.map(d => d.code), [code], JSON.stringify(outcomes));
    assert.ok(outcomes[0].source?.line && outcomes[0].rule);
  }
});

test('ошибочный исход со сделанными записями может оставить восстановление по журналу', async t => {
  const dir = await temporary(t, (await source()).replace('{ after: Site.summary, on: Interrupted }',
    '{ after: Site.summary, on: Interrupted, when: { path: "arg.resume" } }'));
  const ir = await load(dir);
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);
  const pending = (await feature()).replace(
    '    When I call ReleaseDesk.undo() as rollback at publication.ReleaseDesk.Site.rollback\n' +
    '    Then rollback is ReleaseDesk.Done\n    And publication is ReleaseDesk.Interrupted',
    '    And publication is ReleaseDesk.Interrupted').replace(
    'snapshot after publication = {"manifest":"m1","summary":"s1"}',
    'snapshot after publication = {"manifest":"m2","summary":"s1"}');
  const parsed = parseFeature(pending);
  assert.deepEqual(parsed.diagnostics, []);
  const result = simulate(ir, parsed.scenarios[0]);
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.scenario.status, 'passed');
});

test('незавершённое восстановление блокирует следующую публикацию того же экземпляра', async t => {
  const [, rollback, , commit] = (await feature()).split(/^  Scenario: .*\n/gm);
  const disconnected = rollback.replace('rollback is ReleaseDesk.Done', 'rollback is ReleaseDesk.Interrupted')
    .replace('snapshot after publication = {"manifest":"m1","summary":"s1"}',
      'snapshot after publication = {"manifest":"m2","summary":"s1"}');
  const reopened = commit.replace('resume=true', 'resume=false')
    .replace('snapshot before publication = {"manifest":"m1","summary":"s1"}',
      'snapshot before publication = {"manifest":"m2","summary":"s1"}')
    .replace(/    When I call ReleaseDesk\.replay\(\).*\n    Then recover is ReleaseDesk\.Done\n/, '')
    .replace(/    When I call ReleaseDesk\.open\(\).*\n    Then read is .*\n/, '')
    .replace('    And I call ReleaseDesk.replace',
      '    And I call ReleaseDesk.open() as read at publication.ReleaseDesk.Site.read\n' +
      '    Then read is ReleaseDesk.Publication = {"manifest":"m2","summary":"s1"}\n' +
      '    When I call ReleaseDesk.replace')
    .replaceAll(/\b(as|at|Then|And|before|after) (publication|manifest|summary|commit|read)\b/g, '$1 $2Next');

  function replay(ir: Spec, first: string, second: string, expected: string[]) {
    const parsed = parseFeature('Feature: Публикация\nScenario: Повторное открытие\n' + first + second);
    assert.deepEqual(parsed.diagnostics, []);
    const result = simulate(ir, parsed.scenarios[0]);
    assert.deepEqual(result.diagnostics.map(d => d.code), expected, JSON.stringify(result.diagnostics));
    assert.equal(result.scenario.status, expected.length ? 'invalid' : 'passed');
  }

  replay(await load(root), disconnected, reopened, ['RECOVERY_REQUIRED']);
  const scoped = (await source()).replace('@snapshot(Publication)', 'scalar Edition extends string;\n@snapshot(Publication, Edition)')
    .replace('op publish(resume:', 'op publish(edition: Edition, resume:');
  const ir = await load(await temporary(t, scoped));
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);
  const scopedCall = (body: string, edition: string) => body.replace('publish(', `publish(edition="${edition}", `);
  replay(ir, scopedCall(disconnected, 'A'), scopedCall(reopened, 'A'), ['RECOVERY_REQUIRED']);
  replay(ir, scopedCall(disconnected, 'A'), scopedCall(reopened, 'B'), []);
});

test('подготовленные данные сохраняют результат, граф и причины статической проверки', async t => {
  const dir = await temporary(t, await source());
  await writeFile(join(dir, features[0]), await feature());
  const file = join(dir, 'release.cache');
  const initial = await runValidation({ root: dir, stage: 'check', graphs: true, prepare: file });
  assert.equal(initial.ok, true, JSON.stringify(initial.diagnostics));
  assert.equal(initial.cache.status, 'created');
  for (const stage of ['check', 'strong']) {
    const options = { root: dir, stage, graphs: true, requireFormalization: false };
    const phases: string[] = [];
    const { cache, ...cached } = await runValidation({ ...options, prepared: file }, { phase: phase => phases.push(phase) });
    assert.equal(cache.status, 'reused');
    assert.ok(!phases.includes('check'));
    assert.deepEqual(cached, await runValidation(options));
  }
});
