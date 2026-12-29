import test from 'node:test';
import assert from 'node:assert/strict';
import { simulate } from '../src/trace.mjs';

test('тысячи протоколов и экземпляров не требуют копирования всех состояний на каждом шаге', t => {
  const count = 5000, keys = 1500;
  const rules = Array.from({ length: count }, (_, n) => ({
    id: 'p' + n, owner: 'Fleet.P' + n, kind: 'protocol',
    args: ['Fleet.P' + n + '.Off', 'int32', { instances: true }],
  }));
  const operations = ['start','stop'].map(id => ({
    id, parameters: [{ name: 'id', type: 'int32' }], returns: ['void'],
  }));
  const steps = [];
  for (const { id } of operations) {
    const on = id === 'start';
    const from = on ? 'Fleet.P0.Off' : 'Fleet.P0.On', to = on ? 'Fleet.P0.On' : 'Fleet.P0.Off';
    rules.push({ id, owner: id, kind: 'transition', args: [from, to, 'void'] },
      { id: 'check' + id, owner: id, kind: 'ensures',
        args: [{ and: [{ entered: to }, { exited: from }, { inState: 'Fleet.P4999.Off' }] }] });
    for (let i = 0; i < keys; i++) steps.push({ action: 'call', op: id, alias: id + i,
      parameters: [{ name: 'id', value: i }], expected: { type: 'void' } });
  }
  const start = performance.now(), memory = process.memoryUsage().heapUsed;
  const result = simulate({ operations, rules, types: [] }, { id: 'long', steps });
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.scenario.hits.transitions.length, keys * 2);
  assert.equal(result.scenario.hits.conditions.length, keys * 2);
  t.diagnostic(count + ' протоколов, ' + keys + ' ключей, ' + steps.length + ' вызовов за ' +
    Math.round(performance.now() - start) + ' мс, изменение занятой кучи ' +
    Math.round((process.memoryUsage().heapUsed - memory) / 1048576) + ' МиБ');
});
