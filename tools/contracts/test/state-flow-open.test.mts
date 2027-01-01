import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyzeDataFlow, analyzeSpec, compileSpec, parseFeature, simulate, type Scenario, type Spec } from '../src/index.mjs';

const root = fileURLToPath(new URL('../examples/tickets/', import.meta.url));
const filed = 'open.feature';
const entry = '{"number":"7"}';
const pending = '{"pending":' + entry + '}';
const reserve = (alias = 'issued', scope = 'A') => `Given snapshot before ${alias} = {}
When I call TicketDesk.reserve(opening="${scope}", request="one") as ${alias}
Then ${alias} is TicketDesk.Issued = {"ticket":${entry}}
And snapshot after ${alias} = ${pending}`;
const open = 'Then state flow issued.pending remains open';
const close = `Given snapshot before done = ${pending}
When I call TicketDesk.confirm(opening="A", request="one", ticket=$issued.ticket) as done
Then done is void
And snapshot after done = {}`;

function parse(body: string) {
  return parseFeature('Feature: Queue\nScenario: Boundary\n' + body, filed);
}

function run(ir: Spec, body: string, code?: string, line?: number) {
  const parsed = parse(body);
  assert.deepEqual(parsed.diagnostics, []);
  const result = simulate(ir, parsed.scenarios[0]);
  assert.deepEqual(result.diagnostics.map(d => d.code), code ? [code] : [], JSON.stringify(result.diagnostics));
  assert.equal(result.scenario.status, !code ? 'passed' : code === 'CONDITION_UNKNOWN' ? 'unknown' : 'invalid');
  if (line) assert.deepEqual(result.diagnostics[0].source, { file: filed, line, column: 1 });
  return result;
}

test('явная граница подтверждает конкретные открытые записи только после всех наблюдений', async () => {
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  const leak = run(ir, reserve(), 'STATE_FLOW_UNCLOSED', 4).diagnostics[0];
  assert.match(leak.message, /Тогда передача issued\.pending остаётся открытой/);
  assert.match(leak.message, /Then state flow issued\.pending remains open/);
  const { graph, scenario } = run(ir, [reserve(), open].join('\n'));
  const stored = ir.rules.find(rule => rule.owner === 'TicketDesk.reserve' && rule.kind === 'stateFlow')!;
  assert.deepEqual(scenario.hits.flows, [stored.id]);
  assert.equal(graph.filterEdges((_, { kind }) => kind === 'stateFlowClose' || kind === 'stateFlowCarry').length, 0);
  const observed = graph.findEdge((_, { kind }) => kind === 'stateFlowOpen')!;
  assert.deepEqual(graph.extremities(observed), [scenario.id + '/issued:new', scenario.id + '/issued']);
  assert.deepEqual(graph.getEdgeAttribute(observed, 'source'), { file: filed, line: 7, column: 1 });
  assert.equal(graph.getEdgeAttribute(observed, 'rule'), stored.id);

  const other = [reserve(), reserve('backlog', 'B'), open].join('\n');
  const unclosed = run(ir, other, 'STATE_FLOW_UNCLOSED', 8).diagnostics[0];
  assert.match(unclosed.message, /backlog\.pending/);
  const both = run(ir, other + '\nAnd state flow backlog.pending remains open');
  assert.equal(both.graph.filterEdges((_, { kind }) => kind === 'stateFlowOpen').length, 2);
  const ru = parseFeature(`# language: ru
Функция: Резерв
Сценарий: Резерв действует
Дано снимок до выдан = {}
Когда вызываю TicketDesk.reserve(opening="A", request="one") как выдан
Тогда выдан имеет тип TicketDesk.Issued = {"ticket":${entry}}
И снимок после выдан = ${pending}
Тогда передача выдан.pending остаётся открытой`, filed);
  assert.deepEqual(ru.diagnostics, []);
  assert.equal(simulate(ir, ru.scenarios[0]).scenario.status, 'passed');
});

test('закрытая, отсутствующая или переоткрытая передача не проходит явную проверку', async () => {
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  run(ir, [reserve(), close].join('\n'));
  const closed = run(ir, [reserve(), close, open].join('\n'), 'STATE_FLOW_NOT_OPEN', 11);
  assert.match(closed.diagnostics[0].message, /уже закрыта/);
  const denied = reserve().replace('TicketDesk.Issued = {"ticket":' + entry + '}', 'TicketDesk.Unavailable = {"reason":"busy"}')
    .replace('after issued = ' + pending, 'after issued = {}');
  run(ir, denied);
  run(ir, [denied, open].join('\n'), 'STATE_FLOW_NOT_OPEN', 7);
  run(ir, [reserve(), open.replace('issued.pending', 'issued.extra')].join('\n'), 'STATE_FLOW_NOT_OPEN', 7);
  run(ir, [reserve(), close, reserve('again'), open].join('\n'), 'STATE_FLOW_REOPENED', 12);
  run(ir, [reserve(), close.replace('$issued.ticket', entry), open].join('\n'), 'STATE_FLOW_ORIGIN', 8);
  run(ir, [reserve().replace('\nAnd snapshot after issued = ' + pending, ''), open].join('\n'), 'CONDITION_UNKNOWN', 4);
  run(ir, [reserve().replace(' = {"ticket":' + entry + '}', ''), open].join('\n'), 'CONDITION_UNKNOWN', 4);
});

test('парсер и API проверяют положение, повторы и псевдоним вызова', async () => {
  for (const [body, code, line] of [
    [[reserve(), open, open].join('\n'), 'STATE_FLOW_OPEN_DUPLICATE', 8],
    [[reserve(), open, 'When I call TicketDesk.issue() as other', 'Then other is TicketDesk.Issued'].join('\n'),
      'STATE_FLOW_OPEN_POSITION', 7],
    [[reserve(), open, 'Then snapshot after issued = {}'].join('\n'), 'STATE_FLOW_OPEN_POSITION', 7],
    [[reserve(), open.replace('issued.pending', 'unknown.pending')].join('\n'), 'UNKNOWN_CALL', 7],
    [['Given a TicketDesk.Ticket ' + entry + ' as issued', reserve('other'), open].join('\n'), 'UNKNOWN_CALL', 8],
    [[reserve(), open.replace('issued.pending', 'issued.*')].join('\n'), 'GHERKIN_STEP', 7],
    [[reserve(), open.replace('Then ', 'Given ')].join('\n'), 'GHERKIN_STEP', 7],
  ] as const) {
    const parsed = parse(body);
    assert.equal(parsed.scenarios[0].status, 'invalid');
    assert.equal(parsed.diagnostics.find(d => d.code === code)?.source?.line, line, JSON.stringify(parsed.diagnostics));
  }
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  const scenario: Scenario = {
    id: 'api', steps: [
      { action: 'snapshot', alias: 'issued', initial: true, value: {} },
      { action: 'call', alias: 'issued', op: 'TicketDesk.reserve',
        parameters: [{ name: 'opening', value: 'A' }, { name: 'request', value: 'one' }],
        expected: { type: 'TicketDesk.Issued', value: { ticket: { number: '7' } } } },
      { action: 'snapshot', alias: 'issued', initial: false, value: { pending: { number: '7' } } },
    ],
  };
  const step = { action: 'stateFlowOpen', alias: 'issued', field: 'pending' } as const;
  const api = (...steps: Scenario['steps']) => simulate(ir, { ...scenario, steps: [...scenario.steps, ...steps] });
  assert.equal(api(step).scenario.status, 'passed');
  assert.equal(api(step, { action: 'time', time: 10 }).diagnostics[0].code, 'STATE_FLOW_OPEN_POSITION');
  assert.equal(api(step, step).diagnostics[0].code, 'STATE_FLOW_OPEN_DUPLICATE');
  assert.equal(api({ ...step, alias: 'other' }).diagnostics[0].code, 'UNKNOWN_CALL');
  assert.equal(api({ ...step, field: '*' }).diagnostics[0].code, 'STATE_FLOW_OPEN_TARGET');
  assert.equal(api({ ...step, field: 'extra' }).diagnostics[0].code, 'STATE_FLOW_NOT_OPEN');
});

test('граф и аудит проверяют сохранение и открытость без зачёта передачи получателю', async () => {
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  const nested = `Given snapshot before desk = {}
When I call TicketDesk.reserveAtDesk(opening="A", request="one") as desk
And I call TicketDesk.issue() as ticket at desk.TicketDesk.Site.issue
Then ticket is TicketDesk.Issued = {"ticket":${entry}}
And desk is void
And snapshot after desk = ${pending}`;
  run(ir, nested + '\nThen state flow ticket.pending remains open', 'STATE_FLOW_NOT_OPEN', 9);
  const { graph, scenario } = run(ir, nested + '\nThen state flow desk.pending remains open');
  const audit = (external = graph) => analyzeDataFlow(ir, { graph: external, scenarios: [scenario] });
  const original = audit();
  const observed = graph.findEdge((_, { kind }) => kind === 'stateFlowOpen')!;
  const stored = graph.findEdge((_, { kind }) => kind === 'stateFlowStore')!;
  assert.deepEqual(graph.extremities(stored), [scenario.id + '/ticket', scenario.id + '/desk:new']);
  assert.equal(original.transfers.total, 0);
  assert.equal(original.transfers.linked, 0);
  assert.equal(original.transfers.reason, 'no-observations');
  assert.deepEqual(original.diagnostics, []);
  for (const change of [
    (copy: typeof graph) => copy.dropEdge(observed),
    (copy: typeof graph) => copy.dropEdge(stored),
    (copy: typeof graph) => copy.setEdgeAttribute(observed, 'field', 'another'),
    (copy: typeof graph) => copy.addDirectedEdge(...copy.extremities(observed), copy.getEdgeAttributes(observed)),
  ]) {
    const copy = graph.copy();
    change(copy);
    const checked = audit(copy);
    assert.equal(checked.transfers.total, 0);
    assert.equal(checked.transfers.linked, 0);
    assert.equal(checked.transfers.status, 'partial');
    assert.ok(checked.diagnostics.some(d => d.code === 'DATAFLOW_GRAPH'));
  }
});

async function compile(t: TestContext, source: string) {
  const root = await mkdtemp(join(tmpdir(), 'spec-state-flow-open-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.tsp'), source);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);
  return ir;
}

const historySpec = `import "@spec-validation/contracts";
using Spec;
namespace Queue;
scalar Id extends string;
model Ticket { number: string; }
model Child extends Ticket {}
model Twin extends Ticket {}
model Contents { pending?: Ticket; channel?: string; }
enum Stage { add }

@receiver(Id) @snapshot(Contents, Id)
@stateFlow(#{ mode:"store", state:"new.data.pending", value:"result", key:#["receiver", "new.data.channel"] })
op add():Ticket;

@receiver(Id) @snapshot(Contents, Id)
@stateFlow(#{ mode:"close", state:"old.data.pending", value:"arg.ticket", key:#["receiver", "old.data.channel"] })
op finish(ticket:Ticket):void;

@receiver(Id) @snapshot(Contents, Id)
op inspect():void;

@receiver(Id) @snapshot(Contents, Id)
@call(Stage.add, add)
op process():void;
`;
const queued = '{"pending":' + entry + ',"channel":"primary"}';
const add = (site = '') => `Given snapshot before issued = {}
When I call Queue.add() on "A" as issued${site}
Then issued is Queue.Ticket = ${entry}
And snapshot after issued = ${queued}`;
const inspect = (alias: string, scope: string, before: string, after: string) => `Given snapshot before ${alias} = ${before}
When I call Queue.inspect() on "${scope}" as ${alias}
Then ${alias} is void
And snapshot after ${alias} = ${after}`;

test('итоговый снимок сверяется по тому же экземпляру, включая ключ из снимка', async t => {
  const ir = await compile(t, historySpec);
  const later = run(ir, [add(), inspect('checked', 'A', queued, queued), open].join('\n'));
  const evidence = later.graph.findEdge((_, { kind }) => kind === 'stateFlowOpen')!;
  assert.equal(later.graph.source(evidence), later.scenario.id + '/checked:new');
  const different = inspect('other', 'B', '{}', '{}');
  run(ir, [add(), different, open].join('\n'));
  run(ir, [add(), inspect('removed', 'A', queued, '{}'), open].join('\n'), 'STATE_FLOW_SNAPSHOT', 11);
  const changedKey = run(ir, [add(), inspect('changed', 'A', queued, queued.replace('primary', 'secondary')), open].join('\n'),
    'STATE_FLOW_SNAPSHOT', 11);
  assert.match(changedKey.diagnostics[0].message, /new\.data\.channel/);
  const sameValueOtherInstance = inspect('other', 'B', '{}', queued);
  run(ir, [add(), inspect('removed', 'A', queued, '{}'), sameValueOtherInstance, open].join('\n'), 'STATE_FLOW_SNAPSHOT', 15);
  run(ir, [add(), inspect('broken', 'A', '{}', queued), open].join('\n'), 'SNAPSHOT_MISMATCH', 7);
});

test('смена типа сохранённого значения в итоге обнаруживается при одинаковых полях моделей', async t => {
  const ir = await compile(t, historySpec);
  const child = '{"$type":"Queue.Child","number":"7"}';
  const typed = queued.replace(entry, child);
  const insert = add().replaceAll(entry, child);
  run(ir, [insert, inspect('checked', 'A', typed, typed), open].join('\n'));
  const changed = typed.replace('Queue.Child', 'Queue.Twin');
  run(ir, [insert, inspect('checked', 'A', typed, changed), open].join('\n'), 'STATE_FLOW_SNAPSHOT', 11);
});

test('аудит обнаруживает рёбра открытой и закрытой передачи у одной записи', async t => {
  const ir = await compile(t, historySpec);
  const opened = run(ir, [add(), inspect('checked', 'A', queued, queued), open].join('\n'));
  const openedReport = (graph = opened.graph) => analyzeDataFlow(ir, { graph, scenarios: [opened.scenario] });
  assert.deepEqual(openedReport().diagnostics, []);
  const openId = opened.graph.findEdge((_, { kind }) => kind === 'stateFlowOpen')!;
  const { rule: storeRule, slot, field } = opened.graph.getEdgeAttributes(openId);
  const closeRule = ir.rules.find(rule => rule.owner === 'Queue.finish' && rule.kind === 'stateFlow')!.id;
  const openGraph = opened.graph.copy();
  for (const _ of [1, 2]) {
    openGraph.addDirectedEdge(opened.scenario.id + '/issued:new', opened.scenario.id + '/checked:old',
      { kind: 'stateFlowCarry', rule: closeRule, rules: [storeRule!, closeRule], slot, field });
    const report = openedReport(openGraph);
    assert.equal(report.transfers.total, 0);
    assert.equal(report.transfers.linked, 0);
    assert.equal(report.transfers.status, 'partial');
    assert.ok(report.diagnostics.some(d => d.code === 'DATAFLOW_GRAPH'));
  }

  const finish = `Given snapshot before done = ${queued}
When I call Queue.finish(ticket=$issued) on "A" as done
Then done is void
And snapshot after done = {}`;
  const closed = run(ir, [add(), finish].join('\n'));
  const closedReport = (graph = closed.graph) => analyzeDataFlow(ir, { graph, scenarios: [closed.scenario] });
  assert.equal(closedReport().transfers.linked, 1);
  const closedGraph = closed.graph.copy();
  closedGraph.addDirectedEdge(closed.scenario.id + '/issued:new', closed.scenario.id + '/issued',
    { kind: 'stateFlowOpen', rule: storeRule, slot, field });
  const report = closedReport(closedGraph);
  assert.equal(report.transfers.total, 1);
  assert.equal(report.transfers.linked, 0);
  assert.equal(report.transfers.status, 'partial');
  assert.ok(report.diagnostics.some(d => d.code === 'DATAFLOW_GRAPH'));
});

test('для вложенного сохранения проверяется итог родителя в той же истории', async t => {
  const ir = await compile(t, historySpec);
  const nested = (final: string) => `Given snapshot before task = {}
When I call Queue.process() on "A" as task
${add(' at task.Queue.Stage.add')}
Then task is void
And snapshot after task = ${final}
${open}`;
  const result = run(ir, nested(queued));
  const evidence = result.graph.findEdge((_, { kind }) => kind === 'stateFlowOpen')!;
  assert.deepEqual(result.graph.extremities(evidence), [result.scenario.id + '/task:new', result.scenario.id + '/issued']);
  run(ir, nested('{}'), 'STATE_FLOW_SNAPSHOT', 11);
});

test('один псевдоним и поле не могут скрыть несколько записей с разными ключами', async t => {
  const ir = await compile(t, `import "@spec-validation/contracts";
using Spec;
namespace Queue;
scalar Topic extends string;
scalar Region extends string;
model Pair { first:string; second:string; }
model Contents { pending?:string; }
@snapshot(Contents)
@stateFlow(#{ mode:"store", state:"new.data.pending", value:"result.first", key:#["arg.topic"] })
@stateFlow(#{ mode:"store", state:"new.data.pending", value:"result.second", key:#["arg.region"] })
op add(topic:Topic, region:Region):Pair;

@snapshot(Contents)
@stateFlow(#{ mode:"close", state:"old.data.pending", value:"arg.value", key:#["arg.topic"] })
op finishTopic(topic:Topic, value:string):void;

@snapshot(Contents)
@stateFlow(#{ mode:"close", state:"old.data.pending", value:"arg.value", key:#["arg.region"] })
op finishRegion(region:Region, value:string):void;
`);
  run(ir, `Given snapshot before issued = {}
When I call Queue.add(topic="a", region="b") as issued
Then issued is Queue.Pair = {"first":"same","second":"same"}
And snapshot after issued = {"pending":"same"}
${open}`, 'STATE_FLOW_OPEN_AMBIGUOUS', 7);
});
