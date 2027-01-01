import assert from 'node:assert/strict';
import test from 'node:test';
import { boundaryInputs } from '../src/boundary-types.mjs';
import { BoundaryRecords, missingBoundaries, restoreBoundaryRecords, transferBoundaryRecords } from '../src/boundary-records.mjs';
import { exactOps, parseInteger } from '../src/exact.mjs';
import type { BoundaryPoint, BoundaryReport } from '../src/boundaries.mjs';

test('Передача блоков восстанавливает точки, неопределённые значения и источники подсказок', () => {
  const points = new BoundaryRecords<BoundaryPoint>(true);
  const unsupported = new BoundaryRecords<BoundaryReport['unsupported'][number]>();
  const threshold = exactOps.rational.run(['1/3'], { spend: () => true });
  const value = parseInteger('18446744073709551615');
  const inputs = [{path:'arg.start', measure:'value'}] as const;
  for (let i = 0; i < 10500; i++) {
    const point = {operation:'size', path:'item.😀.' + i, measure:'value', rule:'limit',
      source:undefined, operator:'ge', threshold, id:String(i), position:'at',
      value:i === 10240 ? -0 : value, available:true, evidence:[]};
    if (i === 2047 || i === 2048) boundaryInputs.set(point, [...inputs]);
    points.push(point);
    unsupported.push({operation:'size', reason:'numeric-limit', path:point.path, threshold, value:undefined});
  }
  const all = points.finish();
  const missing = missingBoundaries(all, all.length);
  const packed = transferBoundaryRecords({points:all, missing, unsupported:unsupported.finish()});
  assert.ok(packed);
  const wire = structuredClone({report:packed.report, archives:packed.archives}, {transfer:packed.buffers});
  restoreBoundaryRecords(wire.report, wire.archives);
  const restored = wire.report;
  const fromBoundary = restored.points.slice(2047, 2049);
  assert.deepEqual(fromBoundary.map(p => p.id), ['2047', '2048']);
  assert.deepEqual(fromBoundary.map(p => boundaryInputs.get(p)), [inputs, inputs]);
  assert.equal(fromBoundary[0].threshold.d, 3n);
  assert.equal(fromBoundary[0].value.n, 18446744073709551615n);
  assert.ok(Object.is(restored.points[10240].value, -0));
  assert.deepEqual(restored.missing.slice(8191, 8195), ['8191', '8192', '8193', '8194']);
  assert.equal(restored.unsupported.at(-1).path, 'item.😀.10499');
  assert.ok(Object.hasOwn(restored.unsupported.at(-1), 'value'));
  assert.equal(restored.unsupported.at(-1).threshold.d, 3n);
});
