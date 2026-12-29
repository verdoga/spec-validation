import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { compileSpec, runScenarios, simulate, type Rule, type Scenario, type Spec, type Step } from '../src/index.mjs';
import { analyzeResources } from '../src/resources.mjs';
import { analyzeSystem, systemStateAt } from '../src/system-state.mjs';

function rule(owner: string, kind: string, ...args: unknown[]): Rule {
  return { id: [owner, kind, args[0]].join('/'), owner, kind, args,
    source: { file: 'main.tsp', line: 1, column: 1 } };
}

function spec(): Spec {
  return {
    operations: ['start', 'open', 'close', 'stop'].map(id => ({ id, returns: ['void'],
      parameters: id === 'open' || id === 'close' ? [{ name: 'id', type: 'string', optional: false }] : [] })),
    types: [], diagnostics: [], operationAliases: { finish: 'stop' }, formalizationExceptions: [],
    rules: [
      rule('Global', 'protocol', 'Global.Off', 'string'),
      rule('File', 'protocol', 'File.None', 'string', { instances: true }),
      rule('start', 'transition', 'Global.Off', 'Global.Running', 'void'),
      rule('stop', 'transition', 'Global.Running', 'Global.Stopped', 'void'),
      rule('open', 'transition', 'File.None', 'File.Active', 'void'),
      rule('close', 'transition', 'File.Active', 'File.Closed', 'void'),
      rule('start', 'acquires', '"string"'), rule('stop', 'releases', '"string"'),
      rule('open', 'acquires', 'string'), rule('close', 'releases', 'string'),
    ],
  };
}

function call(op: string, alias: string, value?: string): Step {
  return { action: 'call', alias, op, expected: { type: 'void' },
    parameters: value === undefined ? [] : [{ name: 'id', value }] };
}
const before = [call('start', 'start'), call('open', 'a', 'A'), call('open', 'b', 'B'), call('close', 'x', 'A')];
const leak: Scenario = { id: 'suite/leak', steps: [...before, call('finish', 'end')] };
const ok: Scenario = { id: 'suite/ok', steps: [...before, call('close', 'y', 'B'), call('finish', 'end')] };

test('журнал разделяет общий протокол, экземпляры и системные ресурсы в каждой трассе', () => {
  const ir = spec(), initial = analyzeSystem(ir);
  assert.equal(initial.reason, 'no-scenarios');
  assert.deepEqual(initial.initial, [
    { protocol: 'Global', scope: 'shared', state: 'Global.Off' },
    { protocol: 'File', scope: 'instance', state: 'File.None' },
  ]);
  assert.deepEqual(initial.scenarios, []);
  const { graph, scenario } = simulate(ir, leak);
  const scenarios = [scenario, simulate(ir, ok, graph).scenario];
  const resources = analyzeResources(ir, { scenarios, graph });
  assert.deepEqual(resources.findings.map(f => [f.code, f.scenario, f.alias]), [['resource.leak', leak.id, 'b']]);
  const saved = structuredClone({ scenarios, events: resources.events });
  const report = analyzeSystem(ir, { scenarios, graph, events: resources.events });
  assert.deepEqual({ scenarios, events: resources.events }, saved);
  assert.deepEqual(analyzeSystem(ir, { scenarios }), report);
  assert.equal(report.status, 'evaluated');
  assert.equal(report.changes, 22);
  const json = JSON.parse(JSON.stringify(report));
  assert.deepEqual(json, report);
  const step = json.scenarios[0].steps[3];
  assert.deepEqual([step.position, step.operation, step.alias], [4, 'close', 'x']);
  assert.deepEqual(step.transitions, [{ scope: 'instance', instance: 0, protocol: 'File',
    rule: 'close/transition/File.Active', from: 'File.Active', to: 'File.Closed' }]);
  const state = systemStateAt(json, leak.id, 4)!;
  assert.deepEqual(state.protocols, [
    { protocol: 'Global', scope: 'shared', state: 'Global.Running' },
    { protocol: 'File', scope: 'instance', instance: 0, state: 'File.Closed' },
    { protocol: 'File', scope: 'instance', instance: 1, state: 'File.Active' },
  ]);
  assert.deepEqual(state.resources.map(r => [r.scope, r.alias]), [['system', 'start'], ['instance', 'b']]);
  assert.deepEqual(systemStateAt(json, leak.id, 5)!.resources.map(r => r.alias), ['b']);
  assert.deepEqual(systemStateAt(json, ok.id, 0)!.protocols, initial.initial.slice(0, 1));
  assert.deepEqual(systemStateAt(json, ok.id, 0)!.resources, []);
  assert.deepEqual(systemStateAt(json, ok.id, 6)!.resources, []);
  for (const n of [-1, 1.5, 6]) assert.equal(systemStateAt(json, leak.id, n), undefined);
  assert.equal(systemStateAt(json, 'other', 0), undefined);
  assert.deepEqual(json, report);
});

test('переходы разных протоколов одного вызова с номером 0 остаются независимыми', () => {
  const ir = spec();
  ir.rules.push(rule('Mail.Box', 'protocol', 'Mail.Box.Empty', 'string', { instances: true }),
    rule('open', 'transition', 'Mail.Box.Empty', 'Mail.Box.Full', 'void'));
  const { graph, scenario } = simulate(ir, leak);
  const options = { graph, scenarios: [scenario], events: undefined };
  const report = analyzeSystem(ir, options);
  assert.equal(report.status, 'evaluated');
  assert.equal(report.resourceEvents, 'skipped');
  assert.equal(report.changes, 7);
  const state = systemStateAt(report, leak.id, 4)!;
  assert.deepEqual(state.resources, []);
  assert.deepEqual(state.protocols.filter(p => p.scope === 'instance' && p.instance === 0)
    .map(p => p.state).sort(), ['File.Closed', 'Mail.Box.Full']);
  const edge = graph.findEdge((_, e) => e.kind === 'beforeState' && e.instance === 0)!;
  graph.setEdgeAttribute(edge, 'instance', 1);
  const broken = analyzeSystem(ir, options);
  assert.equal(broken.status, 'partial');
  assert.equal(broken.reason, 'incomplete-trace');
  assert.deepEqual(broken.diagnostics.map(d => [d.code, d.scenario]), [['system.trace', leak.id]]);
  assert.equal(broken.changes, 0);
  assert.equal(systemStateAt(broken, leak.id, 4), undefined);
});

test('согласованная пара рёбер с чужим экземпляром не продолжает историю', () => {
  const ir = spec();
  const { graph, scenario } = simulate(ir, leak);
  graph.forEachEdge((id, edge, from, to) => {
    if ((from === leak.id + '/x' || to === leak.id + '/x') && edge.instance === 0) {
      graph.setEdgeAttribute(id, 'instance', 2);
    }
  });
  const report = analyzeSystem(ir, { graph, scenarios: [scenario] });
  assert.equal(report.status, 'partial');
  assert.equal(report.diagnostics[0].code, 'system.trace');
  assert.deepEqual(report.scenarios, []);
  const repeated = analyzeSystem(ir, { scenarios: [ok, ok] });
  assert.equal(repeated.status, 'partial');
  assert.deepEqual(repeated.scenarios, []);
});

test('при отсутствии протоколов неприменённое освобождение не меняет активные ресурсы', () => {
  const ir = spec();
  ir.rules = ir.rules.filter(r => r.kind === 'acquires' || r.kind === 'releases');
  const item = { id: 'case', steps: [...before, call('close', 'again', 'A'), call('close', 'other', 'C')] };
  const scenarios = [item], { events, findings } = analyzeResources(ir, { scenarios });
  assert.deepEqual(findings.slice(0, 2).map(f => f.code), ['resource.double-release', 'resource.unmatched-release']);
  const report = analyzeSystem(ir, { scenarios, events });
  assert.deepEqual(report.initial, []);
  assert.equal(report.changes, 4);
  assert.deepEqual(report.scenarios[0].steps.slice(4).map(s => s.resources[0].applied), [false, false]);
  const active = systemStateAt(report, item.id, 6)!.resources;
  assert.deepEqual(active.map(r => [r.scope, r.alias]), [['system', 'start'], ['instance', 'b']]);
  const skipped = analyzeSystem(ir, { scenarios, events: undefined });
  assert.equal(skipped.changes, 0);
  assert.equal(systemStateAt(skipped, item.id, 6)!.resourceEvents, 'skipped');
  const partial = analyzeSystem(ir, { scenarios, events, eventsPartial: true });
  assert.equal(partial.status, 'partial');
  assert.equal(partial.reason, 'incomplete-resources');
  assert.equal(systemStateAt(partial, item.id, 6)!.resourceEvents, 'partial');
});

test('после отказа в постусловии подтверждён только префикс, неверная трасса исключается', () => {
  const ir = spec();
  ir.rules.push(rule('stop', 'ensures', false));
  const { scenario, graph, diagnostics } = simulate(ir, { ...leak,
    steps: [...leak.steps, { action: 'violation', code: 'POSTCONDITION_FAILED' }] });
  assert.deepEqual(diagnostics, []);
  assert.equal(scenario.status, 'negative');
  assert.ok(graph.someEdge((_, edge, source) => source.endsWith('/end') && edge.kind === 'afterState' && !edge.rule));
  const report = analyzeSystem(ir, { scenarios: [scenario], graph });
  assert.equal(report.status, 'evaluated');
  assert.equal(report.scenarios[0].status, 'negative');
  assert.equal(report.scenarios[0].rejected, 'end');
  assert.equal(report.scenarios[0].steps.length, 4);
  assert.equal(report.changes, 8);
  const state = systemStateAt(report, scenario.id, 4)!;
  assert.equal(state.protocols[0].state, 'Global.Running');
  assert.deepEqual(state.resources.map(r => r.alias), ['start', 'b']);
  assert.equal(systemStateAt(report, scenario.id, 5), undefined);
  const invalid = analyzeSystem(ir, { scenarios: [ok] });
  assert.equal(invalid.status, 'partial');
  assert.deepEqual(invalid.diagnostics.map(d => [d.code, d.scenario, d.rule]),
    [['POSTCONDITION_FAILED', ok.id, 'stop/ensures/false']]);
  assert.deepEqual(invalid.scenarios, []);
});

test('пример counters сохраняет петлю, последний отказ не создаёт экземпляр', async () => {
  const root = fileURLToPath(new URL('../examples/counters/', import.meta.url));
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  const suite = await runScenarios(ir, { root, features: ['meters.feature'] });
  assert.deepEqual(suite.diagnostics, []);
  const report = analyzeSystem(ir, suite);
  assert.equal(report.status, 'evaluated');
  const [first, second] = report.scenarios;
  assert.equal(report.changes, 5);
  assert.deepEqual(first.steps.flatMap(s => s.transitions.map(t => t.instance)), [0, 1, 0, 0, 1]);
  assert.deepEqual(systemStateAt(report, first.id, 4)!.protocols.map(p => p.state), ['Meter.Phase.Done', 'Meter.Phase.Active']);
  assert.equal(second.rejected, 'bad');
  assert.deepEqual(second.steps, []);
  assert.deepEqual(systemStateAt(report, second.id, 0)!.protocols, []);
});

test('журнал длинной трассы хранит изменения без копирования всех экземпляров на каждом шаге', () => {
  const count = 1024;
  const steps = Array.from({ length: count }, (_, i) => call('open', 'file' + i, 'key' + i));
  const report = analyzeSystem(spec(), { scenarios: [{ id: 'many', steps }] });
  assert.equal(report.changes, 2 * count);
  assert.ok(JSON.stringify(report).length < 500 * count);
  const state = systemStateAt(report, 'many', count)!;
  assert.equal(state.protocols.length, count + 1);
  assert.equal(state.resources.length, count);
});
