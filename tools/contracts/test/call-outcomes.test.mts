import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { analyzeDataFlow, analyzeSpec, assessMutations, compileSpec, parseFeature, runValidation, simulate, type Spec } from '../src/index.mjs';
import { analyzeResources } from '../src/resources.mjs';

const header = 'import "@spec-validation/contracts"; using Spec; namespace App;\n';

async function fixture(t: TestContext, source: string) {
  const root = await mkdtemp(join(tmpdir(), 'spec-call-outcome-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.tsp'), header + source);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  return { root, ir };
}

function scenario(body: string) {
  return '  Scenario: Inspect\n' + body.trim().split('\n').map(line => '    ' + line.trim()).join('\n');
}

function run(ir: Spec, body: string, code?: string) {
  const parsed = parseFeature('Feature: Inspection\n' + scenario(body));
  assert.deepEqual(parsed.diagnostics, []);
  const result = simulate(ir, parsed.scenarios[0]);
  assert.deepEqual(result.diagnostics.map(d => d.code), code ? [code] : [], JSON.stringify(result.diagnostics));
  if (!code) assert.equal(result.scenario.status, 'passed');
  return result;
}

test('логический исход и дополнительное условие управляют вызовами и связями', async t => {
  const { root, ir } = await fixture(t, `
    enum S { inspect, erase, keep }
    op inspect(): boolean;
    op erase(checked: boolean): void;
    op keep(): void;
    @call(S.inspect, inspect, {when:{path:"arg.check"}})
    @call(S.erase, erase, {after:S.inspect, on:false, when:{not:{path:"arg.retained"}}})
    @call(S.keep, keep, {after:S.inspect, on:true})
    @flow(S.inspect, boolean, S.erase, erase::parameters.checked)
    op clean(check:boolean, retained:boolean): void;`);
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);
  const eraseRule = ir.rules.find(r => r.kind === 'call' && r.args[0] === 'App.S.erase')!;
  assert.equal(eraseRule.args[2].on, false);

  const start = 'When I call App.clean(check=true,retained=false) as p';
  const inspect = 'When I call App.inspect() as i at p.App.S.inspect';
  const erase = 'When I call App.erase(checked=$i) as e at p.App.S.erase';
  const keep = 'When I call App.keep() as k at p.App.S.keep';
  const end = 'Then p is void';
  const body = (...lines: string[]) => [...lines, end].join('\n');
  const denied = body(start, inspect, 'Then i is boolean = true', keep);
  const allowed = body(start, inspect, 'Then i is boolean = false', erase);
  run(ir, allowed);
  run(ir, denied);
  run(ir, body(start, inspect, 'Then i is boolean'), 'CONDITION_UNKNOWN');
  run(ir, body(start.replace('check=true', 'check=false')));
  run(ir, body(start.replace('retained=false', 'retained=true'), inspect, 'Then i is boolean = false'));
  for (const text of [denied.replace(keep, keep + '\n' + erase),
    allowed.replace('retained=false', 'retained=true'),
    body(start.replace('check=true', 'check=false'), erase.replace('$i', 'false'))]) {
    const { diagnostics } = run(ir, text, 'CALL_FORBIDDEN');
    assert.equal(diagnostics[0].rule, eraseRule.id);
  }
  run(ir, allowed.replace(' = false', ''), 'CONDITION_UNKNOWN');
  run(ir, body(start, inspect, 'Then i is boolean = false'), 'CALL_COUNT');
  run(ir, body(start, inspect, 'Then i is boolean = true'), 'CALL_COUNT');

  await writeFile(join(root, 'main.feature'), 'Feature: Inspection\n' + scenario(allowed) + '\n');
  const prepared = join(root, 'model.cache');
  assert.equal((await runValidation({ root, prepare: prepared })).cache?.status, 'created');
  const options = { root, stage: 'all', graphs: true, targets: ['boolean', 'App.inspect'] } as const;
  const report = await runValidation(options);
  const { cache, ...cached } = await runValidation({ ...options, prepared });
  assert.equal(cache?.status, 'reused');
  assert.deepEqual(cached, report);
  assert.deepEqual(report.diagnostics, []);
  assert.equal(report.graphs.behavior.edges.find(e => e.attributes.kind === 'precedes' && e.attributes.rule === eraseRule.id)?.attributes.on, false);
  assert.equal(report.graphs.scenarios.nodes.find(n => n.attributes.operation === 'App.inspect')?.attributes.outcomeValue, false);
  assert.equal(report.dataflow.transfers.linked, 1);
  assert.equal(report.impact.rules.find(r => r.id === eraseRule.id)?.on, false);
  assert.equal(report.impact.invocations['App.inspect'][0].outcomeValue, false);
  assert.ok(report.impact.results[0].paths.some(p => p.steps.some(s => s.kind === 'on' && s.rule === eraseRule.id)) ||
    report.impact.results[0].rules.includes(eraseRule.id));
});

test('при повторе совпадают значения и позиции, включая результат по ссылке', async t => {
  const { ir } = await fixture(t, `
    enum S { value, inspect, erase }
    op value():boolean;
    @call(S.value, value)
    @returnFlow(S.value, boolean, boolean)
    op inspect(id:string): boolean;
    op erase(id:string, checked:boolean): void;
    @call(S.inspect, inspect, {forEach:"arg.ids", parameter:inspect::parameters.id})
    @call(S.erase, erase, {forEach:"arg.ids", parameter:erase::parameters.id, after:S.inspect, on:false})
    @flow(S.inspect, boolean, S.erase, erase::parameters.checked)
    op clean(ids:string[]):void;`);
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);
  const empty = 'When I call App.clean(ids=[]) as p\nThen p is void';
  const body = `When I call App.clean(ids=["a","b"]) as p
    When I call App.inspect(id="a") as a at p.App.S.inspect
    When I call App.value() as va at a.App.S.value
    Then va is boolean = true
    And a is boolean = $va
    When I call App.inspect(id="b") as b at p.App.S.inspect
    When I call App.value() as vb at b.App.S.value
    Then vb is boolean = false
    And b is boolean = $vb
    When I call App.erase(id="b",checked=$b) as e at p.App.S.erase
    Then p is void`;
  run(ir, empty);
  run(ir, body);
  run(ir, body.replace('id="b",checked=$b', 'id="a",checked=$b'), 'CALL_ELEMENT');
  run(ir, body.replace('checked=$b', 'checked=$a'), 'FLOW_ORIGIN');
  run(ir, body.replace('And b is boolean = $vb\n    When I call App.erase(id="b",checked=$b) as e at p.App.S.erase',
    'When I call App.erase(id="b",checked=false) as e at p.App.S.erase\n    Then b is boolean = $vb'), 'CALL_ORDER');
  run(ir, body.replace('Then vb is boolean = false', 'Then vb is boolean'), 'CONDITION_UNKNOWN');
  run(ir, body.replace('Then va is boolean = true', 'Then va is boolean'), 'CONDITION_UNKNOWN');
});

test('неизвестный результат не мешает уже подтверждённому одиночному вызову и ложному when', async t => {
  const { ir } = await fixture(t, `
    enum S { inspect, erase }
    op inspect():boolean;
    op erase():void;
    @call(S.inspect, inspect, {count:2})
    @call(S.erase, erase, {after:S.inspect, on:false, when:{path:"arg.allow"}})
    op clean(allow:boolean):void;`);
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);
  const body = `When I call App.clean(allow=true) as p
    When I call App.inspect() as a at p.App.S.inspect
    Then a is boolean = false
    When I call App.inspect() as b at p.App.S.inspect
    Then b is boolean
    When I call App.erase() as e at p.App.S.erase
    Then p is void`;
  run(ir, body);
  run(ir, body.replace('a is boolean = false', 'a is boolean = true'), 'CONDITION_UNKNOWN');
  run(ir, body.replace('a is boolean = false', 'a is boolean').replace('allow=true', 'allow=false')
    .replace('When I call App.erase() as e at p.App.S.erase', ''));
});

test('выключенный логический предшественник оставляет условие зависимого вызова неактивным', async t => {
  const { ir } = await fixture(t, `
    enum S { inspect, erase }
    op inspect():boolean;
    op erase():void;
    @call(S.inspect, inspect, {when:{path:"arg.check"}})
    @call(S.erase, erase, {after:S.inspect, on:false, when:{not:{path:"steps.App.S.inspect.result"}}})
    op clean(check:boolean):void;`);
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);
  const skipped = 'When I call App.clean(check=false) as p\nThen p is void';
  run(ir, skipped);
  run(ir, skipped.replace('Then p', 'When I call App.erase() as e at p.App.S.erase\nThen p'), 'CALL_FORBIDDEN');
  run(ir, `When I call App.clean(check=true) as p
    When I call App.inspect() as i at p.App.S.inspect
    Then i is boolean = false
    When I call App.erase() as e at p.App.S.erase
    Then p is void`);
});

test('замена источника для @derive учитывает значение и доступность до преобразования', async t => {
  const { ir } = await fixture(t, `
    enum S { get, probe, map, save }
    op get():boolean;
    op probe():boolean;
    op map(checked:boolean):string;
    op save(text:string):void;
    @call(S.get, get)
    @call(S.probe, probe, {count:2})
    @call(S.map, map)
    @call(S.save, save, {after:S.probe, on:false})
    @derive(S.get, boolean, S.save, save::parameters.text, map)
    op run():void;`);
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);
  const start = `When I call App.run() as p
    When I call App.get() as g at p.App.S.get
    Then g is boolean = false`;
  const early = `When I call App.probe() as a at p.App.S.probe
    Then a is boolean = true`;
  const late = `When I call App.probe() as b at p.App.S.probe
    Then b is boolean = false`;
  const map = `When I call App.map(checked=$g) as m at p.App.S.map
    Then m is string = "ok"`;
  const end = `When I call App.save(text=$m) as s at p.App.S.save
    Then p is void`;
  function mutation(order: string[]) {
    const { scenario } = run(ir, order.join('\n'));
    return assessMutations(ir, [scenario], { kinds:['replaceSource'] }).results[0];
  }
  const absent = mutation([start, early, map, late, end]);
  assert.deepEqual([absent.after, absent.status, absent.reason], ['App.S.probe', 'untested', 'alternative-unobserved']);
  const observed = mutation([start, early, late, map, end]);
  assert.deepEqual([observed.status, observed.scenarios[0].code], ['detected', 'FLOW_ORIGIN']);
});

test('аудит @derive проверяет условие получателя по исходному ребру', async t => {
  const { ir } = await fixture(t, `
    enum S { inspect, map, save }
    op inspect():boolean;
    op map(checked:boolean):string;
    op save(text:string):void;
    @call(S.inspect, inspect)
    @call(S.map, map)
    @call(S.save, save, {after:S.inspect, on:false})
    @derive(S.inspect, boolean, S.save, save::parameters.text, map)
    op run():void;`);
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);
  const { graph, scenario } = run(ir, `When I call App.run() as p
    When I call App.inspect() as i at p.App.S.inspect
    Then i is boolean = false
    When I call App.map(checked=$i) as m at p.App.S.map
    Then m is string = "ok"
    When I call App.save(text=$m) as s at p.App.S.save
    Then p is void`);
  assert.equal(analyzeDataFlow(ir, { graph, scenarios:[scenario] }).transfers.linked, 2);
  graph.setNodeAttribute(scenario.id + '/i', 'outcomeValue', true);
  const report = analyzeDataFlow(ir, { graph, scenarios:[scenario] });
  assert.equal(report.transfers.linked, 1);
  const gaps = report.findings.filter(f => f.code === 'DATAFLOW_UNDECLARED');
  assert.deepEqual(gaps.map(f => [f.from, f.to]), [[scenario.id + '/i', scenario.id + '/m']]);
});

test('тип результата и значение различаются при статическом анализе ресурсов', async t => {
  const { ir } = await fixture(t, `
    enum S { inspect, open, close }
    scalar Ticket;
    op inspect(): boolean;
    @acquires(Ticket) op open(): Ticket;
    @releases(Ticket) op close(ticket:Ticket): void;
    @call(S.inspect, inspect)
    @call(S.open, open, {after:S.inspect, on:false})
    @call(S.close, close, {after:S.inspect, on:false})
    @flow(S.open, Ticket, S.close, close::parameters.ticket)
    op run(): void;`);
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);
  const report = analyzeResources(ir);
  assert.deepEqual(report.diagnostics, []);
  assert.equal(report.contracts.paths, 2);
  assert.equal(report.contracts.acquired, 1);
  assert.equal(report.contracts.released, 1);
  const rule = ir.rules.find(r => r.kind === 'call' && r.args[0] === 'App.S.close')!;
  rule.args[2].on = true;
  const failed = analyzeResources(ir);
  assert.deepEqual(failed.findings.map(f => [f.code, f.steps?.[0]]), [
    ['resource.leak', { site:'App.S.inspect', outcome:'boolean', outcomeValue:false }],
    ['resource.unknown', { site:'App.S.inspect', outcome:'boolean', outcomeValue:true }],
  ]);
});

test('литеральный исход остаётся допустимым, логическое значение отвергается у других типов', async t => {
  const { ir } = await fixture(t, `
    enum S { inspect, erase }
    model Ready {}
    op literal(): false | Ready;
    op named(): Ready;
    op erase(): void;
    @call(S.inspect, literal)
    @call(S.erase, erase, {after:S.inspect, on:false})
    op good():void;
    @call(S.inspect, named)
    @call(S.erase, erase, {after:S.inspect, on:false})
    op bad():void;`);
  const { diagnostics } = analyzeSpec(ir);
  assert.deepEqual(diagnostics.map(d => [d.owner, d.code]), [['App.bad', 'call.on']]);
  run(ir, `When I call App.good() as p
    When I call App.literal() as i at p.App.S.inspect
    Then i is false
    When I call App.erase() as e at p.App.S.erase
    Then p is void`);
});

test('булев литерал в результате по ссылке сохраняет отбор, поток и подмену без фикстуры', async t => {
  const { ir } = await fixture(t, `
    enum S { get, inspect, other, erase }
    model Flag { flag:false; }
    op get():Flag;
    @call(S.get, get)
    @returnFlow(S.get, Flag, false, {field:"flag"})
    op inspect():false;
    op erase(checked:boolean):void;
    @call(S.inspect, inspect)
    @call(S.other, inspect)
    @call(S.erase, erase, {after:S.inspect, on:false})
    @flow(S.inspect, false, S.erase, erase::parameters.checked)
    op clean():void;`);
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);
  const body = `When I call App.clean() as p
    When I call App.inspect() as i at p.App.S.inspect
    When I call App.get() as x at i.App.S.get
    Then x is App.Flag
    And i is false = $x.flag
    When I call App.inspect() as j at p.App.S.other
    When I call App.get() as y at j.App.S.get
    Then y is App.Flag
    And j is false = $y.flag
    When I call App.erase(checked=$i) as e at p.App.S.erase
    Then p is void`;
  const { graph, scenario } = run(ir, body);
  assert.equal(analyzeDataFlow(ir, { graph, scenarios:[scenario] }).transfers.linked, 3);
  run(ir, body.replace('checked=$i', 'checked=$j'), 'FLOW_ORIGIN');
  const mutation = assessMutations(ir, [scenario], { kinds:['replaceSource'] }).results.find(r => r.owner === 'App.clean')!;
  assert.deepEqual([mutation.after, mutation.status, mutation.scenarios[0].code], ['App.S.other', 'detected', 'FLOW_ORIGIN']);
});
