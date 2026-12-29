import test from 'node:test';
import assert from 'node:assert/strict';
import { parseFeature } from '../src/gherkin.mjs';
import { simulate } from '../src/trace.mjs';
import { assessSensitivity } from '../src/sensitivity.mjs';

const ir = {
  types: [{ id: 'Demo.Phase', kind: 'Enum', members: ['Demo.Phase.Idle', 'Demo.Phase.Open'] }],
  operations: [{ id: 'Demo.open', parameters: [], returns: ['string'] }],
  rules: [
    { id: 'p', kind: 'protocol', owner: 'Demo.Phase', args: ['Demo.Phase.Idle'] },
    { id: 't', kind: 'transition', owner: 'Demo.open', args: ['Demo.Phase.Idle', 'Demo.Phase.Open', 'string'] },
  ],
};

function example(assertion: string, model = ir) {
  const { scenarios, diagnostics } = parseFeature('Feature: access\n  Scenario: read\n' +
    '    When I call Demo.open() as a\n    Then ' + assertion);
  assert.deepEqual(diagnostics, []);
  const { scenario } = simulate(model, scenarios[0]);
  assert.equal(scenario.status, 'passed');
  return scenario;
}

test('наблюдение возвращаемого типа пропускает ошибку назначения, Then state её ловит', () => {
  const copy = structuredClone(ir);
  const blind = example('a is string'), directed = example('state Demo.Phase.Open');
  const missed = assessSensitivity(ir, [blind]);
  assert.equal(missed.survived, 1);
  assert.equal(missed.percent, 0);
  const report = assessSensitivity(ir, [directed]);
  assert.equal(report.status, 'evaluated');
  assert.equal(report.detected, 1);
  assert.equal(report.results[0].scenarios[0].code, 'STATE_MISMATCH');
  assert.equal(report.percent, 100);
  assert.deepEqual(ir, copy);
});

test('нет наблюдений или недостаточно бюджета', () => {
  assert.equal(assessSensitivity({ rules: [], types: [] }).percent, null);
  const noHits = assessSensitivity(ir, []);
  assert.equal(noHits.untested, 1);
  assert.equal(noHits.percent, null);
  const limited = assessSensitivity(ir, [example('a is string'), example('state Demo.Phase.Open')], { budget: 1 });
  assert.equal(limited.untested, 1);
  assert.equal(limited.survived, 0);
  assert.equal(limited.truncated, true);
  assert.equal(limited.status, 'partial');
  assert.equal(limited.percent, 0);
  assert.throws(() => assessSensitivity(ir, [], { budget: -1 }), RangeError);
});

test('смена цели петли и протокол с единственным состоянием', () => {
  const loop = structuredClone(ir);
  loop.rules[1].args[1] = 'Demo.Phase.Idle';
  const self = example('state Demo.Phase.Idle', loop);
  assert.equal(assessSensitivity(loop, [self]).detected, 1);
  loop.types[0].members.pop();
  const report = assessSensitivity(loop, [self]);
  assert.equal(report.results[0].reason, 'no-alternative');
  assert.equal(report.percent, null);
});
