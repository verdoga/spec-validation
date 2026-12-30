import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyzeCondition, analyzeSpec, evaluateCondition, runValidation } from '@spec-validation/contracts';

const dry = { path: 'old.data.dry' }, warm = { path: 'old.data.warm' };
const level = { if: [dry, 'low', { if: [warm, 'normal', 'high'] }] };
const sample = { old: { data: { dry: true, warm: false } } };
const codes = (expr: unknown) => analyzeCondition(expr).map(d => d.code);

test('отрицание конъюнкции несовместимо только со всеми её обязательными частями', () => {
  const a = { eq: [dry, true] }, b = { eq: [warm, false] };
  const group = { and: [a, { and: [b, { not: warm }] }] };
  const inverse = { not: structuredClone(group) };
  for (const and of [[group, inverse], [inverse, b, { not: warm }, a]]) {
    assert.deepEqual(codes({ and }), ['condition.contradiction']);
    assert.equal(evaluateCondition({ and }), null);
    assert.equal(evaluateCondition({ and }, sample), false);
  }
  const partial = { and: [a, { not: { and: [a, warm] } }] };
  const alternative = { and: [{ or: [dry, warm] }, { not: warm }] };
  for (const expr of [partial, alternative]) {
    assert.equal(evaluateCondition(expr, sample), true);
    assert.deepEqual(codes(expr), []);
  }
});

test('одинаковые вычисления не дают два разных литерала в одном контексте', () => {
  const low = { eq: [level, 'low'] };
  const other = { eq: [{ literal: 'normal' }, structuredClone(level)] };
  const pair = { and: [low, other] };
  assert.deepEqual(codes(pair), ['condition.contradiction']);
  assert.equal(evaluateCondition(pair), null);
  assert.deepEqual(codes({ and: [low, structuredClone(low)] }), []);
  const different = { and: [low, { eq: [{ if: [warm, 'low', 'high'] }, 'high'] }] };
  assert.equal(evaluateCondition(different, sample), true);
  assert.deepEqual(codes(different), []);
  const oversized = 'x'.repeat(65537);
  const choose = (label: unknown) => ({ if: [warm, oversized, label] });
  const unavailableKeys = { and: [{ eq: [choose('low'), 'low'] }, { eq: [choose('high'), 'high'] },
    { not: { eq: [choose('high'), 'low'] } }] };
  assert.equal(evaluateCondition(unavailableKeys, sample), true);
  assert.deepEqual(codes(unavailableKeys), []);
});

test('ключи выражений учитывают порядок обхода полей, равенство данных его игнорирует', () => {
  const a = { literal: { a: 1, b: 2 } }, b = { literal: { b: 2, a: 1 } };
  const first = (x: unknown) => ({ at: [{ keys: x }, 0] });
  const expr = { and: [{ eq: [a, b] }, { eq: [first(a), 'a'] }, { eq: [first(b), 'b'] },
    { not: { eq: [first(b), 'a'] } }] };
  assert.equal(evaluateCondition(expr), true);
  assert.deepEqual(codes(expr), []);
});

test('check разделяет охраны снимка и находит пересечения после изменения каждой пары', async t => {
  const root = await mkdtemp(join(tmpdir(), 'spec-sensor-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = `import "@spec-validation/contracts";
    using Spec;
    namespace Sensor;
    @protocol(Phase.Ready, string, {terminal:[Phase.Stop]}) enum Phase { Ready, Stop }
    model Reading { dry: boolean; warm: boolean; }
    const dry = #{path:"old.data.dry"};
    const warm = #{path:"old.data.warm"};
    const active = #{and: #[dry, warm]};
    const level = #{\`if\`: #[dry, "low", #{\`if\`: #[warm, "normal", "high"]}]};
    @snapshot(Reading)
    @transition(Phase.Ready, Phase.Stop, void, {}, active)
    @transition(Phase.Ready, Phase.Ready, void, {}, #{not: active})
    op switchOn(): void;
    @snapshot(Reading)
    @transition(Phase.Ready, Phase.Stop, void, {}, #{eq: #[level, "low"]})
    @transition(Phase.Ready, Phase.Ready, void, {}, #{eq: #[level, "normal"]})
    @transition(Phase.Ready, Phase.Ready, void, {}, #{eq: #[level, "high"]})
    op classify(): void;`;
  const check = async (text: string) => {
    await writeFile(join(root, 'main.tsp'), text);
    return runValidation({ root, stage: 'check' });
  };
  const clean = await check(source);
  assert.deepEqual(clean.diagnostics, []);
  assert.equal(clean.ok, true);
  const broken = await check(source.replace('not: active', 'not: #{and: #[dry, #{not: warm}]}')
    .replace('[level, "normal"]', '[level, "low"]'));
  assert.deepEqual(broken.diagnostics.map(d => [d.owner, d.code, d.severity]), [
    ['Sensor.switchOn', 'transition.overlap', 'warning'],
    ['Sensor.classify', 'transition.overlap', 'warning'],
  ]);
  assert.ok(broken.diagnostics.every(d => d.transitionOverlap.status === 'unknown'));
  assert.equal(broken.ok, true);
});

test('пределы проверки составных охран не доказывают несовместимость', () => {
  const check = (guards: unknown[]) => analyzeSpec({
    types: [{ id: 'P', kind: 'Enum', members: ['P.S'] }],
    operations: [{ id: 'read', parameters: [], returns: ['void'] }],
    rules: [{ id: 'p', owner: 'P', kind: 'protocol', args: ['P.S'] },
      ...guards.map((guard, i) => ({ id: 'r' + i, owner: 'read', kind: 'transition',
        args: ['P.S', 'P.S', 'void', {}, guard] }))],
  }).diagnostics;
  const signal = { path: 'vars.signal' };
  const long = { and: Array(1100).fill(signal) };
  const longer = { and: [...long.and, { path: 'vars.other' }] };
  assert.deepEqual(codes({ and: [long, longer] }), ['condition.limit']);
  assert.deepEqual(check([long, longer]).map(d => [d.code, d.severity]), [['transition.overlap', 'warning']]);
  const guards = Array.from({ length: 17 }, (_, i) => ({ eq: [{ add: [signal, 1] }, i] }));
  assert.deepEqual(check(guards).map(d => [d.code, d.reason, d.checked]), [['transition.limit', 'pairs', 128]]);
});
