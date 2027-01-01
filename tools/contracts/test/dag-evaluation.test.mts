import assert from 'node:assert/strict';
import { test } from 'node:test';
import { restoreConditionDag } from '../src/condition-dag.mjs';
import { defaultLimits, withComputeLimits } from '../src/compute-limits.mjs';
import { evaluateCondition, evaluationThreshold, type ConditionEvaluation } from '../src/expression-run.mjs';
import { atOccurrence, attach, observationRecording, observeOccurrences, recordComparison, replay } from '../src/expression-run-dag.mjs';
import { analyzeBoundaries, parseFeature } from '../src/index.mjs';
import { comparedAt, createSimulator } from '../src/trace.mjs';
import type { Spec } from '../src/model.mjs';

const path = (name: string) => ({ path: name });
const gt = (name: string, threshold: number) => ({ gt: [path(name), threshold] });

function repeated(leaf: unknown, levels: number) {
  let expr = leaf;
  for (let i = 0; i < levels; i++) expr = { and: [expr, expr] };
  return expr;
}

function spec(condition: unknown, type: string): Spec {
  return {
    operations: [{ id: 'select', parameters: [{ name: 'value', type, optional: false }], returns: ['void'] }],
    operationAliases: {}, types: [{ id: 'Values', kind: 'Array', element: 'int32' }],
    rules: [{ id: 'allowed', kind: 'requires', owner: 'select', args: [condition],
      source: { file: 'selection.tsp', line: 1, column: 1 } }],
    diagnostics: [], formalizationExceptions: [],
  };
}

function scenario(body: string) {
  const parsed = parseFeature('Feature: Selection\nScenario: Example\n' + body, 'selection.feature');
  assert.deepEqual(parsed.diagnostics, []);
  return parsed.scenarios[0];
}

test('Крупная конъюнкция проходит симуляцию с наблюдением каждого выполненного сравнения', () => {
  const comparison = gt('arg.value', 0);
  const condition = repeated(comparison, 15);
  restoreConditionDag(condition);
  const simulator = createSimulator(spec(condition, 'int32'));
  const example = scenario('When I call select(value=3) as item\nThen item is void');
  const result = simulator.run(example);
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.scenario.status, 'passed');
  const [call] = simulator.calls(result.scenario);
  const position = (i: number) => '$' + i.toString(2).padStart(15, '0').split('').map(b => `.and[${b}]`).join('');
  for (let i = 0; i < 2 ** 15; i++) {
    assert.deepEqual([...comparedAt(call.comparisons, 'allowed', comparison, position(i))![0]], [3]);
  }
  const trace: ConditionEvaluation = {};
  assert.equal(evaluateCondition(condition, { arg: { value: 0 } }, undefined, trace), false);
  assert.equal(trace.path, position(0));
  assert.equal(trace.limits, undefined);
});

test('Отчёт границ различает сравнения с одним порогом в 4096 позициях', () => {
  const levels = 12;
  const condition = repeated(gt('arg.value', 0), levels);
  restoreConditionDag(condition);
  const ir = spec(condition, 'int32');
  const result = createSimulator(ir).run(scenario('When I call select(value=3) as item\nThen item is void'));
  assert.deepEqual(result.diagnostics, []);
  const report = analyzeBoundaries(ir, [result.scenario]);
  assert.deepEqual(report.diagnostics, []);
  assert.deepEqual(report.unsupported, []);
  assert.equal(report.points.length, 3 * 2 ** levels);
  assert.equal(report.total, 2 ** levels + 2);
  assert.equal(report.covered, 0);
  assert.deepEqual(report.points.slice(0, 3).map(p => p.reason), [undefined, undefined, undefined]);
  assert.deepEqual(report.points.slice(-3).map(p => p.reason), ['short-circuit', 'short-circuit', undefined]);
  assert.equal(report.points[0].id, 'allowed$' + '.and.0'.repeat(levels) + ':below');
  assert.equal(report.points.at(-1)?.id, 'allowed$' + '.and.1'.repeat(levels) + ':above');
});

test('Отчёт границ группирует чередующиеся пороги и сохраняет порядок точек', () => {
  const levels = 11;
  const condition = repeated({ and: [gt('arg.value', 0), { lt: [path('arg.value'), 8] }] }, levels);
  restoreConditionDag(condition);
  const ir = spec(condition, 'int32');
  const result = createSimulator(ir).run(scenario('When I call select(value=4) as item\nThen item is void'));
  assert.deepEqual(result.diagnostics, []);
  const report = analyzeBoundaries(ir, [result.scenario]);
  assert.deepEqual(report.diagnostics, []);
  assert.deepEqual(report.unsupported, []);
  assert.equal(report.points.length, 6 * 2 ** levels);
  assert.equal(report.total, 2 * 2 ** levels + 4);
  assert.equal(report.covered, 0);
  assert.deepEqual(report.points.slice(0, 6).map(p => p.reason), Array(6).fill(undefined));
  assert.deepEqual(report.points.slice(-6).map(p => [p.operator, p.value, p.reason]), [
    ['gt', -1, 'short-circuit'], ['gt', 0, 'short-circuit'], ['gt', 1, undefined],
    ['lt', 7, undefined], ['lt', 8, 'short-circuit'], ['lt', 9, 'short-circuit'],
  ]);
});

test('Наблюдения учитывают развёрнутый размер DAG при 131072 сравнениях', () => {
  const levels = 17;
  const condition = repeated(gt('arg.value', 0), levels);
  restoreConditionDag(condition);
  const context = { arg: { value: 1 } };
  let visits = 0, first: string | undefined, last: string | undefined;
  const observer = observeOccurrences({ add() {} }, p => { first ??= p; last = p; visits++; });
  const trace: ConditionEvaluation = {};
  assert.equal(evaluateCondition(condition, context), true);
  assert.equal(evaluateCondition(condition, context, observer, trace), true);
  assert.equal(visits, 2 ** levels);
  assert.equal(first, '$' + '.and[0]'.repeat(levels));
  assert.equal(last, '$' + '.and[1]'.repeat(levels));
  assert.equal(trace.limits, undefined);
});

test('Общие поддеревья с define сохраняют позиции объявлений во всех вхождениях', () => {
  const levels = 15;
  const definition = { define: [{ name: 'positive', params: [], body: gt('arg.value', 0) }, { call: ['positive'] }] };
  const condition = repeated(definition, levels);
  restoreConditionDag(condition);
  const context = { arg: { value: 1 } };
  let visited = 0;
  const observer = observeOccurrences({ add() {} }, p => {
    const digits = visited.toString(2).padStart(levels, '0');
    const prefix = '$' + Array.from(digits, n => `.and[${n}]`).join('');
    assert.equal(p, prefix + '.define[0].body');
    visited++;
  });
  assert.equal(evaluateCondition(condition, context), true);
  assert.equal(evaluateCondition(condition, context, observer), true);
  assert.equal(visited, 2 ** levels);
});

test('После рекурсивного вызова наблюдения принадлежат ветви, выполненной внешней функцией', () => {
  const shared = { define: [{ name: 'check', params: [], body: { eq: [path('n'), 1] } },
    { if: [{ call: ['check'] }, true, { not: { call: ['seek', { sub: [path('n'), 1] }] } }] }] };
  const condition = { define: [{ name: 'seek', params: ['n'], body: { or: [shared, shared] } }, { call: ['seek', 2] }] };
  restoreConditionDag(condition);
  const visits: [string, unknown][] = [];
  const observer = observeOccurrences({ add() {} }, (position, _expr, left) => visits.push([position, left]));
  assert.equal(evaluateCondition(condition, {}, observer), false);
  const p0 = '$.define[0].body.or[0].define[0].body';
  const p1 = '$.define[0].body.or[1].define[0].body';
  assert.deepEqual(visits, [[p0, 2], [p0, 1], [p1, 2], [p0, 1]]);
});

test('Кеш вычислений общий для ветвей с отслеживанием пути и без него', () => {
  const comparison = gt('arg.value', 0);
  const confirmed = { and: Array(50_000).fill(comparison) };
  const rejected = { and: [...confirmed.and.slice(1), gt('arg.value', 1)] };
  const cases = [
    [{ and: [{ and: [confirmed] }, { not: confirmed }] }, '$.and[1]'],
    [{ and: [{ not: rejected }, { and: [rejected] }] }, '$.and[1].and[0].and[49999]'],
  ] as const;
  for (const [condition, failure] of cases) {
    restoreConditionDag(condition);
    const context = { arg: { value: 1 } }, trace: ConditionEvaluation = {};
    assert.equal(evaluateCondition(condition, context), false);
    assert.equal(evaluateCondition(condition, context, undefined, trace), false);
    assert.equal(trace.path, failure);
    assert.equal(trace.limits, undefined);
    assert.deepEqual(Object.keys(trace), ['path', 'limits']);
  }
});

test('Симуляция одинаково сообщает предел динамических наблюдений с трассой и без неё', () => {
  const condition = { forAll: [path('arg.value'), repeated(gt('item', 0), 10)] };
  restoreConditionDag(condition);
  const context = { arg: { value: Array<number>(100).fill(1) } };
  const trace: ConditionEvaluation = {};
  const observer = observeOccurrences({ add() {} }, () => assert.fail('Выдано частичное наблюдение'));
  assert.equal(evaluateCondition(condition, context, undefined, trace), null);
  assert.deepEqual(trace.limits, ['evaluation-observations']);
  assert.equal(evaluateCondition(condition, context, observer, trace), null);
  assert.deepEqual(trace.limits, ['evaluation-observations']);
  assert.equal(trace.path, '$');
  assert.equal(trace.observationLimit, 100_000);
  const comparison = gt('arg.value', 0);
  restoreConditionDag(comparison);
  assert.equal(evaluateCondition(comparison, { arg: { value: 1 } }, { add() {} }, trace), true);
  assert.deepEqual(Object.keys(trace), ['path', 'limits']);

  const simulator = createSimulator(spec(condition, 'Values'));
  const example = scenario(`When I call select(value=${JSON.stringify(context.arg.value)}) as item\nThen item is void`);
  const result = simulator.run(example);
  const probe = simulator.probe(example);
  assert.deepEqual(probe.diagnostics, result.diagnostics);
  assert.deepEqual(result.diagnostics.map(d => [d.code, d.reason, d.limit]), [
    ['CONDITION_UNKNOWN', 'evaluation-observations', 100_000],
  ]);
  assert.equal(probe.scenario.status, result.scenario.status);
  assert.deepEqual(probe.observations, []);

  let visits = 0;
  const counting = observeOccurrences({ add() {} }, () => { visits++; });
  withComputeLimits({ ...defaultLimits, 'condition-work': 200_000 }, () => {
    assert.equal(evaluateCondition(condition, context, undefined, trace), true);
    assert.equal(evaluateCondition(condition, context, counting, trace), true);
    assert.equal(trace.observationLimit, undefined);
  });
  assert.equal(visits, 100 * 2 ** 10);
});

test('После превышения предела журнал освобождает накопленные ветви и продолжает считать сравнения', () => {
  const recording = observationRecording(2);
  const root = atOccurrence('$', recording), child = atOccurrence('$.and[0]', recording);
  const comparison = gt('arg.value', 0);
  recordComparison(child, comparison, 1, 0);
  attach(root, child, '.and[0]', false);
  attach(root, child, '.and[1]', false);
  let count = 0;
  replay(root, () => { count++; });
  assert.equal(count, 2);
  attach(root, child, '.and[2]', false);
  recordComparison(child, comparison, 1, 0);
  attach(root, child, '.and[3]', false);
  assert.equal(root.journal.count, 5);
  assert.equal(recording.get(child.journal), undefined);
  assert.equal(recording.get(root.journal), undefined);
});

test('Длинный текст с повторными сравнениями исчерпывает отдельный бюджет наблюдений', () => {
  const input = path('arg.value');
  const condition = { and: [
    { eq: [{ length: { fromCodePoints: input } }, { count: input }] },
    { forAll: [input, repeated(gt('item', 0), 5)] },
  ] };
  restoreConditionDag(condition);
  const trace: ConditionEvaluation = {};
  const observer = observeOccurrences({ add() {} }, () => assert.fail('Выдано частичное наблюдение'));
  assert.equal(evaluateCondition(condition, { arg: { value: Array<number>(9000).fill(65) } }, observer, trace), null);
  assert.deepEqual(trace.limits, ['evaluation-observations']);
  assert.equal(trace.observationLimit, 262_144);
});

test('Глубокие ветви исчерпывают журнал раньше лимита сравнений', () => {
  const input = path('arg.value');
  let body: unknown = gt('item', 0);
  for (let i = 0; i < 32; i++) body = { not: body };
  const condition = { and: [
    { eq: [{ length: { fromCodePoints: input } }, { count: input }] },
    { forAll: [input, body] },
  ] };
  restoreConditionDag(condition);
  const context = { arg: { value: Array<number>(16_384).fill(65) } };
  const trace: ConditionEvaluation = {};
  const observer = observeOccurrences({ add() {} }, () => assert.fail('Выдано частичное наблюдение'));
  assert.equal(evaluateCondition(condition, context, observer, trace), null);
  assert.deepEqual(trace.limits, ['evaluation-journal']);
  assert.equal(evaluationThreshold('evaluation-journal', trace), 524_288);
  assert.equal(evaluateCondition(condition, context, undefined, trace), true);
  assert.equal(trace.limits, undefined);
});

test('Позиции сравнений count под let сохраняют доказательства и короткое замыкание', () => {
  const comparison = { ge: [{ count: path('values') }, 1] };
  const condition = { let: ['values', path('arg.value'), { or: [comparison, comparison] }] };
  restoreConditionDag(condition);
  const ir = spec(condition, 'Values');
  const simulator = createSimulator(ir);
  const positive = simulator.run(scenario('When I call select(value=[10]) as positive\nThen positive is void'));
  const negative = simulator.run(scenario('When I call select(value=[]) as negative\nThen violation PRECONDITION_FAILED'));
  assert.deepEqual(positive.diagnostics, []);
  assert.deepEqual(negative.diagnostics, []);
  const report = analyzeBoundaries(ir, [positive.scenario, negative.scenario]);
  assert.deepEqual(report.diagnostics, []);
  assert.deepEqual(report.unsupported, []);
  const points = report.points.map(p => [p.id, p.available, p.reason, p.evidence.map(e => e.alias)]);
  assert.deepEqual(points, [
    ['allowed$.let.2.or.0:below', true, undefined, ['negative']],
    ['allowed$.let.2.or.0:at', true, undefined, ['positive']],
    ['allowed$.let.2.or.0:above', true, undefined, []],
    ['allowed$.let.2.or.1:below', true, undefined, ['negative']],
    ['allowed$.let.2.or.1:at', false, 'short-circuit', []],
    ['allowed$.let.2.or.1:above', false, 'short-circuit', []],
  ]);
});

test('Разделяемое сравнение использует параметры функции и запись времени текущего вызова', () => {
  const comparison = gt('value', 0);
  const condition = { define: [{ name: 'check', params: ['value'], body: { and: [comparison, comparison] } },
    { and: [{ call: ['check', path('arg.value')] }, { next: { not: { call: ['check', path('arg.value')] } } }] }] };
  restoreConditionDag(condition);
  const observed: [string, unknown][] = [];
  const observer = observeOccurrences({ add() {} }, (p, _expr, left) => observed.push([p, left]));
  const first = { arg: { value: 2 } }, second = { arg: { value: -2 } };
  assert.equal(evaluateCondition(condition, { ...first, trace: [first, second] }, observer), true);
  assert.deepEqual(observed, [
    ['$.define[0].body.and[0]', 2], ['$.define[0].body.and[1]', 2], ['$.define[0].body.and[0]', -2],
  ]);
  const until = { until: [gt('time', 0), gt('time', 0)] };
  until.until[0] = until.until[1];
  restoreConditionDag(until);
  observed.length = 0;
  assert.equal(evaluateCondition(until, { trace: [{ time: 0 }, { time: 1 }] }, observer), false);
  assert.deepEqual(observed, [['$.until[1]', 0], ['$.until[0]', 0]]);
});

test('Повторы сохраняют эффекты чтения свойства и вызова внешнего наблюдателя', () => {
  const comparison = gt('arg.value', 0);
  const condition = { and: [comparison, comparison] };
  restoreConditionDag(condition);
  let reads = 0;
  const arg = { get value() { return reads++ === 0 ? 1 : -1; } };
  assert.equal(evaluateCondition(condition, { arg }), false);
  assert.equal(reads, 2);

  const values = { value: 1 };
  const seen: unknown[] = [];
  const observer = { add(_expr: object, left: unknown) { seen.push(left); values.value = -1; } };
  assert.equal(evaluateCondition(condition, { arg: values }, observer), false);
  assert.deepEqual(seen, [1, -1]);
  assert.equal(evaluateCondition(condition, { arg: { value: 1 } }), true);
  assert.equal(evaluateCondition(condition, { arg: { value: -1 } }), false);
  assert.equal(evaluateCondition(condition, {}), null);
});
