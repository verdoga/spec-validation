import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyzeDataFlow, analyzeSpec, compileSpec, parseFeature, runScenarios, simulate, type Spec } from '../src/index.mjs';

const root = fileURLToPath(new URL('../examples/tickets/', import.meta.url));
const entries = ['main.tsp'], features = ['reservations.feature'];
const source = () => readFile(join(root, entries[0]), 'utf8');
const feature = () => readFile(join(root, features[0]), 'utf8');
const ticket = '{"number":"7"}', pending = '{"pending":' + ticket + '}';
const reserve = `Given snapshot before first = {}
When I call TicketDesk.reserve(opening="A", request="one") as first
Then first is TicketDesk.Issued = {"ticket":${ticket}}
And snapshot after first = ${pending}`;
const confirm = (ref = '$first.ticket', request = 'one', before = pending) => `Given snapshot before confirmed = ${before}
When I call TicketDesk.confirm(opening="A", request="${request}", ticket=${ref}) as confirmed
Then confirmed is void
And snapshot after confirmed = {}`;

function replay(ir: Spec, body: string, codes: string[] = [], status = codes.length ? 'invalid' : 'passed') {
  const parsed = parseFeature('Feature: Ticket\nScenario: Test\n' + body);
  assert.deepEqual(parsed.diagnostics, []);
  const result = simulate(ir, parsed.scenarios[0]);
  assert.deepEqual(result.diagnostics.map(d => d.code), codes, JSON.stringify(result.diagnostics));
  assert.equal(result.scenario.status, status);
  return result;
}

async function compile(t: TestContext, text: string) {
  const root = await mkdtemp(join(tmpdir(), 'spec-state-flow-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, entries[0]), text);
  const ir = await compileSpec({ root, entries });
  assert.deepEqual(ir.diagnostics, []);
  return ir;
}

test('сохранение и закрытие с дочерними шагами видны в графах и покрытии', async () => {
  const ir = await compileSpec({ root, entries });
  assert.deepEqual(ir.diagnostics, []);
  const analysis = analyzeSpec(ir);
  assert.deepEqual(analysis.diagnostics, []);
  for (const graph of [analysis.data, analysis.behavior]) {
    assert.equal(graph.filterEdges((_, { kind }) => kind === 'stateFlowStore').length, 2);
    assert.equal(graph.filterEdges((_, { kind }) => kind === 'stateFlowClose').length, 2);
  }
  const result = await runScenarios(ir, { root, features });
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result.scenarios.map(s => s.status), ['passed', 'passed']);
  assert.equal(result.coverage.status, 'evaluated');
  assert.equal(result.coverage.flows.covered, 4);
  assert.equal(result.coverage.branches.covered, 2);
  const edges = result.graph.export().edges;
  assert.ok(edges.some(e => e.attributes.kind === 'stateFlowStore' && e.source.endsWith('/issued') &&
    e.target.endsWith('/second:new') && e.attributes.field === 'ticket'));
  assert.ok(edges.some(e => e.attributes.kind === 'stateFlowCarry' && e.source.endsWith('/second:new') &&
    e.target.endsWith('/cancelled:old')));
  assert.ok(edges.some(e => e.attributes.kind === 'stateFlowClose' && e.source.endsWith('/cancelled:old') &&
    e.target.endsWith('/released')));
  const audit = analyzeDataFlow(ir, result);
  assert.deepEqual(audit.diagnostics, []);
  assert.equal(audit.inputs.linked, 1);
  assert.equal(audit.results.linked, 1);
  assert.equal(audit.transfers.total, 2);
  assert.equal(audit.transfers.linked, 2);
});

const receiverFlow = `import "@spec-validation/contracts";
using Spec;
namespace Box;
scalar Id extends string;
model Item { value:int32; }
model Contents { pending?:Item; }

@receiver(Id) @snapshot(Contents, Id)
@stateFlow(#{ mode:"store", state:"new.data.pending", value:"result", key:#["receiver"] })
op save():Item;

@receiver(Id) @snapshot(Contents, Id)
@stateFlow(#{ mode:"close", state:"old.data.pending", value:"arg.item", key:#["receiver"] })
op finish(item:Item):void;
`;

const saveOn = (alias: string, key: string) => `Given snapshot before ${alias} = {}
When I call Box.save() on "${key}" as ${alias}
Then ${alias} is Box.Item = {"value":3}
And snapshot after ${alias} = {"pending":{"value":3}}`;
const finishOn = (alias: string, key: string, from: string, argument = '') =>
  `Given snapshot before ${alias} = {"pending":{"value":3}}
When I call Box.finish(${argument}item=$${from}) on "${key}" as ${alias}
Then ${alias} is void
And snapshot after ${alias} = {}`;

test('передача через снимок связывает одинаковые данные по ключу получателя и происхождению', async t => {
  const ir = await compile(t, receiverFlow);
  const analysis = analyzeSpec(ir);
  assert.deepEqual(analysis.diagnostics, []);
  const keys = analysis.data.filterEdges((_, attr) => attr.kind === 'stateFlowKey');
  assert.deepEqual(keys.map(edge => analysis.data.source(edge)).sort(), ['Box.finish::receiver', 'Box.save::receiver']);
  assert.equal(analysis.data.getNodeAttribute('Box.finish::receiver', 'type'), 'Box.Id');

  const saves = saveOn('first', 'A') + '\n' + saveOn('second', 'B') + '\n';
  const closeB = finishOn('closeB', 'B', 'second');
  const scenario = saves + finishOn('closeA', 'A', 'first') + '\n' + closeB;
  const { graph, scenario: confirmed } = replay(ir, scenario);
  const carry = graph.export().edges.filter(edge => edge.attributes.kind === 'stateFlowCarry');
  assert.deepEqual(carry.map(edge => [edge.source.split('/').at(-1), edge.target.split('/').at(-1)]),
    [['first:new', 'closeA:old'], ['second:new', 'closeB:old']]);
  assert.equal(analyzeDataFlow(ir, { graph, scenarios: [confirmed] }).transfers.linked, 2);
  const changed = graph.copy();
  changed.setNodeAttribute(confirmed.id + '/closeA', 'receiver', 'B');
  assert.equal(analyzeDataFlow(ir, { graph: changed, scenarios: [confirmed] }).transfers.linked, 1);
  replay(ir, saves + finishOn('closeA', 'A', 'second'), ['STATE_FLOW_ORIGIN']);
  replay(ir, saves + finishOn('closeA', 'B', 'first'), ['STATE_FLOW_ORIGIN']);
});

test('однотипный аргумент не подменяет объявленного получателя снимка', async t => {
  const source = receiverFlow.replace('value:"arg.item", key:#["receiver"]', 'value:"arg.item", key:#["arg.id"]')
    .replace('finish(item:Item)', 'finish(id:Id, item:Item)');
  const ir = await compile(t, source);
  const diagnostic = analyzeSpec(ir).diagnostics.find(d => d.code === 'stateFlow.key');
  assert.equal(diagnostic?.owner, 'Box.finish');
  assert.match(diagnostic.message, /receiver/);
  replay(ir, saveOn('first', 'A') + '\n' + finishOn('close', 'B', 'first', 'id="A", '), ['CONDITION_UNKNOWN'], 'unknown');
});

test('перестановка однотипных компонентов не закрывает передачу на другом экземпляре', async t => {
  const source = receiverFlow.replace('value:"result", key:#["receiver"]', 'value:"result", key:#["receiver", "arg.other"]')
    .replace('value:"arg.item", key:#["receiver"]', 'value:"arg.item", key:#["arg.other", "receiver"]')
    .replace('save()', 'save(other:Id)').replace('finish(item:', 'finish(other:Id, item:');
  const ir = await compile(t, source);
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);
  const save = (alias: string, key: string, other: string) =>
    saveOn(alias, key).replace('save()', 'save(other="' + other + '")');

  replay(ir, save('first', 'A', 'A') + '\n' + finishOn('close', 'A', 'first', 'other="A", '));
  const saves = save('first', 'A', 'B') + '\n' + save('second', 'B', 'A') + '\n';
  const wrong = replay(ir, saves + finishOn('close', 'B', 'first', 'other="A", '), ['STATE_FLOW_ORIGIN']);
  assert.equal(wrong.diagnostics[0].rule, ir.rules.find(r => r.owner === 'Box.finish' && r.kind === 'stateFlow').id);
});

test('аудит сверяет сохранение, единственное закрытие и все ссылки с повтором сценария', async () => {
  const ir = await compileSpec({ root, entries });
  const scenarios = await runScenarios(ir, { root, features });
  const original = scenarios.graph.export();
  const node = (suffix: string) => original.nodes.find(n => n.key.endsWith('/' + suffix))!.key;
  const edge = (kind: string, suffix: string) => original.edges.find(e =>
    e.attributes.kind === kind && e.target === node(suffix))!;
  const confirmCarry = edge('stateFlowCarry', 'confirmed:old'), cancelCarry = edge('stateFlowCarry', 'cancelled:old');
  const firstStore = edge('stateFlowStore', 'first:new'), secondStore = edge('stateFlowStore', 'second:new');
  function audit(change: (graph: typeof scenarios.graph) => void, linked: number) {
    const graph = scenarios.graph.copy();
    change(graph);
    const result = analyzeDataFlow(ir, { scenarios: scenarios.scenarios, graph });
    assert.equal(result.transfers.total, 2);
    assert.equal(result.transfers.linked, linked);
    assert.deepEqual(result.diagnostics.map(d => d.code), Array(2 - linked).fill('DATAFLOW_UNDECLARED'));
  }
  audit(graph => graph.dropEdge(confirmCarry.key!), 1);
  audit(graph => graph.dropEdge(cancelCarry.key!), 1);
  audit(graph => graph.setEdgeAttribute(secondStore.key!, 'field', 'other'), 1);
  audit(graph => {
    graph.dropEdge(secondStore.key!);
    graph.addDirectedEdge(node('first'), secondStore.target, secondStore.attributes);
  }, 1);
  audit(graph => {
    graph.dropEdge(cancelCarry.key!);
    graph.addDirectedEdge(firstStore.target, cancelCarry.target,
      { ...cancelCarry.attributes, rules: [firstStore.attributes.rule!, cancelCarry.attributes.rule!] });
  }, 0);
  audit(graph => graph.addDirectedEdge(secondStore.source, secondStore.target, secondStore.attributes), 1);
  audit(graph => graph.setNodeAttribute(node('issued'), 'outcome', 'TicketDesk.Unavailable'), 1);
  audit(graph => graph.setEdgeAttribute(cancelCarry.key!, 'slot', 'другой ключ'), 1);
  const graphOnly = analyzeDataFlow(ir, { graph: scenarios.graph });
  assert.equal(graphOnly.transfers.status, 'partial');
  assert.equal(graphOnly.transfers.linked, 0);
});

test('аудит учитывает ссылку на объект при закрытии через поле аргумента', async t => {
  const changed = (await source()).replace('value: "arg.ticket"', 'value: "arg.packet.ticket"')
    .replace('steps.TicketDesk.Site.release.arg.ticket', 'steps.TicketDesk.Site.release.arg.packet.ticket')
    .replace('request: string, ticket: Ticket): void;', 'request: string, packet: Issued): void;')
    .replace('op release(ticket: Ticket)', 'op release(packet: Issued)');
  const ir = await compile(t, changed);
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);
  const body = (await feature()).split('Scenario: Без билета')[0].split('\n').slice(3).join('\n')
    .replace('ticket=$first.ticket', 'packet=$first').replace('ticket=$issued.ticket', 'packet=$issued');
  const { graph, scenario } = replay(ir, body);
  const linked = analyzeDataFlow(ir, { scenarios: [scenario], graph });
  assert.deepEqual(linked.diagnostics, []);
  assert.equal(linked.transfers.total, 2);
  assert.equal(linked.transfers.linked, 2);
  assert.equal(linked.inputs.linked, 0);
  for (const alias of ['confirmed:old', 'cancelled:old']) {
    const damaged = graph.copy();
    const carry = damaged.findEdge((_, { kind }, __, target) => kind === 'stateFlowCarry' && target.endsWith('/' + alias));
    assert.ok(carry);
    damaged.dropEdge(carry);
    const audit = analyzeDataFlow(ir, { scenarios: [scenario], graph: damaged });
    assert.equal(audit.transfers.total, 2);
    assert.equal(audit.transfers.linked, 1);
    assert.deepEqual(audit.diagnostics.map(d => [d.code, d.path]), [['DATAFLOW_UNDECLARED', 'packet']]);
  }
  const altered = graph.copy();
  const close = altered.findEdge((_, { kind }, __, target) => kind === 'stateFlowClose' && target.endsWith('/confirmed'));
  assert.ok(close);
  assert.equal(altered.getEdgeAttribute(close, 'reference'), 'first');
  altered.setEdgeAttribute(close, 'reference', 'first.ticket');
  const audit = analyzeDataFlow(ir, { scenarios: [scenario], graph: altered });
  assert.equal(audit.transfers.total, 2);
  assert.equal(audit.transfers.linked, 1);
});

test('сохранение через поле результата использует источник вложенного возврата', async t => {
  const ir = await compile(t, (await source()) + `
    model Packet { token: Ticket; }
    model Envelope { info: Issued; }
    enum Transfer { pack, take }
    op pack(): Packet;
    @snapshot(Reservations, OpeningId)
    @call(Transfer.pack, pack)
    @returnFlow(Transfer.pack, Packet, Envelope, { field: "token", targetField: "info.ticket" })
    @stateFlow(#{
      mode: "store", state: "new.data.pending", value: "result.info.ticket", key: #["arg.opening", "arg.request"],
    })
    op reserveNested(opening: OpeningId, request: string): Envelope;
    @snapshot(Reservations, OpeningId)
    @call(Transfer.take, release)
    @stateFlow(#{
      mode: "close", state: "old.data.pending", value: "steps.TicketDesk.Transfer.take.arg.ticket",
      key: #["arg.opening", "arg.request"],
    })
    op confirmNested(opening: OpeningId, request: string, envelope: Envelope): void;
  `);
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);
  const initial = `Given snapshot before first = {}
When I call TicketDesk.reserveNested(opening="A", request="one") as first
And I call TicketDesk.pack() as packet at first.TicketDesk.Transfer.pack
Then packet is TicketDesk.Packet = {"token":${ticket}}
And first is TicketDesk.Envelope = {"info":{"ticket":$packet.token}}
And snapshot after first = ${pending}`;
  const direct = replay(ir, initial + '\n' + confirm('$first.info.ticket'));
  const store = direct.graph.findEdge((_, { kind }) => kind === 'stateFlowStore');
  assert.ok(store);
  assert.ok(direct.graph.source(store).endsWith('/packet'));
  assert.equal(direct.graph.getEdgeAttribute(store, 'field'), 'token');
  assert.equal(analyzeDataFlow(ir, { graph: direct.graph, scenarios: [direct.scenario] }).transfers.linked, 2);
  const nested = `${initial}
Given snapshot before confirmed = ${pending}
When I call TicketDesk.confirmNested(opening="A", request="one", envelope=$first) as confirmed
And I call TicketDesk.release(ticket=$confirmed::arg.envelope.info.ticket) as released at confirmed.TicketDesk.Transfer.take
Then released is void
And confirmed is void
And snapshot after confirmed = {}`;
  replay(ir, nested);
  replay(ir, nested.replace('$confirmed::arg.envelope.info.ticket', ticket), ['STATE_FLOW_ORIGIN']);
});

test('одна ссылка на объект подтверждает несколько закрытий при наличии всех рёбер', async t => {
  const changed = (await source()).replace('model Issued { ticket: Ticket; }', 'model Issued { ticket: Ticket; spare: Ticket; }')
    .replace('pending?: Ticket;', 'pending?: Ticket; spare?: Ticket;')
    .replace('value: "arg.ticket"', 'value: "arg.packet.ticket"')
    .replace('request: string, ticket: Ticket): void;', 'request: string, packet: Issued): void;')
    .replace('op reserve(', `@stateFlow(#{
      mode: "store", state: "new.data.spare", value: "result.spare", key: #["arg.opening", "arg.request"],
      when: #{\`is\`: #[#{path: "result"}, "TicketDesk.Issued"]},
    })\nop reserve(`)
    .replace('op confirm(', `@stateFlow(#{
      mode: "close", state: "old.data.spare", value: "arg.packet.spare", key: #["arg.opening", "arg.request"],
    })\nop confirm(`);
  const ir = await compile(t, changed);
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);
  const state = '{"pending":' + ticket + ',"spare":' + ticket + '}';
  const body = reserve.replace('{"ticket":' + ticket + '}', '{"ticket":' + ticket + ',"spare":' + ticket + '}')
    .replace(pending, state) + '\n' + confirm('$first', 'one', state).replace('ticket=', 'packet=');
  const { graph, scenario } = replay(ir, body);
  const complete = analyzeDataFlow(ir, { scenarios: [scenario], graph });
  assert.deepEqual(complete.diagnostics, []);
  assert.equal(complete.transfers.total, 1);
  assert.equal(complete.transfers.linked, 1);
  const carry = graph.findEdge((_, { kind, field }) => kind === 'stateFlowCarry' && field === 'spare');
  assert.ok(carry);
  graph.dropEdge(carry);
  const damaged = analyzeDataFlow(ir, { scenarios: [scenario], graph });
  assert.equal(damaged.transfers.total, 1);
  assert.equal(damaged.transfers.linked, 0);
  assert.deepEqual(damaged.diagnostics.map(d => d.code), ['DATAFLOW_UNDECLARED']);
});

test('чужой результат, повторное закрытие и открытый запрос дают разные ошибки', async () => {
  const ir = await compileSpec({ root, entries });
  const trial = (await feature()).split('Scenario: Без билета')[0].split('\n').slice(3).join('\n');
  replay(ir, trial.replace('ticket=$first.ticket', 'ticket=$issued.ticket'), ['STATE_FLOW_ORIGIN']);
  replay(ir, trial.replace('ticket=$issued.ticket', 'ticket=$first.ticket'), ['STATE_FLOW_ORIGIN']);
  replay(ir, reserve + '\n' + confirm(ticket), ['STATE_FLOW_ORIGIN']);
  replay(ir, reserve + '\n' + confirm('$first.ticket', 'two'), ['STATE_FLOW_ORIGIN']);
  replay(ir, reserve, ['STATE_FLOW_UNCLOSED']);
  replay(ir, reserve.replace('after first = ' + pending, 'after first = {}'), ['STATE_FLOW_SNAPSHOT']);
  const second = confirm('$first.ticket', 'one', '{}').replaceAll('confirmed', 'repeat');
  replay(ir, [reserve, confirm(), second].join('\n'), ['STATE_FLOW_CLOSED']);
  replay(ir, [reserve, confirm(), reserve.replaceAll('first', 'second')].join('\n'), ['STATE_FLOW_REOPENED']);
  const negative = (first: string, last: string, code: string) =>
    replay(ir, first + '\n' + last.replace(/^Then .* is void\nAnd /m, 'Then ') +
      '\nAnd violation ' + code, [], 'negative');
  negative(reserve + '\n' + confirm(), second, 'STATE_FLOW_CLOSED');
  negative(reserve, confirm(ticket), 'STATE_FLOW_ORIGIN');
  // Новая симуляция того же IR не наследует запись от предыдущей.
  replay(ir, `Given a TicketDesk.Ticket ${ticket} as first\n` + confirm('$first'), ['CONDITION_UNKNOWN'], 'unknown');
  replay(ir, reserve.replace(' = {"ticket":' + ticket + '}', ''), ['CONDITION_UNKNOWN'], 'unknown');
  replay(ir, reserve + '\n' + confirm());
});

test('ключ может проецировать поля снимка и запроса', async t => {
  const changed = (await source()).replace('pending?: Ticket;', 'pending?: Ticket; request?: string;')
    .replace('"arg.request"', '"new.data.request"').replace('"arg.request"', '"new.data.request"')
    .replaceAll('"arg.request"', '"old.data.request"');
  const ir = await compile(t, changed);
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);
  const state = '{"pending":' + ticket + ',"request":"one"}';
  replay(ir, reserve.replace(pending, state) + '\n' + confirm('$first.ticket', 'one', state));
  replay(ir, reserve, ['CONDITION_UNKNOWN'], 'unknown');
});

test('ключи разных типов с одинаковыми значениями относятся к разным передачам', async t => {
  const changed = (await source()).replace('scalar OpeningId extends string;',
    'scalar OpeningId extends string; scalar ExternalRequest extends string; scalar DeskRequest extends string;')
    .replace(/op (reserve|confirm)\(opening: OpeningId, request: string/g, 'op $1(opening: OpeningId, request: ExternalRequest')
    .replace(/op (reserveAtDesk|cancel)\(opening: OpeningId, request: string/g, 'op $1(opening: OpeningId, request: DeskRequest');
  const ir = await compile(t, changed);
  const analysis = analyzeSpec(ir);
  assert.deepEqual(analysis.diagnostics, []);
  assert.equal(analysis.data.filterNodes((_, { kind }) => kind === 'StateFlowSlot').length, 2);
  const close = `Given snapshot before cancelled = ${pending}
When I call TicketDesk.cancel(opening="A", request="one") as cancelled
And I call TicketDesk.release(ticket=$first.ticket) as released at cancelled.TicketDesk.Site.release
Then released is void
And cancelled is void
And snapshot after cancelled = {}`;
  replay(ir, reserve + '\n' + close, ['STATE_FLOW_ORIGIN']);
  replay(ir, reserve + '\n' + confirm());
  const body = (await feature()).split('Scenario: Без билета')[0].split('\n').slice(3).join('\n');
  replay(ir, body);
});

test('охрана передачи проверяется один раз после перехода состояния', async t => {
  const changed = (await source()).replace('enum Site',
    '@protocol(Phase.Ready, OpeningId, {terminal: [Phase.Reserved]})\nenum Phase { Ready, Reserved }\n\nenum Site')
    .replace('@snapshot(Reservations, OpeningId)\n@stateFlow',
      '@snapshot(Reservations, OpeningId)\n@transition(Phase.Ready, Phase.Reserved, Issued)\n@stateFlow')
    .replace('when: #{`is`: #[#{path: "result"}, "TicketDesk.Issued"]}',
      'when: #{and: #[#{`is`: #[#{path: "result"}, "TicketDesk.Issued"]}, #{inState: "TicketDesk.Phase.Reserved"}]}');
  const ir = await compile(t, changed);
  const rule = ir.rules.find(rule => rule.owner === 'TicketDesk.reserve' && rule.kind === 'stateFlow')!;
  const { scenario } = replay(ir, reserve + '\n' + confirm());
  assert.deepEqual(scenario.hits.conditions, [rule.id]);
  assert.deepEqual(scenario.hits.branches, [rule.id + ' = true']);
});

test('статическая проверка путей, согласованности типов и пары правил', async t => {
  const text = await source();
  const cases = [
    ['stateFlow.path', text.replace('steps.TicketDesk.Site.issue.result.ticket', 'steps.TicketDesk.Site.issue.result.missing')],
    ['stateFlow.type', text.replace('pending?: Ticket', 'pending?: int32')],
    ['stateFlow.key', text.replace('op confirm(opening: OpeningId, request: string', 'op confirm(opening: OpeningId, request: uint32')],
    ['stateFlow.unpaired', text.replaceAll('mode: "close", state: "old.data.pending"', 'mode: "close", state: "old.data.other"')
      .replace('pending?: Ticket;', 'pending?: Ticket; other?: Ticket;')],
    ['stateFlow.path', text.replace(',\n  when: #{`is`: #[#{path: "result"}, "TicketDesk.Issued"]}', '')],
    ['stateFlow.path', text.replace('@call(Site.release, release)', '@call(Site.release, release, {count: 2})')],
  ];
  for (const [code, invalid] of cases) {
    const ir = await compile(t, invalid);
    const { diagnostics } = analyzeSpec(ir);
    assert.ok(diagnostics.some(d => d.code === code && d.source?.line && d.rule), JSON.stringify(diagnostics));
  }
});
