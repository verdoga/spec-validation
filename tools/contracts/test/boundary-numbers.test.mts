import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyzeBoundaries, runValidation, type Spec } from '../src/index.mjs';

const source = { file: 'main.tsp', line: 2, column: 1 };
const n = { path: 'arg.n' };
const json = (value: unknown) => JSON.parse(JSON.stringify(value));

function compare(type: string, literal: unknown, reverse = false) {
  const condition = { lt: reverse ? [literal, n] : [n, literal] };
  const ir: Spec = {
    operations: [{ id: 'check', parameters: [{ name: 'n', type, optional: false }], returns: ['void'] }],
    types: [], rules: [{ id: 'limit', owner: 'check', kind: 'requires', args: [condition], source }],
    operationAliases: {}, formalizationExceptions: [], diagnostics: [],
  };
  const result = analyzeBoundaries(ir, [], { strong: true });
  assert.deepEqual(result.diagnostics, []);
  return result;
}

test('Обе стороны сравнения дают одну шкалу для всех записей одинакового порога', () => {
  for (const sign of [1, -1]) {
    const fraction = sign * 100.5, whole = sign * 100;
    for (const arg of [fraction, { literal: fraction }, { decimal: String(fraction) },
        { rational: sign * 201 + '/2' }, { decimal: { literal: String(fraction) } }]) {
      const result = compare('int32', arg, sign < 0);
      assert.deepEqual(result.unsupported, []);
      assert.deepEqual(result.points.map(p => p.value), [Math.floor(fraction), fraction, Math.ceil(fraction)]);
      assert.deepEqual(result.points.map(p => p.reason), [undefined, 'outside-type', undefined]);
      assert.ok(result.points.every(p => p.operator === (sign < 0 ? 'gt' : 'lt') && p.threshold === fraction));
    }
    for (const arg of [whole, { integer: String(whole) }, { decimal: whole + '.0' }, { rational: whole * 2 + '/2' }]) {
      const result = compare('int32', arg, sign < 0);
      assert.equal(result.total, 3);
      assert.deepEqual(result.points.map(p => p.value), [whole - 1, whole, whole + 1]);
    }
  }
});

test('Дробь около целого не округляется до порога, в том числе за границей безопасных чисел', () => {
  for (const sign of ['', '-']) {
    const result = compare('integer', { decimal: sign + '100.0000000000000000001' });
    assert.deepEqual(result.points.filter(p => p.available).map(p => p.value), sign ? [-101, -100] : [100, 101]);
    assert.deepEqual(result.points[1].threshold.$rational, [sign + '1000000000000000000001', '10000000000000000000']);
    assert.deepEqual(result.unsupported, []);
    const large = compare('int64', { rational: sign + '18014398509481985/2' });
    assert.deepEqual(json(large.points.filter(p => p.available).map(p => p.value)),
      (sign ? ['-9007199254740993', '-9007199254740992'] : ['9007199254740992', '9007199254740993'])
        .map($integer => ({ $integer })));
  }
});

test('Вещественные типы сохраняют соседей Number, неизвестные пороги явно отмечены', () => {
  for (const type of ['float64', 'numeric', 'decimal']) {
    for (const arg of [0.5, { decimal: '0.5' }, { rational: '1/2' }]) {
      const result = compare(type, arg);
      assert.deepEqual(result.unsupported, []);
      assert.deepEqual(result.points.map(p => p.value), [0.49999999999999994, 0.5, 0.5000000000000001]);
    }
    const third = compare(type, { rational: '1/3' });
    assert.equal(third.reason, 'unsupported');
    assert.deepEqual(third.unsupported.map(p => [p.position, p.reason]),
      ['below', 'at', 'above'].map(position => [position, 'numeric-limit']));
  }
  for (const arg of [{ rational: '1/0' }, { decimal: '9'.repeat(4097) }, 2 ** 53]) {
    const result = compare('integer', arg);
    assert.equal(result.reason, 'unsupported');
    assert.deepEqual(result.unsupported.map(p => [p.rule, p.reason, p.source]), [['limit', 'numeric-limit', source]]);
  }
});

test('На обеих границах безопасных чисел numeric, int64 и integer продолжаются с шагом один', () => {
  for (const type of ['numeric', 'int64', 'integer']) for (const sign of [1, -1]) {
    const safe = sign * Number.MAX_SAFE_INTEGER;
    const next = BigInt(safe) + BigInt(sign);
    for (const [arg, center] of [[safe, BigInt(safe)], [{ integer: String(next) }, next]] as const) {
      const result = compare(type, arg);
      assert.equal(result.total, 3);
      assert.deepEqual(result.unsupported, []);
      assert.deepEqual(json(result.points.map(p => p.value)), [center - 1n, center, center + 1n].map(k =>
        Number.isSafeInteger(Number(k)) ? Number(k) : { $integer: String(k) }));
    }
  }
});

async function fixture(t: TestContext, code: string, values: [unknown, boolean][]) {
  const root = await mkdtemp(join(tmpdir(), 'boundary-number-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.tsp'), 'import "@spec-validation/contracts"; using Spec; namespace App;\n' + code);
  await writeFile(join(root, 'rows.feature'), 'Feature: Values\n' + values.map(([v, ok], i) =>
    'Scenario: Row ' + i + '\nWhen I call App.check(n=' + JSON.stringify(v) + ') as r' + i + '\nThen ' +
      (ok ? 'r' + i + ' is void' : 'violation PRECONDITION_FAILED') + '\n').join(''));
  return runValidation({ root, stage: 'strong' });
}

test('Строгий режим требует обоих соседей точного порога и принимает свидетельство на границе numeric', async t => {
  for (const threshold of ['#{decimal:"100.5"}', '#{rational:"201/2"}']) {
    const code = '@requires(#{lt: #[#{path:"arg.n"},' + threshold + ']}) op check(n:int32):void;';
    const missing = await fixture(t, code, [[1, true], [150, false]]);
    assert.deepEqual(missing.diagnostics.map(d => d.code), ['BOUNDARIES_LOW']);
    assert.equal(missing.boundaries.missing.length, 2);
    const full = await fixture(t, code, [[100, true], [101, false]]);
    assert.deepEqual(full.diagnostics, []);
    assert.equal(full.boundaries.percent, 100);
  }
  const code = '@requires(#{le: #[#{path:"arg.n"},9007199254740991]}) op check(n:numeric):void;';
  for (const last of ['9007199254740993', '9007199254740992']) {
    const result = await fixture(t, code, [[9007199254740990, true], [9007199254740991, true], [{ $integer: last }, false]]);
    const full = last.endsWith('2');
    assert.deepEqual(result.diagnostics.map(d => d.code), full ? [] : ['BOUNDARIES_LOW']);
    assert.deepEqual(result.boundaries.unsupported, []);
    assert.equal(result.boundaries.covered, full ? 3 : 2);
    assert.equal(result.boundaries.total, 3);
    assert.equal(result.boundaries.points[2].value.$integer, '9007199254740992');
  }
});
