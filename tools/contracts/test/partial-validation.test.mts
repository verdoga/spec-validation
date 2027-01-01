import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeSpec } from '../src/analysis.mjs';
import { analyzeComplexity } from '../src/complexity.mjs';
import { contractGraph } from '../src/contract-graph.mjs';
import { analyzeDataFlow } from '../src/dataflow.mjs';
import { analyzeFeasibility } from '../src/feasibility.mjs';
import { blockedPathEdgeLimit } from '../src/partial-paths.mjs';
import { planPartialValidation } from '../src/partial-validation.mjs';
import { simulate } from '../src/trace.mjs';
import type { Diagnostic, Rule, Spec, SpecType } from '../src/model.mjs';

const warning: Diagnostic = { severity: 'warning', code: 'test.warning', message: 'Предупреждение' };
const argument = (type: string) => ({ name: 'value', type, optional: false });
const operation = (id: string, type = 'string') => ({ id, parameters: [argument(type)], returns: ['void'] });
const condition = (path: string, value: unknown) => ({ eq: [{ path }, value] });
const rule = (id: string, owner: string, kind: string, ...args: unknown[]): Rule =>
  ({ id, owner, kind, args, source: { file: 'main.tsp', line: 1, column: 1 } });
const protocol = (id: string): SpecType => ({ id, kind: 'Enum', members: [id + '.Open', id + '.Closed'],
  values: ['Open', 'Closed'] });
const spec = (operations: Spec['operations'], rules: Rule[], types: SpecType[] = []): Spec =>
  ({ operations, types, rules, operationAliases: {}, formalizationExceptions: [], diagnostics: [] });

function prepare(ir: Spec, withGraphs = true) {
  const full = analyzeSpec(ir), { data, behavior, ...cached } = full;
  const blockers = full.diagnostics.filter(diagnostic => diagnostic.severity === 'error');
  const diagnostics = [warning, ...full.diagnostics];
  return { full, diagnostics, blockers, plan: planPartialValidation(ir, withGraphs ? full : cached, blockers, diagnostics) };
}

test('Кратчайший путь через общий вызов сохраняет направление, имя правила и его позицию', () => {
  const broken = { ...rule('broken', 'Archive', 'call', 'Site.archive', 'Read'),
    source: { file: 'archive.tsp', line: 17, column: 2 } };
  const ir = spec(['Launch', 'Start', 'Load', 'Inspect', 'Read', 'Archive', 'Independent'].map(id => operation(id)), [
    rule('launch', 'Launch', 'call', 'Site.launch', 'Start'),
    rule('start', 'Start', 'call', 'Site.start', 'Load'),
    rule('load', 'Inspect', 'call', 'Site.load', 'Load'),
    rule('inspect', 'Inspect', 'call', 'Site.inspect', 'Read'),
    broken,
  ]);
  const failure: Diagnostic = { severity: 'error', code: 'call.element', message: 'Тип элемента',
    rule: broken.id, source: broken.source };
  const plan = planPartialValidation(ir, analyzeSpec(spec([], [])), [failure], [warning, failure]);
  const paths = plan.paths!;
  const target = paths.nearest('Launch')!;
  const path = paths.explain(target);
  assert.equal(path.kind, 'dependency');
  assert.equal(path.distance, 9);
  assert.equal(path.truncated, undefined);
  assert.deepEqual(path.edges.map(edge => [edge.from.id, edge.kind, edge.direction, edge.to.id]), [
    ['Launch', 'rule', 'forward', 'launch'],
    ['launch', 'call', 'forward', 'Start'],
    ['Start', 'rule', 'forward', 'start'],
    ['start', 'call', 'forward', 'Load'],
    ['Load', 'call', 'reverse', 'load'],
    ['load', 'rule', 'reverse', 'Inspect'],
    ['Inspect', 'rule', 'forward', 'inspect'],
    ['inspect', 'call', 'forward', 'Read'],
    ['Read', 'call', 'reverse', 'broken'],
  ]);
  assert.deepEqual(path.anchor.call, { site: 'Site.archive', operation: 'Read' });
  assert.equal(path.anchor.owner, 'Archive');
  assert.deepEqual(path.anchor.source, broken.source);
  assert.deepEqual(path.diagnostic, { index: 1, code: 'call.element', rule: broken.id, source: broken.source });
  assert.equal(paths.nearest('Independent'), undefined);
  assert.equal(plan.local?.causeOf('Launch'), undefined);
});

test('При одинаковом расстоянии путь предпочитает прямой вызов, затем индекс диагностики', () => {
  const ir = spec(['Collect', 'Wait', 'Read'].map(id => operation(id)), [
    rule('waits', 'Collect', 'waitsFor', 'Wait'),
    rule('reads', 'Collect', 'call', 'Site.read', 'Read'),
    rule('bad-wait', 'Wait', 'requires', false),
    rule('bad-read-a', 'Read', 'requires', false),
    rule('bad-read-b', 'Read', 'requires', false),
  ]);
  const [wait, readA, readB] = ['bad-wait', 'bad-read-a', 'bad-read-b'].map(id =>
    ({ severity: 'error', code: 'test.rule', message: id, rule: id }) as const);
  const plan = planPartialValidation(ir, analyzeSpec(spec([], [])), [readB, wait, readA], [wait, readA, readB]);
  const paths = plan.paths!;
  const path = paths.explain(paths.nearest('Collect')!);
  assert.equal(path.kind, 'dependency');
  assert.equal(path.distance, 3);
  assert.equal(path.edges[1].site, 'Site.read');
  assert.equal(path.diagnostic.index, 1);
  assert.deepEqual(plan.diagnosticIndices([plan.causeOf('Collect')!]), [0, 1, 2]);
});

test('У здорового пакета с общим скаляром те же связи, метрики и результаты, что в отдельном запуске', () => {
  const payload = { id: 'Label', kind: 'Scalar', base: 'string' } as const;
  const state = protocol('Board.Status');
  const board = spec([operation('Board.publish', 'Label')], [
    rule('status', 'Board.Status', 'protocol', 'Board.Status.Open', undefined, { terminal: ['Board.Status.Closed'] }),
    rule('publish', 'Board.publish', 'transition', 'Board.Status.Open', 'Board.Status.Closed', 'void'),
    rule('label', 'Board.publish', 'requires', condition('arg.value', 'open')),
  ], [payload, state]);
  const broken = rule('bad', 'Draft.update', 'requires', condition('arg.missing', 'draft'));
  const whole = spec([operation('Draft.update', 'Label'), ...board.operations], [broken, ...board.rules], board.types);
  whole.operationAliases = { 'Draft.edit': 'Draft.update', 'Board.post': 'Board.publish' };
  board.operationAliases = { 'Board.post': 'Board.publish' };
  whole.structural = contractGraph();
  whole.structural.addNode('Draft', { kind: 'Namespace' });
  whole.structural.addNode('Board', { kind: 'Namespace' });
  for (const op of whole.operations) whole.structural.addNode(op.id, { kind: 'Operation' });
  whole.structural.addNode('Label', { kind: 'Scalar' });
  whole.structural.addNode('Board.Status', { kind: 'Enum' });
  whole.structural.addDirectedEdge('Draft', 'Draft.update', { kind: 'declares' });
  whole.structural.addDirectedEdge('Board', 'Board.publish', { kind: 'declares' });
  whole.structural.addDirectedEdge('Board', 'Board.Status', { kind: 'contains' });
  for (const op of whole.operations) whole.structural.addDirectedEdge(op.id, 'Label', { kind: 'hasType' });
  const { plan, blockers } = prepare(whole);
  assert.deepEqual(blockers.map(d => [d.code, d.rule]), [['condition.path', 'bad']]);
  assert.deepEqual(plan.report.operations, ['Board.publish']);
  assert.deepEqual(plan.report.protocols, ['Board.Status']);
  assert.deepEqual(plan.spec.operationAliases, board.operationAliases);
  assert.deepEqual(plan.spec.types, board.types);
  assert.equal(plan.causeOf('Draft.edit'), plan.blockedOperations.get('Draft.update'));
  assert.equal(plan.causeOf('Label'), undefined);
  assert.deepEqual(plan.spec.structural?.nodes(), ['Board', 'Board.publish', 'Label', 'Board.Status']);
  assert.ok(whole.structural.hasNode('Draft.update'));

  const alone = analyzeSpec(board);
  for (const name of ['behavior', 'data'] as const) {
    assert.deepEqual(plan.analysis[name]?.export(), alone[name].export());
    assert.deepEqual(plan.analysis.metrics[name], alone.metrics[name]);
  }
  assert.deepEqual(plan.analysis.metrics.protocols, alone.metrics.protocols);
  assert.deepEqual(plan.analysis.transitionOutcomes, alone.transitionOutcomes);
  assert.deepEqual(plan.analysis.diagnostics, alone.diagnostics);
  assert.deepEqual(analyzeDataFlow(plan.spec), analyzeDataFlow(board));
  assert.deepEqual(analyzeComplexity(plan.spec, { graphs: plan.analysis }), analyzeComplexity(board, { graphs: alone }));
});

test('Ошибка инварианта общего типа блокирует только его прямых и транзитивных потребителей', () => {
  const invalid = { ...rule('invariant', 'Item', 'invariant', condition('self.missing', 'x')),
    subject: { kind: 'Model', type: 'Item' } as const };
  const ir = spec([operation('A.read', 'Envelope'), operation('B.read', 'Item[]'), operation('C.read')], [invalid], [
    { id: 'Item', kind: 'Model', properties: [argument('string')] },
    { id: 'Envelope', kind: 'Model', properties: [argument('Item')] },
  ]);
  const { plan, blockers } = prepare(ir, false);
  assert.deepEqual(blockers.map(d => [d.code, d.rule]), [['condition.path', 'invariant']]);
  assert.deepEqual(plan.report.operations, ['C.read']);
  assert.deepEqual(plan.report.blockedOperations.map(row => row.id), ['A.read', 'B.read']);
  assert.equal(plan.report.blockedOperations[0].cause, plan.report.blockedOperations[1].cause);
  const cause = plan.causeOf('Envelope')!;
  assert.deepEqual(plan.diagnosticIndices([cause]), [1]);
  assert.equal(plan.soleCauses(new Map([[1, 5]])).get(cause), 5);
  assert.equal(plan.analysis.data, undefined);
  assert.equal(plan.analysis.behavior, undefined);
  assert.deepEqual(plan.spec.types, []);
});

test('Номинальные сравнения сохраняют декларации, а сигнатуры по-прежнему зависят от инвариантов', () => {
  const code = { ...argument('string'), name: 'code' };
  const fault = { ...rule('fault-code', 'Fault', 'invariant', { isAssignable: [{ path: 'self' }, { path: 'self.code' }] }),
    subject: { kind: 'Model', type: 'Fault' } as const };
  const bad = { ...rule('bad-report', 'BrokenReport', 'invariant', condition('self.missing', 'x')),
    subject: { kind: 'Model', type: 'BrokenReport' } as const };
  const compare = rule('name', 'CheckName', 'requires', { not: { is: [{ path: 'arg.value' }, 'BrokenReport'] } });
  const ir = spec([operation('InspectFault', 'ReadFault'), operation('CheckName'), operation('UseReport', 'BrokenReport')],
    [fault, bad, compare], [
      { id: 'Fault', kind: 'Model', properties: [code] },
      { id: 'ReadFault', kind: 'Model', base: 'Fault', properties: [{ ...code, inherited: true }] },
      { id: 'BrokenReport', kind: 'Model', properties: [argument('string')] },
    ]);
  for (const withGraphs of [true, false]) {
    const { plan, blockers } = prepare(ir, withGraphs);
    assert.deepEqual(blockers.map(row => row.rule), ['bad-report']);
    for (const projection of [plan, plan.local!]) {
      assert.deepEqual(projection.report.operations, ['InspectFault', 'CheckName']);
      assert.deepEqual(projection.report.rules, ['fault-code', 'name']);
      assert.deepEqual(projection.spec.types.map(type => type.id), ['Fault', 'ReadFault', 'BrokenReport']);
      assert.equal(projection.causeOf('BrokenReport', 'type'), projection.blockedOperations.get('UseReport'));
      const run = (code: string) => simulate(projection.replaySpec, { id: 'fault', steps: [
        { action: 'call', op: 'InspectFault', alias: 'read', parameters: [{ name: 'value', value: { code } }],
          expected: { type: 'void' } },
      ] });
      assert.equal(run('Fault').scenario.status, 'passed');
      assert.deepEqual(run('BrokenReport').diagnostics.map(row => row.code), ['INVARIANT_FAILED']);
    }
  }
});

test('Повтор Given сохраняет тип и инвариант, используемые только заблокированной операцией', () => {
  const badge = { id: 'Badge', kind: 'Model', properties: [argument('string')] } as const;
  const invariant = { ...rule('badge', 'Badge', 'invariant', condition('self.value', 'ok')),
    subject: { kind: 'Model', type: 'Badge' } as const };
  const ir = spec([operation('Archive', 'Badge'), operation('Read')], [
    invariant, rule('bad', 'Archive', 'requires', condition('arg.missing', 'x')),
  ], [{ ...badge, properties: [...badge.properties] }]);
  ir.structural = contractGraph();
  ir.structural.addNode('Archive', { kind: 'Operation' });
  ir.structural.addNode('Badge', { kind: 'Model' });
  ir.structural.addNode('Read', { kind: 'Operation' });
  ir.structural.addDirectedEdge('Archive', 'Badge', { kind: 'hasType' });
  const { plan } = prepare(ir);
  for (const projection of [plan, plan.local!]) {
    assert.deepEqual(projection.spec.structural?.nodes(), ['Read']);
    assert.deepEqual(projection.spec.rules, []);
    assert.deepEqual(projection.report.rules, []);
    assert.deepEqual(projection.replaySpec.rules, [invariant]);
    const replay = (value: string) => simulate(projection.replaySpec, { id: 'sample', steps: [
      { action: 'given', type: 'Badge', value: { value }, alias: 'badge' },
      { action: 'call', op: 'Read', alias: 'read', parameters: [{ name: 'value', value: 'ready' }], expected: { type: 'void' } },
    ] });
    assert.equal(replay('ok').scenario.status, 'passed');
    assert.deepEqual(replay('invalid').diagnostics.map(row => row.code), ['INVARIANT_FAILED']);
  }
});

test('Имя операции без точки не считается состоянием протокола с укороченным именем', () => {
  const ir = spec([operation('Ready')], [rule('bad', 'Read', 'protocol', 'Read.Absent')], [protocol('Read')]);
  const { plan } = prepare(ir);
  assert.equal(plan.causeOf('Ready'), undefined);
  assert.equal(plan.causeOf('Read', 'protocol'), plan.blockedProtocols.get('Read'));
  assert.equal(plan.causeOf('Read.Open'), plan.blockedProtocols.get('Read'));
});

test('Неверный вызов закрывает связанную группу, ожидание из неё сохраняет независимого поставщика', () => {
  const ir = spec([operation('Parent'), operation('Child'), operation('Ready'), operation('Other')], [
    rule('child', 'Parent', 'call', 'Site.Child', 'Child'),
    rule('missing', 'Parent', 'call', 'Site.Missing', 'Absent'),
    rule('wait', 'Parent', 'waitsFor', 'Ready'),
  ]);
  for (const withGraphs of [true, false]) {
    const { plan, blockers } = prepare(ir, withGraphs);
    assert.deepEqual(blockers.map(d => [d.code, d.rule]), [['call.callee', 'missing']]);
    assert.deepEqual(plan.report.operations, ['Ready', 'Other']);
    assert.deepEqual(plan.report.blockedOperations.map(row => row.id), ['Parent', 'Child']);
    assert.deepEqual(plan.spec.rules, []);
    assert.equal(plan.causeOf('Absent'), plan.causeOf('Parent'));
    assert.deepEqual(plan.local?.report.operations, ['Child', 'Ready', 'Other']);
    assert.deepEqual(plan.local?.report.blockedOperations.map(row => row.id), ['Parent']);
    if (withGraphs) assert.deepEqual(plan.analysis.behavior?.nodes(), ['Ready', 'Other']);
  }
});

test('Ресурс и снимок не сохраняют ложного заключения о паре из вырезанной области', () => {
  const ir = spec([operation('Open'), operation('Close'), operation('Observer'), operation('Other')], [
    rule('open', 'Open', 'acquires', '"ticket"'), rule('close', 'Close', 'releases', '"ticket"'),
    rule('first-snapshot', 'Open', 'snapshot', 'Store'), rule('second-snapshot', 'Observer', 'snapshot', 'Store'),
    rule('bad', 'Open', 'requires', condition('arg.missing', 'x')),
  ], [{ id: 'Store', kind: 'Model', properties: [] }]);
  const { plan, blockers } = prepare(ir);
  assert.deepEqual(blockers.map(d => d.rule), ['bad']);
  assert.deepEqual(plan.report.operations, ['Other']);
  assert.deepEqual(plan.report.blockedOperations.map(row => row.id), ['Open', 'Close', 'Observer']);
  assert.deepEqual(plan.spec.rules, []);
  assert.deepEqual(plan.analysis.data?.nodes(), ['Other', 'Other::parameters.value']);
  for (const withGraphs of [true, false]) {
    const local = prepare(ir, withGraphs).plan.local!;
    assert.deepEqual(local.report.operations, ['Close', 'Observer', 'Other']);
    assert.deepEqual(local.report.rules, ['close', 'second-snapshot']);
    const alone = spec(ir.operations.slice(1), ir.rules.filter(row => row.owner === 'Close' || row.owner === 'Observer'), ir.types);
    assert.deepEqual(analyzeFeasibility(local.spec), analyzeFeasibility(alone));
  }
});

test('Локальный переход здоровой операции проверяется при неполной топологии того же протокола', () => {
  const state = protocol('Board'), start = rule('start', 'Board', 'protocol', 'Board.Open', undefined,
    { terminal: ['Board.Closed'] });
  const correct = rule('correct', 'Publish', 'transition', 'Board.Open', 'Board.Closed', 'void');
  const alone = spec([operation('Publish'), operation('ReadEnum', 'Board')], [start, correct], [state]);
  const ir = spec([operation('Archive'), ...alone.operations], [start, correct,
    rule('edge', 'Archive', 'transition', 'Board.Open', 'Board.Closed', 'void'),
    rule('bad', 'Archive', 'requires', condition('arg.missing', 'x')),
  ], [state]);
  for (const withGraphs of [true, false]) {
    const { plan, blockers } = prepare(ir, withGraphs), local = plan.local!;
    assert.deepEqual(blockers.map(row => row.rule), ['bad']);
    assert.deepEqual(plan.report.operations, ['ReadEnum']);
    assert.deepEqual(plan.report.protocols, []);
    assert.deepEqual(plan.report.blockedProtocols.map(row => row.id), ['Board']);
    assert.deepEqual(local.report.operations, ['Publish', 'ReadEnum']);
    assert.deepEqual(local.report.protocols, ['Board']);
    assert.deepEqual(local.analysis.metrics.protocols, {});
    assert.ok(local.analysis.behavior?.everyEdge((_, edge) => edge.kind !== 'transition') ?? true);
    assert.deepEqual(analyzeFeasibility(local.spec), analyzeFeasibility(alone));
  }
});

test('Локальная область различает текущий event, явное событие и сигнатуру вызова', () => {
  const child = { ...operation('Child'), returns: ['string'] };
  const ir = spec([child, operation('Current'), operation('Reader'), operation('Caller')], [
    rule('bad', 'Child', 'requires', condition('arg.missing', 'x')),
    rule('current', 'Current', 'requires', condition('event', 'Current')),
    rule('explicit', 'Reader', 'requires', { before: ['Child', 'Reader'] }),
    rule('call', 'Caller', 'call', 'Site.Child', 'Child'),
    rule('result', 'Caller', 'ensures', condition('steps.Site.Child.result', 'done')),
  ]);
  for (const withGraphs of [true, false]) {
    const { plan, blockers } = prepare(ir, withGraphs), local = plan.local!;
    assert.deepEqual(blockers.map(row => row.rule), ['bad']);
    assert.deepEqual(plan.report.operations, ['Current']);
    assert.deepEqual(local.report.operations, ['Current', 'Reader', 'Caller']);
    assert.deepEqual(local.supportOperations, [child]);
  }
});

test('Событие внутри временного условия связывает источник одинаково с графами и без них', () => {
  const payload = { id: 'Payload', kind: 'Model', properties: [argument('string')] } as const;
  const invalid = { ...rule('invalid-payload', 'Payload', 'invariant', condition('self.missing', 'x')),
    subject: { kind: 'Model', type: 'Payload' } as const };
  const observed = { eventually: { eq: [{ path: 'event' }, 'Source'] } };
  const ir = spec([operation('Source', 'Payload'), operation('Observer'), operation('Other')], [
    invalid, rule('observe', 'Observer', 'requires', observed),
  ], [{ ...payload, properties: [...payload.properties] }]);
  for (const withGraphs of [true, false]) {
    const { plan, blockers } = prepare(ir, withGraphs);
    assert.deepEqual(blockers.map(row => row.rule), ['invalid-payload']);
    assert.deepEqual(plan.local?.report.operations, ['Other']);
    assert.deepEqual(plan.local?.report.blockedOperations.map(row => row.id), ['Source', 'Observer']);
  }
});

test('Протоколы без операций и читатели пространства состояний получают собственные причины', () => {
  const ir = spec([operation('Reader'), operation('Other')], [
    rule('bad', 'Machine.Broken', 'protocol', 'Machine.Broken.Absent'),
    rule('good', 'Independent', 'protocol', 'Independent.Open', undefined, { terminal: ['Independent.Closed'] }),
    rule('read', 'Reader', 'requires', { is: [{ path: 'state.Machine' }, 'object'] }),
  ], [protocol('Machine.Broken'), protocol('Independent')]);
  const { plan, blockers } = prepare(ir, false);
  assert.deepEqual(blockers.map(d => [d.code, d.rule]), [['protocol.initial', 'bad']]);
  assert.deepEqual(plan.report.protocols, ['Independent']);
  assert.deepEqual(plan.report.operations, ['Other']);
  assert.equal(plan.causeOf('Machine.Broken.Open'), plan.blockedProtocols.get('Machine.Broken'));
  assert.equal(plan.causeOf('Machine.Broken.Absent'), plan.blockedProtocols.get('Machine.Broken'));
  assert.equal(plan.causeOf('Reader'), plan.blockedProtocols.get('Machine.Broken'));
});

test('Неизвестный источник ошибки закрывает все цели, сохраняя связь с настоящими диагностиками', () => {
  const ir = spec([operation('First'), operation('Second')], [
    rule('bad', 'First', 'requires', condition('arg.missing', 'x')),
  ]);
  const full = analyzeSpec(ir), local = full.diagnostics[0];
  const unknown: Diagnostic = { severity: 'error', code: 'test.unknown', message: 'Неизвестное место' };
  const plan = planPartialValidation(ir, full, [local, unknown], [warning, local, unknown]);
  assert.equal(plan.report.scope, 'unknown');
  assert.equal(plan.report.status, 'blocked');
  assert.deepEqual(plan.spec.operations, []);
  assert.deepEqual(plan.diagnosticIndices(), [1, 2]);
  assert.deepEqual(plan.diagnosticIndices([plan.causeOf('First')!]), [1, 2]);
  assert.deepEqual(plan.diagnosticIndices([plan.causeOf('Second')!]), [2]);
  const paths = plan.paths!;
  assert.equal(paths.explain(paths.nearest('First')!).kind, 'dependency');
  assert.deepEqual(paths.explain(paths.nearest('Second')!), {
    kind: 'global-barrier',
    diagnostic: { index: 2, code: 'test.unknown' },
  });
  const missing = planPartialValidation(ir, full, [unknown], []);
  assert.deepEqual(missing.paths!.explain(missing.paths!.nearest('Second')!), { kind: 'global-barrier' });
  const causes = plan.soleCauses(new Map([[1, 4], [2, 5]]));
  assert.equal(causes.get(plan.causeOf('First')!), undefined);
  assert.equal(causes.get(plan.causeOf('Second')!), 5);
  assert.equal(JSON.parse(JSON.stringify(plan.report)).globalBarrier, plan.report.globalBarrier);
});

test('Циклическая модель и много потребителей хранят по одной структуре причин', () => {
  const size = 7_000;
  const types: SpecType[] = Array.from({ length: size }, (_, i) => ({ id: 'T' + i, kind: 'Model',
    properties: [argument('T' + ((i + 1) % size))] }));
  const operations = Array.from({ length: size }, (_, i) => operation('Read' + i, 'T' + i));
  const ir = spec(operations, [], types);
  const analysis = analyzeSpec(spec([], []));
  const left: Diagnostic = { severity: 'error', code: 'test.type', message: 'Ошибочный тип', owner: 'T50' };
  const right: Diagnostic = { ...left, owner: 'T80' };
  const plan = planPartialValidation(ir, analysis, [left, right], [warning, left, right]);
  assert.equal(plan.report.blockedOperations.length, size);
  assert.equal(plan.report.causes.length, 1);
  const cause = plan.blockedOperations.get('Read0')!;
  assert.deepEqual(plan.diagnosticIndices([cause]), [1, 2]);
  const paths = plan.paths!;
  const path = paths.explain(paths.nearest('Read0')!);
  assert.equal(path.kind, 'dependency');
  assert.equal(path.distance, 53);
  assert.equal(path.edges.length, blockedPathEdgeLimit);
  assert.equal(path.truncated, true);
  assert.equal(path.anchor.id, 'T50');
  assert.equal(path.diagnostic.index, 1);
  assert.equal(plan.soleCauses(new Map([[1, 10], [2, 11]])).has(cause), false);
  assert.equal(plan.soleCauses(new Map([[1, 10], [2, 10]])).get(cause), 10);
});
