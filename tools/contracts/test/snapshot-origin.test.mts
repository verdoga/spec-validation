import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { analyzeSpec, compileSpec, parseFeature, simulate } from '../src/index.mjs';

function archiveContract(operation: string, comparison: 'sameOrigin' | 'eq') {
  return `@snapshot(Ledger)
@call(ArchiveSite.capture, capture)
@call(ArchiveSite.fileReading, fileReading, {after: ArchiveSite.capture, always: true})
@flow(ArchiveSite.capture, Blocked, ArchiveSite.fileReading, fileReading::parameters.failure)
@ensures(#{let: #["captured", #{path: "steps.Survey.ArchiveSite.capture.result"},
  #{let: #["stored", stored, #{let: #["delivered", delivered,
    #{eventually: #{and: #[
      #{eq: #[#{path: "event"}, "Survey.capture"]},
      #{${comparison}: #[result, #{path: "captured"}]},
      #{eq: #[#{path: "new.data"}, #{path: "stored"}]},
      #{eq: #[#{path: "new.data"}, #{path: "delivered"}]}
    ]}}
  ]}]}
]})
op ${operation}(): void;`;
}

const source = `import "@spec-validation/contracts";
using Spec;
namespace Survey;

@error model Blocked { code: "blocked"; detail: string; }
alias Side = "east" | "west";
model Reading { east: Blocked; west: Blocked; returned: Side; }
model Ledger { reading: Reading; }
model Entry { kept: Side; }

op probe(): Blocked;
enum ProbeSite { east, west }
const east = #{path: "steps.Survey.ProbeSite.east.result"};
const west = #{path: "steps.Survey.ProbeSite.west.result"};
const returned = #{path: "new.data.returned"};
const result = #{path: "result"};

@snapshot(Reading)
@call(ProbeSite.east, probe)
@call(ProbeSite.west, probe, {after: ProbeSite.east, always: true})
@ensures(#{and: #[
  #{eq: #[#{path: "new.data.east"}, east]},
  #{eq: #[#{path: "new.data.west"}, west]}
]})
@ensures(#{\`if\`: #[
  #{eq: #[returned, "east"]},
  #{sameOrigin: #[result, east]},
  #{sameOrigin: #[result, west]}
]})
op capture(): Blocked;

@ensures(#{eq: #[#{path: "result.kept"}, #{\`if\`: #[
  #{eq: #[#{path: "arg.reading.returned"}, "east"]}, "west", "east"
]}]})
op fileReading(reading: Reading, failure: Blocked): Entry;

enum ArchiveSite { capture, fileReading }
const delivered = #{path: "steps.Survey.ArchiveSite.fileReading.arg.reading"};
const stored = #{path: "new.data.reading"};

@snapshot(Ledger)
@call(ArchiveSite.capture, capture)
@call(ArchiveSite.fileReading, fileReading, {after: ArchiveSite.capture, always: true})
@flow(ArchiveSite.capture, Blocked, ArchiveSite.fileReading, fileReading::parameters.failure)
@ensures(#{eq: #[stored, delivered]})
op archiveUnchecked(): void;

${archiveContract('archive', 'sameOrigin')}

${archiveContract('archiveByValue', 'eq')}
`;

type Side = 'east' | 'west';
const failure = { code: 'blocked', detail: 'ice' };
const reading = (returned: Side) => ({ east: failure, west: failure, returned });
const ledger = (returned: Side) => ({ reading: reading(returned) });

interface Replay {
  operation?: 'archive' | 'archiveUnchecked' | 'archiveByValue';
  captured?: Side;
  stored?: Side;
  delivered?: Side;
  selectedProbe?: Side;
  deliveredFrom?: 'scan' | Side;
  repeatCapture?: boolean;
}

function feature(label: string, {
  operation = 'archive', captured = 'west', stored = captured, delivered = captured,
  selectedProbe = captured, deliveredFrom = 'scan', repeatCapture = false,
}: Replay) {
  const repeated = repeatCapture ? `    Given snapshot before scan2 = ${JSON.stringify(reading(captured))}
    When I call Survey.capture() as scan2
    And I call Survey.probe() as east2 at scan2.Survey.ProbeSite.east
    Then east2 is Survey.Blocked = ${JSON.stringify(failure)}
    When I call Survey.probe() as west2 at scan2.Survey.ProbeSite.west
    Then west2 is Survey.Blocked = ${JSON.stringify(failure)}
    And scan2 is Survey.Blocked = $east2
    And snapshot after scan2 = ${JSON.stringify(reading('east'))}
` : '';
  return parseFeature(`Feature: A record of two probes
  Scenario: ${label}
    Given snapshot before job = ${JSON.stringify(ledger('west'))}
    When I call Survey.${operation}() as job
    Given snapshot before scan = ${JSON.stringify(reading('west'))}
    When I call Survey.capture() as scan at job.Survey.ArchiveSite.capture
    And I call Survey.probe() as east at scan.Survey.ProbeSite.east
    Then east is Survey.Blocked = ${JSON.stringify(failure)}
    When I call Survey.probe() as west at scan.Survey.ProbeSite.west
    Then west is Survey.Blocked = ${JSON.stringify(failure)}
    And scan is Survey.Blocked = $${selectedProbe}
    And snapshot after scan = ${JSON.stringify(reading(captured))}
    When I call Survey.fileReading(reading=${JSON.stringify(reading(delivered))}, failure=$${deliveredFrom}) as entry at job.Survey.ArchiveSite.fileReading
    Then entry is Survey.Entry = ${JSON.stringify({ kept: delivered === 'east' ? 'west' : 'east' })}
    And job is void
    And snapshot after job = ${JSON.stringify(ledger(stored))}
${repeated}`);
}

test('равные отказы требуют связи копий с наблюдаемым источником результата', async t => {
  const root = await mkdtemp(join(tmpdir(), 'spec-snapshot-origin-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.tsp'), source);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);

  function replay(label: string, options: Replay = {}, expected?: readonly [string, string, string]) {
    const parsed = feature(label, options);
    assert.deepEqual(parsed.diagnostics, [], label);
    assert.equal(parsed.scenarios.length, 1, label);
    const { scenario, diagnostics } = simulate(ir, parsed.scenarios[0]);
    assert.equal(scenario.status, expected ? 'invalid' : 'passed', JSON.stringify({ label, diagnostics }));
    assert.deepEqual(diagnostics.map(diagnostic => {
      const rule = ir.rules.find(candidate => candidate.id === diagnostic.rule);
      return [diagnostic.code, rule?.owner, rule?.kind];
    }), expected ? [expected] : [], label);
  }

  replay('записан западный отказ');
  replay('записан восточный отказ', { captured: 'east' });

  const switchedCopies = { stored: 'east', delivered: 'east' } as const;
  replay('проверка равенства копий принимает согласованную подмену', {
    ...switchedCopies, operation: 'archiveUnchecked',
  });
  replay('проверка равенства копий замечает одиночную подмену', {
    stored: 'east', operation: 'archiveUnchecked',
  }, ['POSTCONDITION_FAILED', 'Survey.archiveUnchecked', 'ensures']);
  const archivePostcondition = ['POSTCONDITION_FAILED', 'Survey.archive', 'ensures'] as const;
  replay('привязка к снимку замечает подмену в журнале', { stored: 'east' }, archivePostcondition);
  replay('привязка к снимку замечает подмену у получателя', { delivered: 'east' }, archivePostcondition);
  replay('привязка к снимку замечает согласованную подмену', switchedCopies, archivePostcondition);

  const repeatedCapture = { ...switchedCopies, repeatCapture: true };
  replay('сравнение значений допускает совпадение с другим вызовом', {
    ...repeatedCapture, operation: 'archiveByValue',
  });
  replay('сравнение происхождения отклоняет совпадение с другим вызовом',
    repeatedCapture, archivePostcondition);
  replay('содержимое отказа совпадает, но снимок назвал другой шаг', { selectedProbe: 'east' },
    ['POSTCONDITION_FAILED', 'Survey.capture', 'ensures']);
  replay('получатель получил равный отказ из другого шага', { deliveredFrom: 'east' },
    ['FLOW_ORIGIN', 'Survey.archive', 'flow']);
});
