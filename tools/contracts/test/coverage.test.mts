import type { Spec, ValidationThresholds } from '../src/index.mjs';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, cp, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runScenarios } from '../src/gherkin.mjs';
import { compileSpec } from '../src/compiler.mjs';
import { runValidation } from '../src/index.mjs';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'spec-cover-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  await writeFile(join(root,'main.tsp'), `
    import "@spec-validation/contracts";
    using Spec;
    namespace Printer;
    @protocol(P.Idle) enum P {Idle,Printing}
    @requires(#{gt: #[#{path:"arg.size"},0]})
    @transition(P.Idle, P.Printing, true)
    @transition(P.Idle, P.Idle, false)
    @writes("log", #{gt: #[#{path:"arg.size"},1]})
    op print(size: int32): true | false;
    op cancel(): void;
  `);
  const ir = await compileSpec({root, entries:['main.tsp']});
  assert.deepEqual(ir.diagnostics, []);
  await writeFile(join(root,'ok.feature'), `# language: ru
Функция: Печать
  Сценарий: Готов
    Дано состояние Printer.P.Idle
    Когда вызываю Printer.print(size=1) как f
    Тогда f имеет тип true
    И состояние Printer.P.Printing

  Сценарий: Отказ
    Когда вызываю Printer.print(size=0) как p
    Тогда нарушение PRECONDITION_FAILED

  Сценарий: Повтор
    Когда вызываю Printer.print(size=5) как g
    Тогда g имеет тип true`);
  await writeFile(join(root,'bad.feature'), `Feature: Errors
 Scenario: Missing check
   When I call Printer.cancel() as a
 Scenario: Wrong assertion
   When I call Printer.print(size=2) as p
   Then p is false
   Then state Printer.P.Printing`);
  return (features: string[], thresholds?: ValidationThresholds, schema: Spec | null = ir) => runScenarios(schema, {root, features, thresholds});
}

test('повтор, пропуск, неточное ожидание и намеренный отказ не завышают покрытие', async t => {
  const run = await fixture(t);
  const {coverage, scenarios, diagnostics} = await run(['ok.feature','bad.feature','ok.feature']);
  assert.deepEqual(scenarios.map(s => s.status), ['passed', 'negative', 'passed', 'invalid', 'invalid']);
  assert.deepEqual(diagnostics.map(d => d.code), ['NO_ASSERTION','STATE_MISMATCH']);
  assert.equal(coverage.status,'evaluated');
  assert.equal(coverage.operations.percent,50);
  assert.deepEqual(coverage.operations.missing, ['Printer.cancel']);
  assert.deepEqual(coverage.operations.evidence['Printer.print'], ['ok.feature:3','ok.feature:13']);
  assert.equal(coverage.outcomes.covered,1);
  assert.equal(coverage.transitions.percent,50);
  assert.equal(coverage.states.percent,100);
  assert.equal(coverage.conditions.percent,100);
  assert.equal(coverage.branches.percent,100);
  assert.equal(coverage.flows.percent,null);
});

test('порог сравнивается до округления, нет фиктивных 100% и файлов вне корня', async t => {
  const run = await fixture(t);
  assert.equal((await run([])).coverage.status,'not-evaluated');
  assert.equal((await run(['ok.feature'],{},null)).coverage.status,'not-evaluated');
  assert.deepEqual((await run(['ok.feature'],{operations:50, outcomes:33})).diagnostics,[]);
  for (const [features, thresholds, code] of [
    [[], {operations:10}, 'COVERAGE_MISSING'],
    [['ok.feature'], {outcomes:33.334}, 'COVERAGE_LOW'],
    [['ok.feature'], {bad:0}, 'THRESHOLD_INVALID'],
    [['ok.feature'], {flows:10}, 'COVERAGE_EMPTY'],
    [['../other.feature'], {}, 'FEATURE_FILE'],
  ]) assert.equal((await run(features,thresholds)).diagnostics[0].code,code);
});
test('Parcel связывает графы по координатам правил, подмена расходится с обычным покрытием', async t => {
  const root = await mkdtemp(join(tmpdir(), 'spec-dispatch-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  await cp(new URL('../examples/dispatch/', import.meta.url), root, {recursive: true});
  const report = await runValidation({root, stage:'coverage', graphs: true});
  assert.equal(report.ok, true, JSON.stringify(report.diagnostics));
  const links = report.graphs.scenarios.edges.filter(e => e.attributes.rule);
  for (const [kind, name, projection, theory] of [
    ['step', 'calls', 'behavior', 'call'],
    ['beforeState', 'transitions', 'behavior', 'transition'],
    ['afterState', 'transitions', 'behavior', 'transition'],
    ['dataFlow', 'flows', 'data', 'flow'],
  ]) {
    const ids = links.filter(e => e.attributes.kind === kind).map(e => e.attributes.rule);
    assert.deepEqual(new Set(ids), new Set(Object.keys(report.coverage[name].evidence)));
    for (const id of ids) {
      assert.ok(report.graphs[projection].edges.some(e => e.attributes.rule === id && e.attributes.kind === theory));
    }
  }
  assert.equal(report.sensitivity.detected,3);
  const en = join(root, 'rejection.feature'), ru = join(root, 'dispatch.feature');
  const source = await readFile(en, 'utf8');
  await writeFile(en, source.replace('    And state Parcel.Phase.Rejected',''));
  const blind = await runValidation({root, stage:'coverage'});
  assert.equal(blind.ok,true);
  assert.deepEqual(blind.coverage, report.coverage);
  assert.equal(blind.sensitivity.survived,1);
  assert.equal(blind.sensitivity.detected,2);
  await writeFile(ru,(await readFile(ru,'utf8')).replace('label=$ticket','label={"id":"p"}'));
  const broken = await runValidation({root, stage:'coverage', graphs:true});
  assert.equal(broken.diagnostics[0].code,'FLOW_ORIGIN');
  assert.deepEqual(broken.diagnostics[0].source,{file:'dispatch.feature',line:12,column:5});
  assert.ok(!broken.graphs.scenarios.edges.some(e => e.source.startsWith('dispatch.feature:') && e.attributes.rule));
});
