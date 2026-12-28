import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileSpec } from '../src/compiler.mjs';
import { analyzeSpec } from '../src/analysis.mjs';
import { parseFeature } from '../src/gherkin.mjs';
import { simulate } from '../src/trace.mjs';

for (const name of ['collections', 'data-graphs']) {
  test('TypeSpec и оба сценария из справки ' + name, async t => {
    const url = new URL('../../../docs/contracts/conditions/' + name + '.md', import.meta.url);
    const doc = await readFile(url, 'utf8');
    const source = doc.match(/```typespec\n([\s\S]*?)\n```/)[1];
    const feature = doc.match(/```gherkin\n([\s\S]*?)\n```/)[1];
    const root = await mkdtemp(join(tmpdir(), 'spec-collections-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await writeFile(join(root, 'main.tsp'), source);
    const ir = await compileSpec({ root, entries: ['main.tsp'] });
    assert.deepEqual(ir.diagnostics, []);
    assert.deepEqual(analyzeSpec(ir).diagnostics, []);
    const { diagnostics, scenarios } = parseFeature(feature);
    assert.deepEqual(diagnostics, []);
    const results = scenarios.map(scenario => simulate(ir, scenario));
    for (const result of results) assert.deepEqual(result.diagnostics, []);
    assert.deepEqual(results.map(r => r.scenario.status), ['passed', 'negative']);
    if (name === 'collections') {
      const wrong = parseFeature(feature.replace('= ["b"]', '= ["a"]'));
      assert.deepEqual(wrong.diagnostics, []);
      assert.deepEqual(simulate(ir, wrong.scenarios[0]).diagnostics.map(d => d.code), ['POSTCONDITION_FAILED']);
    }
  });
}
