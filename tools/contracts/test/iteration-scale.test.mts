import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeSpec } from '../src/analysis.mjs';
import { simulate } from '../src/trace.mjs';

test('forEach обходит общие ветви и циклы объединений без рекурсии', t => {
  const layers = 5000;
  const ids = { name: 'ids', type: 'List' };
  const types = [
    { id: 'List', kind: 'Array', element: 'string' },
    { id: 'Batch', kind: 'Model', properties: [ids] },
    { id: 'Entry', kind: 'Union', variants: ['Entry', 'Batch'] },
  ];
  let previous = ['Entry', 'Batch'];
  for (let i = 0; i < layers; i++) {
    const next = ['L' + i, 'R' + i];
    for (const id of next) types.push({ id, kind: 'Union', variants: previous });
    previous = next;
  }
  const ir = { types, operations: [
    { id: 'run', parameters: [{ name: 'data', type: previous[0] }], returns: ['void'] },
    { id: 'save', parameters: [{ name: 'key', type: 'string' }], returns: ['void'] },
  ], rules: [{ id: 'r', owner: 'run', kind: 'call', args: ['S.save', 'save',
    { forEach: 'arg.data.ids', parameter: 'save::parameters.key' }] }] };
  const start = performance.now();
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);
  t.diagnostic(layers + ' уровней за ' + Math.round(performance.now() - start) + ' мс');
  types.push({ id: 'Bad', kind: 'Model', properties: [{ ...ids, optional: true }] });
  types[2].variants.push('Bad');
  assert.deepEqual(analyzeSpec(ir).diagnostics.map(d => d.code), ['call.collection']);
});

test('forEach проверяет общий путь исходов шага одним обходом', () => {
  const outcomes = Array.from({ length: 200 }, (_, i) => 'Loaded' + i);
  const variants = Array.from({ length: 250 }, (_, i) => 'Bundle' + i);
  const types = [
    { id: 'Values', kind: 'Array', element: 'string' },
    { id: 'Shared', kind: 'Union', variants: [...variants, 'Empty'] },
    { id: 'Empty', kind: 'Model', properties: [] },
    { id: 'NoKeys', kind: 'Model', properties: [{ name: 'payload', type: 'Empty' }] },
    ...variants.map(id => ({ id, kind: 'Model', properties: [{ name: 'keys', type: 'Values' }] })),
    ...outcomes.map(id => ({ id, kind: 'Model', properties: [{ name: 'payload', type: 'Shared' }] })),
  ];
  const source = { path: 'steps.S.load.result.payload.keys' };
  const ir = { types, operations: [
    { id: 'run', parameters: [], returns: ['void'] },
    { id: 'load', parameters: [], returns: [...outcomes, 'NoKeys'] },
    { id: 'save', parameters: [{ name: 'key', type: 'string' }], returns: ['void'] },
  ], rules: [
    { id: 'load-site', owner: 'run', kind: 'call', args: ['S.load', 'load', {}] },
    { id: 'save-site', owner: 'run', kind: 'call', args: ['S.save', 'save', {
      forEach: { if: [{ exists: source }, source, []] }, parameter: 'save::parameters.key',
    }] },
  ] };
  const { data, diagnostics } = analyzeSpec(ir);
  assert.deepEqual(diagnostics, []);
  const origins = data.export().edges.filter(edge => edge.attributes.kind === 'produces').map(edge => edge.source);
  assert.deepEqual(origins, outcomes.map(id => 'load::result:' + id));
});

test('тысячи равных результатов сохраняют отдельные источники вплоть до конца трассы', t => {
  const count = 3000;
  const op = (id: string, type: string, parameters: { name: string; type: string }[] = []) => ({ id, returns: [type], parameters });
  const rule = (id: string, kind: string, ...args: unknown[]) => ({ id, kind, owner: 'run', args });
  const ir = { types: [], operations: [op('run', 'void'), op('read', 'string'),
    op('save', 'void', [{ name: 'text', type: 'string' }])], rules: [
    rule('r', 'call', 'S.read', 'read', { count }),
    rule('s', 'call', 'S.save', 'save', { count, after: 'S.read' }),
    rule('f', 'flow', 'S.read', 'string', 'S.save', 'save::parameters.text'),
  ] };
  const steps = [{ action: 'call', op: 'run', alias: 'p', parameters: [], expected: { type: 'void' } }];
  for (let i = 0; i < count; i++) {
    steps.push({ action: 'call', op: 'read', parent: 'p', site: 'S.read', alias: 'r' + i,
      parameters: [], expected: { type: 'string', value: 'A' } });
    steps.push({ action: 'call', op: 'save', parent: 'p', site: 'S.save', alias: 's' + i,
      parameters: [{ name: 'text', ref: 'r' + i }] });
  }
  const start = performance.now();
  const result = simulate(ir, { id: 'long', steps });
  assert.equal(result.scenario.status, 'passed');
  assert.equal(result.scenario.hits.flows.length, count);
  t.diagnostic(steps.length + ' вызовов за ' + Math.round(performance.now() - start) + ' мс');
  steps.at(-1).parameters[0].ref = 'r0';
  assert.equal(simulate(ir, { id: 'broken', steps }).diagnostics[0].code, 'FLOW_ORIGIN');
});

test('вложенные ссылки родитель → ребёнок → родитель обходятся без рекурсии', t => {
  const levels = 2000, steps = [];
  const ir = { types: [], operations: [{ id: 'walk', parameters: [{ name: 'id', type: 'string' },
    { name: 'continue', type: 'boolean' }], returns: ['string'] }], rules: [
    { owner: 'walk', id: 'child', kind: 'call', args: ['S.child', 'walk', { when: { path: 'arg.continue' } }] },
    { owner: 'walk', id: 'send', kind: 'inputFlow', args: ['walk::parameters.id', 'S.child', 'walk::parameters.id'] },
    { owner: 'walk', id: 'receive', kind: 'returnFlow',
      args: ['S.child', 'string', 'string', { when: { path: 'arg.continue' } }] },
  ] };
  for (let i = 0; i < levels; i++) {
    const parent = 'p' + (i - 1), alias = 'p' + i;
    const more = i + 1 < levels;
    const expected = { action: 'result', alias, type: 'string', ...(more ? { ref: 'p' + (i + 1) } : { value: 'A' }) };
    steps.push({ action: 'call', alias, op: 'walk', ...(i && { parent, site: 'S.child' }), expected,
      parameters: [{ name: 'id', ...(i ? { ref: parent + '::arg.id' } : { value: 'A' }) },
        { name: 'continue', value: more }] });
  }
  for (let i = levels - 1; i >= 0; i--) steps.push(steps[i].expected);
  const start = performance.now();
  const result = simulate(ir, { id: 'nested', steps });
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.scenario.hits.flows.length, 2 * (levels - 1));
  t.diagnostic(levels + ' уровней за ' + Math.round(performance.now() - start) + ' мс');
  const inline = steps.slice(0, levels);
  assert.equal(simulate(ir, { id: 'inline', steps: inline }).scenario.status, 'passed');
  steps.at(-1).ref = 'p0';
  assert.equal(simulate(ir, { id: 'cycle', steps }).diagnostics[0].code, 'FLOW_ORIGIN');
});
