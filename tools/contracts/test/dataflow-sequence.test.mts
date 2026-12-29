import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { analyzeDataFlow, analyzeSpec, compileSpec, parseFeature, simulate } from '../src/index.mjs';

const plan = JSON.stringify({ actions: ['set', 'tag', 'set'].map(key => ({ key, args: { id: 1, title: 'same' } })) });

for (const prepared of [false, true]) test('передачи sequence из ' + (prepared ? 'результата' : 'аргумента'), async t => {
  const root = await mkdtemp(join(tmpdir(), 'dataflow-sequence-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const options = prepared
    ? 'sequence:"steps.App.S.prep.result.actions", after:S.prep, on:Batch'
    : 'sequence:"arg.batch.actions"';
  await writeFile(join(root, 'main.tsp'), `
    import "@spec-validation/contracts"; using Spec; namespace App;
    enum S { prep, set, tag }
    model Args { id:int32; title?:string; }
    model Action { key:string; args:Args; }
    model Batch { actions:Action[]; }
    op prep():Batch | false;
    op set(...Args):void;
    op tag(...Args):void;
    ${prepared ? '@call(S.prep,prep)' : ''}
    @call(S.set,set,{${options}, key:"set"})
    @call(S.tag,tag,{${options}, key:"tag"})
    op run(${prepared ? '' : 'batch:Batch'}):void;`);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);
  const calls = ['Feature: Input', 'Scenario: Sequence'];
  if (prepared) calls.push('When I call App.run() as p', 'And I call App.prep() as prep at p.App.S.prep',
    'Then prep is App.Batch = ' + plan);
  else calls.push('When I call App.run(batch=' + plan + ') as p');
  for (const [i, key] of ['set', 'tag', 'set'].entries()) {
    const ref = (prepared ? '$prep' : '$p::arg.batch') + '.actions.' + i + '.args.';
    calls.push('When I call App.' + key + '(id=' + ref + 'id,title=' + ref + 'title) as c' + i + ' at p.App.S.' + key);
  }
  calls.push('Then p is void');
  const parsed = parseFeature(calls.join('\n'));
  assert.deepEqual(parsed.diagnostics, []);
  const { graph, scenario, diagnostics } = simulate(ir, parsed.scenarios[0]);
  assert.deepEqual(diagnostics, []);
  assert.equal(scenario.status, 'passed');
  const suite = { graph, scenarios: [scenario] };
  const report = analyzeDataFlow(ir, suite);
  assert.deepEqual(report.diagnostics, []);
  assert.deepEqual([report.inputs.total, report.inputs.linked, report.inputs.valueOnly], [2, 2, 0]);
  assert.deepEqual([report.transfers.total, report.transfers.linked], [6, 6]);
  assert.equal(report.results.linked, Number(prepared));
  assert.deepEqual(report.findings.map(f => f.outcome), prepared ? ['false'] : []);
  assert.deepEqual(analyzeDataFlow(ir, { scenarios: [scenario] }), report);

  // Итерация второго вызова set равна 1, а его позиция в общем плане — 2.
  const id = graph.findEdge((_, edge) => edge.kind === 'dataFlow' && edge.planIndex === 2 && edge.parameter === 'id')!;
  const edge = graph.getEdgeAttributes(id), original = { ...edge };
  const wrong = ir.rules.find(rule => rule.args[0] === 'App.S.tag')!.id;
  for (const change of [{ planIndex: 1 }, { field: 'actions.1.args.id' }, { field: 'actions.2.args.title' },
    { argument: 'other' }, { rule: wrong, rules: [wrong] }]) {
    graph.replaceEdgeAttributes(id, { ...original, ...change });
    const broken = analyzeDataFlow(ir, suite);
    assert.equal(broken.transfers.missing, 1);
    assert.deepEqual(broken.diagnostics.map(d => d.code), ['DATAFLOW_UNDECLARED']);
  }
  graph.replaceEdgeAttributes(id, original);
  if (prepared) {
    graph.mergeNodeAttributes(graph.source(id), { outcome: 'false' });
    assert.equal(analyzeDataFlow(ir, suite).transfers.linked, 0);
  }
});
