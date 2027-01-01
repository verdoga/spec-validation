import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeSpec } from '../src/analysis.mjs';
import { analyzeBoundaries } from '../src/boundaries.mjs';
import { conditionInterner } from '../src/condition-dag.mjs';
import { evaluateCondition as check } from '../src/conditions.mjs';
import type { ConditionEvaluation } from '../src/expression-run.mjs';
import { opaqueValue, typedModel } from '../src/fixture-values.mjs';
import type { Spec } from '../src/model.mjs';

const path = (path: string) => ({ path });
const result = path('result'), saved = path('saved'), rows = path('arg.rows');
const capture = (body: unknown) => ({ let: ['saved', result, body] });
const same = { sameOrigin: [saved, result] };
const record = (type: string, version: number) => {
  const meta = { type, instance: type, origin: type, version };
  return { result: 'ok', arg: { rows: [{ id: 1 }] }, metadata: { result: meta, 'arg.rows.0.id': meta } };
};
const first = record('First', 1), last = record('Last', 2);
const ctx = { ...first, trace: [first, last], assignable: { First: ['Base'], Last: [] } };

test('let сохраняет метаданные и их отсутствие во всех временных операторах', () => {
  for (const op of ['sameOrigin', 'sameVersion', 'sameInstance']) {
    assert.equal(check(capture({ next: { [op]: [saved, result] } }), ctx), false, op);
  }
  assert.equal(check(capture({ next: { is: [saved, 'First'] } }), ctx), true);
  assert.equal(check(capture({ next: { isAssignable: [saved, 'Base'] } }), ctx), true);
  assert.equal(check(capture({ always: same }), ctx), false);
  assert.equal(check(capture({ eventually: { not: same } }), ctx), true);
  assert.equal(check(capture({ until: [true, { not: same }] }), ctx), true);
  assert.equal(check(capture({ next: same }), { ...ctx, trace: [first, first] }), true);
  for (const metadata of [undefined, {}, { result: { type: 'First' } }]) {
    const start = { ...first, metadata };
    assert.equal(check(capture({ next: same }), { ...start, trace: [start, last] }), null);
  }
});

test('параметры, замыкания и элементы коллекций сохраняют путь в исходной записи', () => {
  const item = { sameOrigin: [path('item.id'), result] };
  for (const expr of [
    { define: [{ name: 'f', params: ['saved'], body: { next: same } }, { call: ['f', result] }] },
    capture({ define: [{ name: 'f', params: [], body: same }, { next: { call: ['f'] } }] }),
    capture({ next: { let: ['copy', saved, { sameOrigin: [path('copy'), result] }] } }),
    { forAll: [rows, { next: item }] },
    { let: ['list', rows, { next: { forAll: [path('list'), item] } }] },
    { let: ['row', path('arg.rows.0'), { next: { sameOrigin: [path('row.id'), result] } }] },
  ]) assert.equal(check(expr, ctx), false, JSON.stringify(expr));
});

test('отбор и объединение истории различают источники одинаковых результатов', () => {
  const answer = { detail: 'одинаковый ответ' };
  const entries = [false, true, false, true].map(keep => ({ keep, result: answer }));
  const primary = path('history.primary'), optional = path('history.optional');
  const whenPresent = (source: unknown) => ({ if: [{ exists: source }, source, []] });
  const selected = { define: [{
    name: 'gather', params: ['first', 'second'], body: { let: [
      'groups', [path('first'), path('second')], { flatMap: [path('groups'), path('item')] },
    ] },
  }, { call: ['gather', { filter: [whenPresent(primary), path('item.keep')] }, whenPresent(optional)] }] };
  const expr = { anyOf: [selected, 'entry', { sameOrigin: [path('entry.result'), result] }] };
  const metadata = Object.fromEntries(entries.map((_, i) => [`history.primary.${i}.result`, { origin: 'call' + i }]));
  metadata['history.optional.0.result'] = { origin: 'other-site' };
  for (const [origin, accepted] of [
    ['call0', false], ['call1', true], ['call2', false], ['call3', true], ['other-site', true],
    ['unrelated-call', false], ['literal-result', false],
  ] as const) {
    assert.equal(check(expr, { result: { ...answer }, history: { primary: entries, optional: [{ result: answer }] },
      metadata: { ...metadata, result: { origin } } }), accepted, origin);
  }
  assert.equal(check(expr, { result: answer, history: { primary: entries },
    metadata: { ...metadata, result: { origin: 'call3' } } }), true);
  assert.equal(check(expr, { result: answer, history: { primary: [] },
    metadata: { ...metadata, result: { origin: 'call1' } } }), false);
});

test('вычисленные позиции сохраняют точные метаданные вложенного поля исходной записи', () => {
  const original = { id: 1, text: 'тот же текст' };
  const metadata = { type: 'Original', instance: 'line', version: 2, origin: 'saved' };
  const start = { arg: { rows: [original] }, metadata: { 'arg.rows.0.text': metadata } };
  const other = { result: original.text, metadata: { result: { ...metadata, origin: 'other' } } };
  const mapped = { map: [rows, [path('item.text'), original.text]] };
  const computed = path('saved.0');
  const expr = { let: ['saved', { at: [mapped, 0] }, { next: { and: [
    { is: [computed, 'Original'] }, { sameInstance: [computed, result] }, { sameVersion: [computed, result] },
    { not: { sameOrigin: [computed, result] } },
  ] } }] };
  assert.equal(check(expr, { ...start, trace: [start, other] }), true);
  const newLiteral = { let: ['saved', { at: [mapped, 0] }, { next: { sameOrigin: [path('saved.1'), result] } }] };
  assert.equal(check(newLiteral, { ...start, trace: [start, other] }), null);
});

test('кеш DAG различает чтение со сведениями об источнике и чтение только значения', () => {
  const selected = { if: [path('arg.take'), path('arg.first'), path('arg.second')] };
  const expression = conditionInterner().intern({ and: [
    { eq: [selected, 'ответ'] },
    { let: ['saved', selected, { eq: [saved, 'ответ'] }] },
    { sameOrigin: [selected, result] },
  ] });
  const metadata = { 'arg.first': { origin: 'first' }, 'arg.second': { origin: 'second' }, result: { origin: 'first' } };
  for (const take of [true, false]) {
    assert.equal(check(expression, { arg: { take, first: 'ответ', second: 'ответ' }, result: 'ответ', metadata }), take);
  }
});

test('sameOrigin читает поля двух путей в автономном контексте без таблицы метаданных', () => {
  const inline = { origin: 'call1' };
  const source = path('arg.value');
  const expr = { sameOrigin: [source, result] };
  const standalone = { arg: { value: inline }, result: { ...inline } };
  assert.equal(check(expr, standalone), true);
  assert.equal(check(expr, { ...standalone, result: { origin: 'call2' } }), false);
  assert.equal(check(expr, { ...standalone, metadata: {} }), null);
  const traced = { ...standalone, metadata: { 'arg.value': inline, result: inline } };
  assert.equal(check(expr, traced), true);
  for (const context of [standalone, traced]) {
    assert.equal(check({ sameOrigin: [{ literal: inline }, result] }, context), null);
    assert.equal(check({ let: ['saved', { literal: inline }, same] }, context), null);
  }
});

test('метаданные без значения доступны напрямую и через привязку, пустой записи недостаточно', () => {
  const observed = { metadata: { result: { type: 'Known', origin: 'call1' }, 'arg.value': { origin: 'call1' } } };
  assert.equal(check({ is: [result, 'Known'] }, observed), true);
  assert.equal(check({ let: ['saved', result, { is: [saved, 'Known'] }] }, observed), true);
  assert.equal(check({ define: [{ name: 'matches', params: ['saved'],
    body: { sameOrigin: [saved, path('arg.value')] } }, { call: ['matches', result] }] }, observed), true);
  assert.equal(check({ let: ['saved', result, true] }, { metadata: { result: {} } }), null);
});

test('вложенный источник без значения доступен через let и параметр функции', () => {
  const field = path('result.item'), reference = path('arg.value');
  const source = { origin: 'call1' };
  const context = { metadata: { result: { origins: new Map([['item', source]]) }, 'arg.value': source } };
  const compare = { sameOrigin: [saved, reference] };
  assert.equal(check({ sameOrigin: [field, reference] }, context), true);
  assert.equal(check({ let: ['saved', field, compare] }, context), true);
  assert.equal(check({ define: [{ name: 'matches', params: ['saved'], body: compare },
    { call: ['matches', field] }] }, context), true);
  assert.equal(check({ let: ['saved', path('result.other'), true] }, context), null);
});

test('квантор учитывает пропуски массива в рабочем бюджете и может найти последующую истину', () => {
  const predicate = { anyOf: [rows, { eq: [path('item'), 'найдено'] }] };
  assert.equal(check(predicate, { arg: { rows: [, , 'найдено'] } }), true);
  const sparse = new Array<string>(100_002);
  sparse[100_001] = 'найдено';
  const evaluated: ConditionEvaluation = {};
  assert.equal(check(predicate, { arg: { rows: sparse } }, undefined, evaluated), null);
  assert.deepEqual(evaluated.limits, ['work']);
});

test('номинальный тип модели и идентичность непрозрачного значения приоритетнее внешних полей', () => {
  const start = { result: typedModel({}, 'Model'), metadata: { result: { type: 'Other' } } };
  assert.equal(check(capture({ next: { is: [saved, 'Model'] } }), { ...start, trace: [start, last] }), true);
  const token = ($opaque: string) => ({ ...first, result: opaqueValue({ $opaque }, 'Token') });
  const expr = capture({ next: { sameInstance: [saved, result] } });
  assert.equal(check(expr, { ...token('a'), trace: [token('a'), token('b')] }), false);
  assert.equal(check(expr, { ...token('a'), trace: [token('a'), token('a')] }), true);
});

const source = { file: 'main.tsp', line: 5, column: 1 };
const field = (name: string, type: string) => ({ name, type, optional: false });
function specification(expr: unknown): Spec {
  return {
    operations: [
      { id: 'App.start', parameters: [field('doc', 'App.Document')], returns: ['string'] },
      { id: 'App.save', parameters: [field('code', 'int32')], returns: ['int32'] },
    ],
    types: [{ id: 'App.Document', kind: 'Model', properties: [field('title', 'string')] }],
    rules: [{ owner: 'App.start', kind: 'ensures', args: [expr], id: 'r', source }],
    operationAliases: {}, diagnostics: [], formalizationExceptions: [],
  };
}
const analyze = (expr: unknown) => analyzeSpec(specification(expr));

test('is и isAssignable проверяют имя типа как в строке, так и в literal', () => {
  for (const op of ['is', 'isAssignable']) for (const literal of [false, true]) {
    const predicate = (type: string) => ({ not: { [op]: [path('arg.doc'), literal ? { literal: type } : type] } });
    const { diagnostics } = analyze(predicate('App.Documnt'));
    assert.deepEqual(diagnostics.map(d => [d.code, d.source]), [['condition.type', source]]);
    assert.match(diagnostics[0].message, /\$\.not .*App\.Documnt/);
    assert.deepEqual(analyze(predicate('App.Document')).diagnostics, []);
  }
});

const event = path('event'), save = { eq: [event, 'App.save'] };
const code = { eq: [path('arg.code'), 42] };
const next = (...and: unknown[]) => ({ next: { and } });

test('после проверки события пути и рёбра графа относятся к выбранной операции', () => {
  const { data, behavior, diagnostics } = analyze(next(save, code));
  assert.deepEqual(diagnostics, []);
  assert.ok(data.hasDirectedEdge('App.save::parameters.code', 'r'));
  assert.equal(data.hasNode('App.start::parameters.code'), false);
  assert.ok(behavior.hasDirectedEdge('App.save', 'r'));
  for (const expr of [
    next({ eq: [{ literal: 'App.save' }, event] }, true, code),
    { eventually: { if: [save, code, true] } },
    { always: { implies: [save, code] } },
    { until: [true, { and: [save, code] }] },
    { let: ['doc', path('arg.doc'), next(save, { exists: path('doc.title') })] },
    { if: [{ is: [result, 'number'] }, next(save, code), true] },
  ]) assert.deepEqual(analyze(expr).diagnostics, [], JSON.stringify(expr));
});

test('путь совпадает, но тип результата берётся из записи, где его прочитали', () => {
  const length = (value: unknown) => ({ gt: [{ length: value }, 0] });
  const expr = capture(next(save, length(saved), { gt: [result, 0] }));
  const { data, diagnostics } = analyze(expr);
  assert.deepEqual(diagnostics, []);
  for (const op of ['App.start', 'App.save']) assert.ok(data.hasDirectedEdge(op + '::result', 'r'));
  const bad = analyze(capture(next(save, length(saved), length(result))));
  assert.deepEqual(bad.diagnostics.map(d => d.code), ['condition.type']);
});

test('анализ границ сверяет типы с операцией выбранного события', () => {
  const ir = specification(next(save, { gt: [path('arg.code'), 0] }, { gt: [result, 0] }));
  ir.operations[0].parameters.push(field('code', 'string'));
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);
  const report = analyzeBoundaries(ir);
  assert.deepEqual(report.diagnostics, []);
  assert.deepEqual(report.unsupported.map(u => [u.reason, u.path, u.type]), [
    ['temporal-context', 'arg.code', 'int32'], ['temporal-context', 'result', 'int32'],
  ]);
  ir.operations[1].returns = ['string'];
  for (const check of [analyzeSpec, analyzeBoundaries]) {
    assert.deepEqual(check(ir).diagnostics.map(d => d.code), ['condition.type']);
  }
});

test('функция читает аргументы операции в месте вызова, а переменные из места объявления', () => {
  const call = { call: ['valid'] };
  const define = (body: unknown, expr: unknown) => ({ define: [{ name: 'valid', params: [], body }, expr] });
  const positive = { gt: [path('arg.code'), 0] };
  const ir = specification(capture(define({ and: [
    { gt: [{ length: saved }, 0] }, positive,
  ] }, next(save, call))));
  const { diagnostics, data } = analyzeSpec(ir);
  assert.deepEqual(diagnostics, []);
  assert.ok(data.hasDirectedEdge('App.save::parameters.code', 'r'));
  assert.equal(data.hasNode('App.start::parameters.code'), false);
  const report = analyzeBoundaries(ir);
  assert.deepEqual(report.diagnostics, []);
  assert.deepEqual(report.unsupported.map(u => u.reason), ['temporal-context']);
  for (const expr of [
    define(positive, true),
    define(positive, { and: [next(save, call), call] }),
    define({ gt: [path('arg.typo'), 0] }, next(save, call)),
  ]) assert.deepEqual(analyze(expr).diagnostics.map(d => d.code), ['condition.path']);
});

test('опечатки и пути без подтверждённого события не проходят проверку', () => {
  for (const expr of [
    next(save, { exists: path('arg.cod') }),
    next({ eq: [event, 'App.start'] }, code),
    next(save, { exists: path('arg.doc') }),
    { next: code }, { next: { or: [save, code] } }, next(save, { next: code }),
    { let: ['prior', event, next({ eq: [path('prior'), 'App.save'] }, code)] },
    { let: ['prior', event, { next: { let: [
      'name', { if: [{ eq: [path('index'), 1] }, event, path('prior')] },
      { and: [{ eq: [path('name'), 'App.save'] }, code] },
    ] } }] },
    { let: ['doc', path('arg.doc'), next(save, { exists: path('doc.typo') })] },
  ]) {
    const { diagnostics } = analyze(expr);
    assert.deepEqual(diagnostics.map(d => [d.code, d.source]), [['condition.path', source]], JSON.stringify(expr));
  }
  const bad = analyze(next({ eq: [event, 'App.missing'] }, code));
  const error = bad.diagnostics.find(d => d.code === 'condition.event');
  assert.deepEqual(error?.source, source);
  assert.match(error!.message, /\$\.next\.and\[0\] .*App\.missing/);
});
