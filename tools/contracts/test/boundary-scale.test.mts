import type { Spec } from '../src/index.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { MultiDirectedGraph } from 'graphology';
import { analyzeBoundaries } from '../src/boundaries.mjs';
import { boundaryPointsByEvidence, boundaryPointsForOperation } from '../src/boundary-records.mjs';
import { parseFeature } from '../src/gherkin.mjs';
import { simulate } from '../src/trace.mjs';

const op = (id: string, parameters: { name: string; type: string; optional?: boolean }[]) => ({ id, parameters, returns: ['void'] });
const spec = (types, operations) => ({ types, operations, rules: [] });
const at = (line: number) => ({ file: 'main.tsp', line, column: 1 });
function scenario(ir: Spec, args: string) {
  const { scenarios, diagnostics } = parseFeature(
    'Feature: Load\nScenario: Probe\nWhen I call ' + args + ' as ack\nThen ack is void', 'probe.feature');
  assert.deepEqual(diagnostics, []);
  const result = simulate(ir, scenarios[0]);
  assert.deepEqual(result.diagnostics, []);
  return result.scenario;
}

test('105 600 числовых порогов сохраняют пути и свидетельство в последней операции', () => {
  const properties = Array.from({ length: 400 }, (_, i) =>
    ({ name: 'x' + i, type: 'int32', optional: true, minValue: 2, source: at(i + 1) }));
  const operations = Array.from({ length: 264 }, (_, i) =>
    op('App.take' + i, [{ name: 'body', type: 'Payload' }]));
  const ir = spec([{ id: 'Payload', kind: 'Model', properties }], operations);
  const last = scenario(ir, 'App.take263(body={"x399":3})');
  for (const strong of [false, true]) {
    const report = analyzeBoundaries(ir, [last], { strong });
    assert.equal(report.status, 'evaluated');
    assert.deepEqual(report.diagnostics, []);
    assert.equal(report.points.length, 3 * 105600);
    assert.equal(report.total, 2 * 105600);
    assert.equal(report.covered, 1);
    assert.equal(report.missing.length, report.total - 1);
    const point = report.points.at(-1);
    assert.equal(point.id, 'App.take263:arg.body.x399@minValue=2:above');
    assert.deepEqual(point.source, at(400));
    assert.deepEqual(point.evidence.map(e => e.alias), ['ack']);
    assert.ok(report.missing.includes('App.take262:arg.body.x399@minValue=2:above'));
    assert.ok(Array.isArray(report.points));
    assert.ok(Array.isArray(report.missing));
    assert.deepEqual(report.points.slice(2046, 2050).map(row => row.id),
      Array.from({ length: 4 }, (_, i) => report.points[2046 + i].id));
    assert.deepEqual([...boundaryPointsByEvidence(report.points, true)].map(row => row.id), [point.id]);
    const lastOperation = [...boundaryPointsForOperation(report.points, 'App.take263')];
    assert.equal(lastOperation.length, 1200);
    assert.equal(lastOperation.at(-1).id, point.id);
  }
});

test('Общий план сохраняет источники каждого поля и аргумента, в том числе в цикле', () => {
  const ir = spec([
    { id: 'Id', kind: 'Scalar', base: 'string', minLength: 2 },
    { id: 'Link', kind: 'Model', properties: [
      { name: 'left', type: 'Id' }, { name: 'right', type: 'Id' },
      { name: 'next', type: 'Link', optional: true },
    ] },
  ], [
    op('App.send', [{ name: 'id', type: 'Id' }, { name: 'item', type: 'Link' }]),
    op('App.take', [{ name: 'other', type: 'Id' }]),
  ]);
  ir.structural = new MultiDirectedGraph();
  ['App.send::parameters.id', 'Link.left', 'Link.right', 'App.take::parameters.other']
    .forEach((id, i) => ir.structural.addNode(id, { source: at(i + 1) }));
  const call = scenario(ir, 'App.send(id="xx",item={"left":"yy","right":"zzz"})');
  const report = analyzeBoundaries(ir, [call]);
  assert.deepEqual(report.points.filter(p => p.position === 'at').map(p =>
    [p.path, p.source.line, p.evidence.length]), [
    ['arg.id', 1, 1], ['arg.item.left', 2, 1], ['arg.item.right', 3, 0], ['arg.other', 4, 0],
  ]);
  assert.equal(report.covered, 3);
});

function layers(count: number, width: number, last: { type: string; minValue?: number }) {
  return Array.from({ length: count }, (_, i) => ({
    id: 'M' + i, kind: 'Model',
    properties: Array.from({ length: width }, (_, j) =>
      ({ name: 'v' + j, ...((i + 1 === count) ? last : { type: 'M' + (i + 1) }) })),
  }));
}

test('Подтверждённый формат без порогов не порождает миллиарды путей, конфликт форматов остаётся', () => {
  const ir = spec([
    ...layers(34, 2, { type: 'Tag' }),
    { id: 'Tag', kind: 'Scalar', base: 'string', pattern: '^A$' },
    { id: 'Other', kind: 'Scalar', base: 'Tag', pattern: '^B$', source: at(4) },
  ], [op('read', [{ name: 'tags', type: 'M0' }, { name: 'bad', type: 'Other' }])]);
  const report = analyzeBoundaries(ir, [], { strong: true });
  assert.equal(report.reason, 'no-boundaries');
  assert.deepEqual(report.diagnostics.map(d => d.code), ['BOUNDARY_EMPTY_DOMAIN']);
  assert.deepEqual(report.diagnostics[0].source, at(4));
  assert.match(report.diagnostics[0].message, /read arg.bad/);
});

test('В отдельном анализе и strong одинаково доступны вложенные модели на 20 уровнях', () => {
  for (const strong of [false, true]) {
    for (const n of [20, 34]) {
      const ir = spec(layers(n, 1, { type: 'int32', minValue: 1 }),
        [op('read', [{ name: 'item', type: 'M0' }])]);
      const report = analyzeBoundaries(ir, [], { strong });
      if (n === 20) {
        assert.deepEqual(report.diagnostics, []);
        assert.equal(report.total, 2);
        assert.equal(report.points[0].path, 'arg.item' + '.v0'.repeat(n));
      } else {
        assert.equal(report.reason, 'limit');
        assert.equal(report.diagnostics[0].code, 'BOUNDARIES_LIMIT');
        assert.match(report.diagnostics[0].message, /read arg.item.*глубина больше 32/);
      }
    }
  }
});

test('Комбинаторный рост ограничивается внутри одной ветви, независимые проверки продолжаются', () => {
  const ir = spec([
    ...layers(10, 9, { type: 'int32', minValue: 0 }),
    { id: 'Request', kind: 'Model', properties: [
      { name: 'huge', type: 'M0' }, { name: 'ok', type: 'int32', minValue: 1 },
    ] },
  ], [
    op('first', [{ name: 'item', type: 'Request' }, { name: 'tag', type: 'string', minLength: 3 }]),
    op('last', [{ name: 'num', type: 'int32', maxValue: 10 }]),
  ]);
  for (const strong of [false, true]) {
    const report = analyzeBoundaries(ir, [], { strong });
    assert.equal(report.reason, 'limit');
    assert.deepEqual(report.diagnostics.map(d => d.code), ['BOUNDARIES_LIMIT']);
    assert.match(report.diagnostics[0].message, /first arg.item.huge.*путей одного параметра/);
    assert.deepEqual(report.points.filter(p => p.position === 'at').map(p => p.path),
      ['arg.item.ok', 'arg.tag', 'arg.num']);
  }
});
