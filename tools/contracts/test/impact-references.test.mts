import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { analyzeImpact, analyzeSpec, compileSpec, expandImpact, runScenarios } from '../src/index.mjs';

async function project(t: TestContext, model: string, feature: string) {
  const root = await mkdtemp(join(tmpdir(), 'impact-refs-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.tsp'), 'import "@spec-validation/contracts"; using Spec; namespace T;\n' + model);
  await writeFile(join(root, 'check.feature'), 'Feature: Проверка\n' + feature);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  const analysis = analyzeSpec(ir);
  assert.deepEqual(analysis.diagnostics, []);
  const { scenarios, diagnostics, graph } = await runScenarios(ir, { root, features: ['check.feature'] });
  assert.deepEqual(diagnostics, []);
  const graphs = { ...analysis, structural: ir.structural, scenarios: graph };
  return { ir, graphs, scenarios };
}

function compareReports({ ir, graphs, scenarios }: Awaited<ReturnType<typeof project>>, targets: string[]) {
  const detail = analyzeImpact(ir, { graphs, scenarios, targets });
  assert.equal(detail.mode, 'detailed');
  // Длинные пути переводят отчёт в compact до подсчёта проверяемых целей.
  const prefix = Array.from({ length: 850 }, (_, i) => 'T.Base' + i);
  for (const [i, id] of prefix.entries()) {
    ir.structural.addNode(id, { kind: 'Model' });
    ir.structural.addDirectedEdge(prefix[i - 1] ?? targets[0], id, { kind: 'extends' });
  }
  const report = analyzeImpact(ir, { graphs, scenarios, targets: [...prefix, ...targets] });
  assert.equal(report.mode, 'compact');
  const saved = JSON.parse(JSON.stringify(report));
  assert.deepEqual(saved.scenarios, detail.scenarios);
  for (const row of detail.results) {
    assert.deepEqual(expandImpact(saved, row.target), row);
    const { counts } = report.results.find(item => item.target === row.target)!;
    for (const [key, count] of Object.entries(counts)) assert.equal(row[key].length, count, key);
  }
  return detail;
}

test('состояние затрагивает свои предикаты и чтения протокола, но не предикаты соседей', async t => {
  const input = await project(t, `@protocol(P.Idle, int32, {terminal:[P.Ready]}) enum P {Idle, Ready}
@transition(P.Idle,P.Ready,void) op start():void;
@requires(#{inState:"T.P.Ready"}) op checked():void;
@requires(#{eq:#[#{path:"state.T.P"},"Ready"]}) op checkedPath():void;
@ensures(#{entered:"T.P.Ready"}) op entry():void;
@ensures(#{exited:"T.P.Idle"}) op exit():void;
@requires(#{eq:#[#{old:"T.P"},"Ready"]}) op prior():void;
@ensures(#{eq:#[#{path:"new.T.P"},"Ready"]}) op after():void;
@requires(#{eq:#[#{path:"arg.name"},"T.P.Ready"]}) op text(name:string):void;`,
  `Scenario: Недоступно в начальном состоянии
  When I call T.checked() as c
  Then violation PRECONDITION_FAILED
Scenario: Проверка пути
  When I call T.checkedPath() as c
  Then violation PRECONDITION_FAILED`);
  const [whole, ready, idle] = compareReports(input, ['T.P', 'T.P.Ready', 'T.P.Idle']).results;
  const shared = ['T.start', 'T.checkedPath', 'T.prior', 'T.after'];
  assert.deepEqual(new Set(ready.operations), new Set([...shared, 'T.checked', 'T.entry']));
  assert.deepEqual(new Set(idle.operations), new Set([...shared, 'T.exit']));
  assert.deepEqual(new Set(whole.operations), new Set([...ready.operations, ...idle.operations]));
  assert.deepEqual(new Set(ready.scenarios), new Set(['check.feature:2', 'check.feature:5']));
  assert.deepEqual(idle.scenarios, ['check.feature:5']);
  assert.ok(ready.paths.find(p => p.operation === 'T.checked')?.steps.some(step => step.kind === 'operand'));
});

test('ссылки на тип эффекта и свидетельства Given сохраняются после пакетного подсчёта и JSON', async t => {
  const input = await project(t, `model Notice { tag: string; }
@emits(Notice) op publish():void;
@handles(Notice) op listen():void;
@delivers(Notice, 1) op send():void;
@writes(Notice) op save():void;
@reads(Notice) op load():void;
@writes("T.Notice") op unrelated():void;
@invariant(#{gt:#[#{path:"self.code"},0]})
model Token {code:int32;}
op tick(): void;`,
  `Scenario: Публикация
  When I call T.publish() as c
  Then c is void
  When I call T.send() as s
  Then s is void
Scenario: Значение без передачи в вызов
  Given a T.Token {"code":1} as t
  When I call T.tick() as b
  Then b is void`);
  const invariant = input.ir.rules.find(rule => rule.kind === 'invariant')!.id;
  const detail = compareReports(input, ['T.Notice', 'T.Token', invariant, 'T.publish', 'T.listen']);
  const [notice, token, check, publish, listen] = detail.results;
  assert.deepEqual(new Set(notice.operations), new Set(['T.publish', 'T.send', 'T.listen', 'T.save', 'T.load']));
  assert.deepEqual(notice.scenarios, ['check.feature:2']);
  assert.ok(!publish.operations.includes('T.save'));
  assert.deepEqual(listen.operations, ['T.listen']);
  assert.deepEqual(detail.rules.find(rule => rule.id === invariant)?.evidence, ['check.feature:7']);
  for (const row of [token, check]) {
    assert.deepEqual(row.operations, []);
    assert.deepEqual(row.conditions, [invariant]);
    assert.deepEqual(row.scenarios, ['check.feature:7']);
    assert.deepEqual(row.directScenarios, []);
  }
});
