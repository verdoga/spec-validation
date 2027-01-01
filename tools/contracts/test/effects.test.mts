import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { analyzeSpec, compileSpec, parseFeature, simulate } from '../src/index.mjs';
import type { Trace } from '../src/scenario-model.mjs';

test('охрана записи различает итоговые снимки при одинаковом отказе', async t => {
  const root = await mkdtemp(join(tmpdir(), 'spec-effects-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.tsp'), `
import "@spec-validation/contracts";
using Spec;

namespace CacheFile;

@error model Refused { reason: "unavailable"; }
model FileEntry { name: string; }
model OpenObservation {
  beforeOpen?: FileEntry;
  afterOpen?: FileEntry;
}

@snapshot(OpenObservation)
@writes("cache-file", #{and: #[
  #{absent: #{path: "new.data.beforeOpen"}},
  #{exists: #{path: "new.data.afterOpen"}}
]})
op claim(): Refused;
`);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);

  const rules = ir.rules.filter(rule => rule.owner === 'CacheFile.claim');
  const writes = rules.find(rule => rule.kind === 'writes');
  const snapshot = rules.find(rule => rule.kind === 'snapshot');
  assert.ok(writes);
  assert.ok(snapshot);

  const file = { name: 'cache.tmp' };
  const cases = [
    { name: 'File created', observation: { afterOpen: file }, applies: true },
    { name: 'File already existed', observation: { beforeOpen: file, afterOpen: file }, applies: false },
    { name: 'Open failed', observation: {}, applies: false },
  ];
  const refusal = JSON.stringify({ reason: 'unavailable' });
  const callSteps = `    Given snapshot before attempt = {}
    When I call CacheFile.claim() as attempt
    Then attempt is CacheFile.Refused = ${refusal}`;
  const rows = cases.map(({ name, observation }) => `      | ${name} | ${JSON.stringify(observation)} |`);
  const parsed = parseFeature(`Feature: Conditional file write
  Scenario Outline: <case>
${callSteps}
    And snapshot after attempt = <observation>

    Examples:
      | case | observation |
${rows.join('\n')}
`);
  assert.deepEqual(parsed.diagnostics, []);
  assert.deepEqual(parsed.scenarios.map(({ name }) => name), cases.map(({ name }) => name));
  for (const [index, { name, applies }] of cases.entries()) {
    const observations: Trace[] = [];
    const { diagnostics, scenario } = simulate(ir, parsed.scenarios[index], undefined, observations);
    assert.deepEqual(diagnostics, [], name);
    assert.equal(scenario.status, 'passed', name);
    assert.deepEqual(scenario.hits.branches, [`${writes.id} = ${applies}`], name);
    assert.deepEqual(observations.map(({ type, result }) => [type, JSON.stringify(result)]),
      [['CacheFile.Refused', refusal]], name);
  }

  const noAfter = parseFeature(`Feature: Conditional file write
  Scenario: Missing final snapshot
${callSteps}
`);
  assert.deepEqual(noAfter.diagnostics, []);
  const { diagnostics, scenario } = simulate(ir, noAfter.scenarios[0]);
  assert.deepEqual(diagnostics.map(({ code, rule }) => [code, rule]), [['CONDITION_UNKNOWN', snapshot.id]]);
  assert.equal(scenario.status, 'unknown');
  assert.deepEqual(scenario.hits.branches, []);
});
