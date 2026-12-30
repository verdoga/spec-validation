import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runValidation } from '@spec-validation/contracts';

const contracts = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const validator = fileURLToPath(new URL('../../validators/validate.mjs', import.meta.url));
const prelude = 'import "@spec-validation/contracts"; using Spec; namespace Archive;\n';

async function fixture(t: TestContext, content: string) {
  const root = await mkdtemp(join(tmpdir(), 'spec-formalization-matrix-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = (source: string) => writeFile(join(root, 'main.tsp'), prelude + source);
  await write(content);
  return { root, write };
}

test('Удаление состава ответа сохраняет тип, ограничения снимка и запрет вызова', async t => {
  const composition = '@ensures(allTitles)';
  const source = `
    model Observation { revision: int32; pending: string[]; }
    op invalidateIndex(): void;
    const stored = #{and: #[
      #{unchanged: "data.revision"},
      #{eq: #[#{path: "new.data.pending"}, #[]]}
    ]};
    const allTitles = #{eq: #[#{path: "result"}, #{path: "arg.titles"}]};
    @snapshot(Observation)
    @reads(Observation)
    @forbids(invalidateIndex)
    @ensures(stored)
    ${composition}
    op titles(titles: string[]): string[];
  `;
  const { root, write } = await fixture(t, source);
  const options = { root, stage: 'formalization' } as const;
  const before = await runValidation(options);
  assert.equal(before.ok, true, JSON.stringify(before.diagnostics));
  const row = before.formalization.matrix.find(item => item.id === 'Archive.titles');
  assert.equal(row.inputs.parameters[0].name, 'titles');
  assert.equal(row.inputs.requirements.status, 'unknown');
  assert.deepEqual(row.success.types, ['string[]']);
  assert.equal(row.success.composition.status, 'specified');
  const [result] = row.success.composition.evidence;
  assert.deepEqual([result.kind, result.status, result.operator, result.target], ['ensures', 'checkable', 'eq', 'result']);
  assert.equal(result.conditionOrigin.use.line, result.source.line);
  assert.ok(result.conditionOrigin.definition.line < result.source.line);
  const unchanged = row.dataChanges.evidence.find(item => item.operator === 'unchanged');
  const empty = row.dataChanges.evidence.find(item => item.operator === 'empty');
  assert.equal(unchanged.target, 'data.revision');
  assert.equal(empty.target, 'new.data.pending');
  assert.equal(empty.conditionOrigin.definition.file, 'main.tsp');
  const forbid = row.sideEffects.evidence.find(item => item.kind === 'forbids');
  assert.equal(forbid.target, 'Archive.invalidateIndex');
  assert.equal(forbid.status, 'checkable');
  assert.equal(row.sideEffects.evidence.find(item => item.kind === 'reads').status, 'declared');

  const command = (cli: string, args: string[], json: boolean) => {
    const execution = spawnSync(process.execPath, [cli, '--root', root, '--stage', 'formalization',
      ...args, ...(json ? ['--format', 'json'] : [])], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(execution.status, 0, execution.stdout + execution.stderr);
    return execution.stdout;
  };
  for (const [cli, args] of [[contracts, []], [validator, ['--check', 'contracts', '--entry', 'main.tsp']]]) {
    const json = JSON.parse(command(cli, args, true));
    const fullReport = cli === contracts ? json : json.results.find(item => item.id === 'contracts').report;
    assert.deepEqual(fullReport.formalization.matrix, JSON.parse(JSON.stringify(before.formalization.matrix)));
    assert.match(command(cli, args, false), /Archive\.titles.*состав — есть правило.*эффекты — есть правило/);
  }
  const cache = join(root, 'matrix.cache');
  const prepared = await runValidation({ root, prepare: cache });
  assert.equal(prepared.cache?.status, 'created', JSON.stringify(prepared.diagnostics));
  const reused = await runValidation({ ...options, prepared: cache });
  assert.deepEqual(reused.formalization.matrix, before.formalization.matrix);

  await write(source.replace(composition, ''));
  const after = await runValidation(options);
  assert.equal(after.ok, true, JSON.stringify(after.diagnostics));
  assert.equal(after.formalization.operations.covered, before.formalization.operations.covered);
  const shortened = after.formalization.matrix.find(item => item.id === row.id);
  assert.deepEqual(shortened.success.types, row.success.types);
  assert.deepEqual(shortened.success.composition, { status: 'unknown', evidence: [] });
  assert.deepEqual(shortened.dataChanges, row.dataChanges);
  assert.deepEqual(shortened.sideEffects, row.sideEffects);
});

test('Тип отказа, явная ветвь, упоминание результата и отклонённое правило различаются', async t => {
  const { root } = await fixture(t, `
    @error model Missing { key: string; }
    @requires(#{gt: #[#{path: "arg.capacity"}, 0]})
    @ensures(#{\`if\`: #[#{path: "arg.present"},
      #{and: #[#{\`is\`: #[#{path: "result"}, "string"]}, #{eq: #[#{path: "result"}, #{path: "arg.key"}]}]},
      #{\`is\`: #[#{path: "result"}, "Archive.Missing"]}
    ]})
    op lookup(present: boolean, key: string, capacity: int32): string | Missing;
    @ensures(#{or: #[#{eq: #[#{path: "result"}, "yes"]}, #{path: "arg.exempt"}]})
    @ensures(#{\`if\`: #[#{eq: #[1, 2]}, #{eq: #[#{path: "result"}, "no"]}, #{path: "arg.exempt"}]})
    op mention(exempt: boolean): string;
    @ensures(#{eq: #[#{path: "result.bad"}, "yes"]})
    op invalid(): string;
    @reads("index")
    op declaration(): void;
    op byPage(@invariant(#{gt: #[#{path: "self"}, 0]}) page?: int32): void;
  `);
  const report = await runValidation({ root, stage: 'formalization' });
  assert.equal(report.ok, false);
  const operations = new Map(report.formalization.matrix.map(row => [row.id, row]));
  const lookup = operations.get('Archive.lookup');
  assert.equal(lookup.inputs.requirements.status, 'specified');
  assert.deepEqual(lookup.rejections.types, ['Archive.Missing']);
  assert.deepEqual(lookup.success.types, ['string']);
  assert.equal(lookup.success.composition.status, 'conditional');
  assert.equal(lookup.rejections.conditions.status, 'conditional');
  assert.equal(lookup.rejections.conditions.evidence[0].outcome, 'Archive.Missing');
  const mention = operations.get('Archive.mention');
  assert.deepEqual(mention.success.composition, { status: 'unknown', evidence: [] });
  assert.equal(mention.otherRules.length, 2);
  const { composition } = operations.get('Archive.invalid').success;
  assert.equal(composition.status, 'unknown');
  const [rejected] = composition.evidence;
  assert.equal(rejected.status, 'rejected');
  assert.ok(report.diagnostics.some(d => d.code === 'condition.path' && d.rule === rejected.rule &&
    rejected.dependsOn.includes(d.id)));
  assert.equal(operations.get('Archive.declaration').sideEffects.status, 'unknown');
  const byPage = operations.get('Archive.byPage').inputs.requirements;
  assert.equal(byPage.status, 'conditional');
  assert.equal(byPage.evidence[0].target, 'arg.page');
});

test('Дополнение проверки типа связывает условие с отказом, неизвестная ветвь остаётся общей', async t => {
  const { root } = await fixture(t, `
    model Available { label: string; }
    @error model Unavailable { label: string; }
    @error model Locked extends Available {}
    const found = #{\`is\`: #[#{path: "result"}, "Archive.Available"]};
    const valid = #{\`is\`: #[#{path: "result"}, "Archive.Present"]};
    model Present { label: string; }
    const denied = #{eq: #[#{path: "result.label"}, "suspended"]};
    @ensures(#{\`if\`: #[valid, true, denied]})
    op lookup(): Present | Unavailable;
    @ensures(#{implies: #[#{not: valid}, denied]})
    op preview(): Present | Unavailable;
    @ensures(#{\`if\`: #[found, true, denied]})
    op inherited(): Available | Locked;
    @ensures(#{\`if\`: #[#{path: "arg.detailed"}, denied, true]})
    op mixed(detailed: boolean): Present | Unavailable;
  `);
  const report = await runValidation({ root, stage: 'formalization' });
  assert.equal(report.ok, true, JSON.stringify(report.diagnostics));
  const operations = new Map(report.formalization.matrix.map(row => [row.id, row]));
  for (const name of ['lookup', 'preview']) {
    const { success, rejections } = operations.get('Archive.' + name);
    assert.deepEqual(success.composition, { status: 'unknown', evidence: [] });
    assert.equal(rejections.conditions.status, 'conditional');
    assert.equal(rejections.conditions.evidence.length, 1);
    const [witness] = rejections.conditions.evidence;
    assert.deepEqual([witness.outcome, witness.target, witness.conditional], ['Archive.Unavailable', 'result.label', true]);
  }
  for (const name of ['inherited', 'mixed']) {
    const { success, rejections, otherRules } = operations.get('Archive.' + name);
    assert.deepEqual(success.composition, { status: 'unknown', evidence: [] });
    assert.deepEqual(rejections.conditions, { status: 'unknown', evidence: [] });
    assert.equal(otherRules.find(rule => rule.target === 'result.label')?.conditional, true);
  }
});

test('Эффект вызова сохраняет предыдущий шаг и исход, включая false', async t => {
  const root = fileURLToPath(new URL('../examples/releases/', import.meta.url));
  const report = await runValidation({ root, stage: 'formalization' });
  assert.equal(report.ok, true, JSON.stringify(report.diagnostics));
  const publish = report.formalization.matrix.find(row => row.id === 'ReleaseDesk.publish');
  const rollback = publish.sideEffects.evidence.find(item => item.target === 'ReleaseDesk.undo');
  assert.deepEqual([rollback.site, rollback.after, rollback.on, rollback.conditional],
    ['ReleaseDesk.Site.rollback', 'ReleaseDesk.Site.summary', 'ReleaseDesk.Interrupted', true]);

  const fixtureRoot = (await fixture(t, `
    enum Site { inspect, rescan }
    op inspect(): boolean;
    op rescan(): void;
    @call(Site.inspect, inspect)
    @call(Site.rescan, rescan, {after: Site.inspect, on: false})
    op refresh(): void;
  `)).root;
  const checked = await runValidation({ root: fixtureRoot, stage: 'formalization' });
  assert.equal(checked.ok, true, JSON.stringify(checked.diagnostics));
  const refresh = checked.formalization.matrix.find(row => row.id === 'Archive.refresh');
  const rescan = refresh.sideEffects.evidence.find(item => item.target === 'Archive.rescan');
  assert.deepEqual([rescan.after, rescan.on, rescan.conditional], ['Archive.Site.inspect', false, true]);
});
