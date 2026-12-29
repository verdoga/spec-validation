import type { Diagnostic } from '../src/index.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runValidation } from '@spec-validation/contracts';
import { experiments } from '../experiments/mutations.mjs';

const { bulletin, parcel } = await experiments();
const fullCoverage = (row: { coverage: Record<string, number | null> }) => assert.deepEqual(Object.values(row.coverage), Array(8).fill(100));

test('Bulletin подтверждает все шесть видов мутаций по точным причинам', async () => {
  const root = fileURLToPath(new URL('../examples/bulletin/', import.meta.url));
  const report = await runValidation({ root, stage: 'mutations', thresholds: { mutations: 100 } });
  assert.deepEqual(report.diagnostics, []);
  const { mutations } = bulletin.full;
  assert.deepEqual(mutations, report.mutations);
  fullCoverage(bulletin.full);
  assert.equal(mutations.detected, 15);
  const expected = {
    transitionTarget: [1, 'STATE_MISMATCH'], invertCondition: [1, 'PRECONDITION_FAILED'],
    removeCall: [5, 'CALL_FORBIDDEN'], replaceSource: [1, 'FLOW_ORIGIN'],
    reverseOrder: [2, 'CALL_ORDER'], changeCount: [5, 'CALL_COUNT'],
  };
  for (const [kind, [count, code]] of Object.entries(expected)) {
    assert.equal(mutations.byKind[kind].detected, count);
    for (const r of mutations.results.filter(r => r.kind === kind)) {
      assert.equal(r.scenarios[0].code, code);
      assert.equal(r.scenarios[0].id, 'release.feature:3');
    }
  }
});

test('При том же покрытии пробел в ожиданиях отличается от недоступного источника', () => {
  for (const [row, kind, status] of [
    [bulletin.noState, 'transitionTarget', 'survived'],
    [bulletin.earlyNotice, 'reverseOrder', 'survived'],
    [bulletin.lateDraft, 'replaceSource', 'untested'],
  ]) {
    fullCoverage(row);
    assert.equal(row.mutations.total, 15);
    assert.equal(row.mutations.detected, 14);
    const gap = row.mutations.results.filter(r => r.status !== 'detected');
    assert.deepEqual(gap.map(r => [r.kind, r.status]), [[kind, status]]);
    if (status === 'untested') assert.equal(gap[0].reason, 'alternative-unobserved');
  }
  const weak = bulletin.previewOnly.mutations;
  assert.equal(weak.percent, null);
  assert.equal(weak.untested, 15);
  assert.ok(weak.results.every(r => r.reason === 'uncovered'));
});

test('Шесть заведомых нарушений исходного контракта дают ожидаемые ошибки без мутаций', () => {
  const actual = Object.entries(bulletin.controls).map(([id, errors]) => [id, errors.map(e => e.code)]);
  assert.deepEqual(Object.fromEntries(actual), {
    wrongSource: ['FLOW_ORIGIN'], missingNotice: ['CALL_COUNT'], missingCopy: ['CALL_COUNT'],
    wrongState: ['STATE_MISMATCH'], invalidRevision: ['PRECONDITION_FAILED'], beforeBoth: ['CALL_ORDER'],
  });
});

test('Постусловие анонса исключает обе перестановки с публикацией между копиями', () => {
  for (const order of ['EWA', 'WEA']) {
    assert.deepEqual(bulletin.orders[order], { original: 'passed', stricter: 'passed' });
  }
  for (const order of ['EAW', 'WAE']) {
    assert.deepEqual(bulletin.orders[order], { original: 'passed', stricter: 'POSTCONDITION_FAILED' });
  }
  for (const order of ['AEW', 'AWE']) {
    assert.deepEqual(bulletin.orders[order], { original: 'CALL_ORDER', stricter: 'CALL_ORDER' });
  }
});

test('Parcel требует граничный пример даже при обнаружении всех применимых подмен', () => {
  const failures = (errors: Diagnostic[]) => errors.map(e => [e.scenario, e.code]);
  for (const row of Object.values(parcel)) {
    fullCoverage(row);
    assert.equal(row.sensitivity, 100);
    assert.equal(row.mutations.percent, 100);
    const skipped = row.mutations.results.filter(r => r.status === 'skipped');
    assert.deepEqual(skipped.map(r => r.reason).sort(), ['no-alternative', 'order-conflict']);
    assert.deepEqual(failures(row.le11), [['rejection.feature:2', 'POSTCONDITION_FAILED']]);
  }
  assert.equal(parcel.without10.scenarios, 4);
  assert.equal(parcel.without1.scenarios, 4);
  assert.deepEqual(failures(parcel.full.lt10), [['dispatch.feature:19', 'POSTCONDITION_FAILED']]);
  assert.deepEqual(failures(parcel.without1.lt10), failures(parcel.full.lt10));
  assert.deepEqual(failures(parcel.without10.lt10), []);
});
