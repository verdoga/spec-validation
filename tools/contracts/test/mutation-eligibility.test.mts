import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { analyzeSpec, assessMutations, assessSensitivity, compileSpec, runScenarios, runValidation } from '../src/index.mjs';

async function project(t: TestContext, source: string, steps: string) {
  const root = await mkdtemp(join(tmpdir(), 'mutation-eligibility-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.tsp'), 'import "@spec-validation/contracts"; using Spec; namespace T;\n' + source);
  await writeFile(join(root, 'check.feature'), 'Feature: Проверка\nScenario: Вызов\n' + steps);
  return root;
}

test('строгая оценка исключает непокрытую петлю без альтернативного состояния', async t => {
  const root = await project(t, `@protocol(P.One) enum P {One}
@transition(P.One,P.One,void) op loop():void;
@formalizationException("Внешний вызов") op ping():void;`,
  'When I call T.ping() as a\nThen a is void');
  const report = await runValidation({ root, skip: ['coverage'] });
  assert.equal(report.strong, true);
  assert.deepEqual(report.diagnostics, []);
  assert.equal(report.ok, true);
  assert.equal(report.sensitivity.total, 1);
  assert.equal(report.sensitivity.replays, 0);
  assert.equal(report.sensitivity.results[0].reason, 'no-alternative');
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  ir.types.find(type => type.id === 'T.P')!.members!.push('T.P.Two');
  assert.equal(assessSensitivity(ir, report.scenarios).results[0].reason, 'uncovered');
});

test('обращение after допускается, пока между концами @derive остаётся место для преобразования', async t => {
  const root = await project(t, `enum S {src, b, first, second, dst}
op load():string;
op start():void;
op map(s:string):int32;
op save(n:int32):void;
@call(S.src,load)
@call(S.b,start)
@call(S.first,map,{after:S.b})
@call(S.second,map,{after:S.b})
@call(S.dst,save,{after:S.b})
@derive(S.src,string,S.dst,save::parameters.n,map)
op run():void;`, `When I call T.run() as p
And I call T.load() as src at p.T.S.src
And I call T.start() as b at p.T.S.b
And I call T.map(s=$src) as m1 at p.T.S.first
And I call T.map(s=$src) as m2 at p.T.S.second
And I call T.save(n=$m1) as d at p.T.S.dst
Then p is void`);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  const call = (site: string) => ir.rules.find(rule => rule.kind === 'call' && rule.args[0] === 'T.S.' + site)!;
  for (const free of [false, true]) {
    if (free) call('second').args[2] = {};
    assert.deepEqual(analyzeSpec(ir).diagnostics, []);
    const { scenarios, diagnostics } = await runScenarios(ir, { root, features: ['check.feature'] });
    assert.deepEqual(diagnostics, []);
    const report = assessMutations(ir, scenarios, { kinds: ['reverseOrder'] });
    const item = report.results.find(row => row.rule === call('dst').id)!;
    assert.equal(item.source.line, 11);
    assert.equal(item.status, free ? 'detected' : 'skipped');
    if (free) assert.equal(item.scenarios[0].code, 'CALL_ORDER');
    else {
      assert.equal(item.reason, 'order-conflict');
      assert.deepEqual(item.scenarios, []);
    }
    assert.equal(report.skipped, free ? 0 : 1);
    const reversed = ir.rules.map(rule => rule === call('b') || rule === call('dst')
      ? { ...rule, args: [...rule.args.slice(0, 2), rule === call('b') ? { after: 'T.S.dst' } : {}] } : rule);
    assert.deepEqual(analyzeSpec({ ...ir, rules: reversed }).diagnostics.map(d => [d.code, d.source?.line]),
      free ? [] : [['flow.order', 12]]);
  }
});
