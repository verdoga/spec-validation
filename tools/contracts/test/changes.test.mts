import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { analyzeChanges, expandChanges, type ChangesReport } from '../src/changes.mjs';
import { compileSpec } from '../src/compiler.mjs';
import { normalizeLimits, withComputeLimits } from '../src/compute-limits.mjs';
import type { Spec } from '../src/model.mjs';

const library = `import "@spec-validation/contracts";
using Spec;
namespace Frame;
model Profile { title?: string; note?: string; shown: boolean; }
model Entry { profile?: Profile; locked: boolean; label: string; }
model View { entry: Entry; counter: int32; }
@error model Denied {}
model Sealed extends Denied {}
const before = #{path: "old.data.entry"};
const after = #{path: "new.data.entry"};
const output = #{path: "result"};
const accepted = #{not: #{and: #[
  #{\`is\`: #[output, "object"]}, #{isAssignable: #[output, "Frame.Denied"]}
]}};
const peers = #{
  name: "peerFields", params: #["previous", "current", "skip"],
  body: #{let: #["left", #{filter: #[#{entries: #{path: "previous"}}, "entry",
    #{not: #{contains: #[#{path: "skip"}, #{path: "entry.key"}]}}
  ]}, #{let: #["right", #{filter: #[#{entries: #{path: "current"}}, "entry",
    #{not: #{contains: #[#{path: "skip"}, #{path: "entry.key"}]}}
  ]}, #{and: #[
    #{eq: #[#{count: #{path: "left"}}, #{count: #{path: "right"}}]},
    #{subset: #[#{path: "left"}, #{path: "right"}]}
  ]}]}]}
};
const editAt = #{
  name: "revise", params: #["previous", "current", "remaining", "replacement", "clear"],
  body: #{\`if\`: #[#{eq: #[#{count: #{path: "remaining"}}, 0]},
    #{\`if\`: #[#{path: "clear"}, #{absent: #{path: "current"}},
      #{eq: #[#{path: "replacement"}, #{path: "current"}]}
    ]},
    #{let: #["left", #{\`if\`: #[#{exists: #{path: "previous"}}, #{path: "previous"}, #{literal: #{}}]},
      #{let: #["right", #{\`if\`: #[#{exists: #{path: "current"}}, #{path: "current"}, #{literal: #{}}]},
        #{define: #[peers, #{and: #[
          #{call: #["peerFields", #{path: "left"}, #{path: "right"}, #[#{path: "remaining.0"}]]},
          #{call: #["revise", #{get: #[#{path: "left"}, #{path: "remaining.0"}]},
            #{get: #[#{path: "right"}, #{path: "remaining.0"}]},
            #{slice: #[#{path: "remaining"}, 1, #{count: #{path: "remaining"}}]},
            #{path: "replacement"}, #{path: "clear"}
          ]}
        ]}]}
      ]}
    ]}
  ]}
};`;

async function compile(t: TestContext, source: string): Promise<Spec> {
  const root = await mkdtemp(join(tmpdir(), 'spec-changes-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.tsp'), source);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  return ir;
}

function properties(report: ChangesReport, outcome: string, enabled?: boolean) {
  return Object.fromEntries([...expandChanges(report)].filter(row => row.branch.outcome === outcome &&
    row.branch.guards.find(guard => guard.path === 'arg.enabled')?.value === enabled)
    .map(row => [row.newPath, row.status]));
}

test('Равенство и unchanged защищают именованные поля, а явное новое значение разрешает запись', async t => {
  const ir = await compile(t, library + `
    @snapshot(View)
    @ensures(#{eq: #[#{path: "new.data.entry.profile.title"}, #{path: "arg.title"}]})
    @ensures(#{eq: #[#{path: "new.data.entry.profile.note"}, #{path: "old.data.entry.profile.note"}]})
    @ensures(#{unchanged: "data.counter"})
    op edit(title: string): void;`);
  const report = analyzeChanges(ir);
  assert.equal(report.status, 'evaluated');
  assert.deepEqual(properties(report, 'void'), {
    'new.data.entry.profile.title': 'allowed',
    'new.data.entry.profile.note': 'preserved',
    'new.data.entry.profile.shown': 'unknown',
    'new.data.entry.locked': 'unknown',
    'new.data.entry.label': 'unknown',
    'new.data.counter': 'preserved',
  });
  const note = [...expandChanges(report)].find(row => row.newPath.endsWith('.note'))!;
  assert.equal(note.oldPath, 'old.data.entry.profile.note');
  assert.equal(note.optional, true);
  assert.ok(note.basis.some(basis => basis.origin?.definition.file === 'main.tsp'));
  assert.equal(report.totals.unknown, 3);
  assert.ok(report.diagnostics.some(issue => issue.operation === 'Frame.edit' && issue.path === 'new.data.entry.label'));
});

test('Рекурсивная защита доказывает сохранность соседних полей в выбранной ветви и связывает результат со снимком', async t => {
  const source = library + `
    @snapshot(View)
    @ensures(#{\`if\`: #[accepted, #{eq: #[output, after]}, #{unchanged: "data"}]})
    @ensures(#{implies: #[#{path: "arg.enabled"}, #{and: #[accepted,
      #{define: #[editAt, #{call: #["revise", before, output, #["profile", "title"], #{path: "arg.title"}, false]}]}
    ]}]})
    op edit(title: string, enabled: boolean): Entry | Denied;`;
  const report = analyzeChanges(await compile(t, source));
  assert.deepEqual(properties(report, 'Frame.Entry', true), {
    'new.data.entry.profile.title': 'allowed',
    'new.data.entry.profile.note': 'preserved',
    'new.data.entry.profile.shown': 'preserved',
    'new.data.entry.locked': 'preserved',
    'new.data.entry.label': 'preserved',
    'new.data.counter': 'unknown',
  });
  assert.ok(Object.values(properties(report, 'Frame.Entry', false)).every(value => value === 'unknown'));
  assert.ok(Object.values(properties(report, 'Frame.Denied')).every(value => value === 'preserved'));
  const note = [...expandChanges(report)].find(row => row.newPath.endsWith('.note') && row.branch.guards[0]?.value === true)!;
  assert.ok(new Set(note.basis.map(basis => basis.rule)).size >= 2);

  const withoutCount = source.replace('    #{eq: #[#{count: #{path: "left"}}, #{count: #{path: "right"}}]},\n', '');
  const weak = analyzeChanges(await compile(t, withoutCount));
  assert.equal(properties(weak, 'Frame.Entry', true)['new.data.entry.profile.note'], 'unknown');
  assert.equal(properties(weak, 'Frame.Entry', true)['new.data.entry.profile.title'], 'allowed');
  assert.ok(weak.diagnostics.some(issue => issue.path === 'new.data.entry.profile.note' &&
    (issue.value as { guards: { value: boolean }[] }).guards[0]?.value === true));

  const withoutAlias = source.replace('#{eq: #[output, after]}', 'true');
  const detached = analyzeChanges(await compile(t, withoutAlias));
  assert.equal(properties(detached, 'Frame.Entry', true)['new.data.entry.profile.note'], 'unknown');
  assert.equal(properties(detached, 'Frame.Entry', true)['new.data.entry.profile.title'], 'unknown');
});

test('Ограничение для типа результата активирует защиту только на подходящем старом снимке', async t => {
  const source = library + `
    const locked = #{path: "old.data.entry.locked"};
    const base = #{and: #[
      #{eq: #[locked, #{\`is\`: #[output, "Frame.Sealed"]}]},
      #{\`if\`: #[accepted, #{eq: #[output, after]}, #{unchanged: "data"}]}
    ]};
    @snapshot(View)
    @ensures(base)
    @ensures(#{implies: #[#{not: locked}, #{and: #[accepted,
      #{define: #[editAt, #{call: #["revise", before, output, #["profile", "title"], false, true]}]}
    ]}]})
    op clear(): Entry | Sealed;`;
  const report = analyzeChanges(await compile(t, source));
  assert.equal(report.status, 'evaluated');
  assert.equal(properties(report, 'Frame.Entry')['new.data.entry.profile.title'], 'allowed');
  assert.equal(properties(report, 'Frame.Entry')['new.data.entry.profile.note'], 'preserved');
  assert.ok(Object.values(properties(report, 'Frame.Sealed')).every(value => value === 'preserved'));
  assert.ok([...expandChanges(report)].filter(row => row.branch.outcome === 'Frame.Entry').every(row => row.branch.guards.length === 0));
});

test('Имя предиката и равная мощность не подтверждают сохранность соседнего поля', async t => {
  const source = library.replace(',\n    #{subset: #[#{path: "left"}, #{path: "right"}]}', '') + `
    @snapshot(View)
    @ensures(#{eq: #[output, after]})
    @ensures(#{define: #[editAt, #{call: #["revise", before, output, #["profile", "title"], #{path: "arg.title"}, false]}]})
    op edit(title: string): Entry;`;
  const report = analyzeChanges(await compile(t, source));
  assert.equal(properties(report, 'Frame.Entry')['new.data.entry.profile.title'], 'allowed');
  assert.equal(properties(report, 'Frame.Entry')['new.data.entry.profile.note'], 'unknown');
  assert.equal(properties(report, 'Frame.Entry')['new.data.entry.label'], 'unknown');
});

test('Общий подграф не разворачивается экспоненциально, а исчерпание бюджета видно в отчёте', async t => {
  const ir = await compile(t, library + `
    @snapshot(View) @ensures(#{unchanged: "data"}) op check(): void;
    op plain(): void;`);
  const ensures = ir.rules.find(rule => rule.kind === 'ensures')!;
  let expression: unknown = ensures.args[0];
  for (let level = 0; level < 40; level++) expression = { and: [expression, expression] };
  ensures.args[0] = expression;
  const report = analyzeChanges(ir);
  assert.equal(report.status, 'evaluated');
  assert.ok(report.totals.preserved > 0);
  assert.equal(report.totals.snapshots, 1);
  const partial = withComputeLimits(normalizeLimits({ 'outcome-work': 5 }), () => analyzeChanges(ir));
  assert.equal(partial.status, 'partial');
  assert.equal(partial.totals.preserved, 0);
  assert.ok(partial.diagnostics.some(issue => issue.code === 'changes.limit'));
  assert.equal(analyzeChanges({ ...ir, rules: [] }).status, 'not-evaluated');
});

test('Большой отчёт хранит все поля и ветви без повторения одинаковых выводов', async t => {
  const ir = await compile(t, library + `
    @snapshot(View) op wide(): void;
    @snapshot(View) @ensures(#{unchanged: "data"}) op next(): void;`);
  ir.operations.find(operation => operation.id === 'Frame.wide')!.returns =
    Array.from({ length: 400 }, (_, index) => String(index));
  const report = analyzeChanges(ir);
  assert.equal(report.status, 'evaluated');
  assert.equal(report.mode, 'compact');
  assert.equal(report.totals.fields, 2406);
  assert.equal(report.totals.unknown, 2400);
  assert.equal(report.totals.preserved, 6);
  assert.equal(report.results.find(item => item.operation === 'Frame.wide')?.profiles.length, 1);
  assert.equal([...expandChanges(report, 'Frame.wide')].length, report.totals.unknown);
  const warnings = report.diagnostics.filter(issue => issue.operation === 'Frame.wide' && issue.code === 'changes.unknown');
  assert.equal(warnings.length, 6);
  assert.ok(warnings.every(issue => (issue.value as { branches: number }).branches === 400));
  const next = [...expandChanges(report, 'Frame.next')];
  assert.equal(next.length, 6);
  assert.ok(next.every(row => row.status === 'preserved'));
  assert.ok(JSON.stringify(report).length < JSON.stringify([...expandChanges(report)]).length / 10);
});

test('Атомарность защищает данные только на исходе ошибки и на ветви активной охраны', async t => {
  const ir = await compile(t, library + `
    @snapshot(View)
    @atomic(View, #{path: "arg.enabled"})
    op edit(enabled: boolean): Entry | Denied;
    @snapshot(View)
    @atomic(Profile)
    op other(): Denied;
    @snapshot(View)
    @atomic(View)
    op always(): Denied;`);
  const report = analyzeChanges(ir);
  const edit = [...expandChanges(report, 'Frame.edit')];
  const preserved = edit.filter(row => row.status === 'preserved');
  assert.equal(preserved.length, 6);
  assert.ok(preserved.every(row => row.branch.outcome === 'Frame.Denied' && row.branch.guards[0]?.value === true &&
    row.reason === 'atomic-error' && row.basis.some(basis => basis.rule.includes('@atomic:'))));
  const disabled = edit.filter(row => row.branch.outcome === 'Frame.Denied' && row.branch.guards[0]?.value === false);
  const success = edit.filter(row => row.branch.outcome === 'Frame.Entry');
  const other = [...expandChanges(report, 'Frame.other')];
  const always = [...expandChanges(report, 'Frame.always')];
  for (const rows of [disabled, success, other]) {
    assert.equal(rows.length, 6);
    assert.ok(rows.every(row => row.status === 'unknown'));
  }
  assert.equal(always.length, 6);
  assert.ok(always.every(row => row.reason === 'atomic-error'));

  const compact = analyzeChanges(ir, { compact: true });
  assert.equal(report.mode, 'detailed');
  assert.equal(compact.mode, 'compact');
  assert.deepEqual(compact.totals, report.totals);
  assert.deepEqual(compact.diagnostics, report.diagnostics);
  assert.deepEqual([...expandChanges(JSON.parse(JSON.stringify(compact)))], [...expandChanges(report)]);
  assert.deepEqual([...expandChanges(compact, 'Frame.edit')], edit);
});

test('Значение литерального исхода активирует постусловие, а ошибка защищена атомарностью', async t => {
  const ir = await compile(t, library + `
    @snapshot(View) @atomic(View)
    @ensures(#{implies: #[#{eq: #[output, true]}, #{unchanged: "data"}]})
    op finish(): true | Denied;
    @snapshot(View)
    @ensures(#{implies: #[#{or: #[#{eq: #[output, false]}, #{eq: #[output, "done"]}, #{eq: #[output, 7]}]},
      #{unchanged: "data"}]})
    op literals(): false | "done" | 7;
    @snapshot(View)
    @ensures(#{implies: #[#{eq: #[output, true]}, #{unchanged: "data"}]})
    op undecided(): boolean;`);
  const report = analyzeChanges(ir);
  const finish = [...expandChanges(report, 'Frame.finish')];
  assert.equal(finish.length, 12);
  assert.ok(finish.every(row => row.status === 'preserved' &&
    row.reason === (row.branch.outcome === 'true' ? 'equality' : 'atomic-error')));

  const literals = [...expandChanges(report, 'Frame.literals')];
  assert.deepEqual(new Set(literals.map(row => row.branch.outcome)), new Set(['false', '"done"', '7']));
  assert.ok(literals.every(row => row.status === 'preserved'));

  const undecided = [...expandChanges(report, 'Frame.undecided')];
  assert.equal(undecided.length, 6);
  assert.ok(undecided.every(row => row.status === 'unknown'));
});

test('Равенство данных сохраняет простые поля, а сравнение снимков учитывает смену меток типов', async t => {
  const ir = await compile(t, library + `
    model Empty {}
    model Left extends Empty {}
    model Right extends Empty {}
    model Nested { text: string; }
    model Alternative extends Nested {}
    union Choice { left: Left, right: Right }
    model Slots { slot: Empty; nested: Nested; choices: Choice[]; pick: Choice; texts: string[]; }
    @snapshot(Slots) @ensures(#{eq: #[#{path: "old.data"}, #{path: "new.data"}]})
    op dataOnly(): void;
    @snapshot(Slots) @ensures(#{unchanged: "data"})
    op both(): void;`);
  const report = analyzeChanges(ir);
  assert.deepEqual(Object.fromEntries([...expandChanges(report, 'Frame.dataOnly')].map(row => [row.newPath, row.status])), {
    'new.data.slot': 'unknown', 'new.data.nested': 'unknown', 'new.data.nested.text': 'preserved',
    'new.data.choices': 'unknown', 'new.data.pick': 'unknown', 'new.data.texts': 'preserved',
  });
  const both = [...expandChanges(report, 'Frame.both')];
  assert.equal(both.length, 6);
  assert.ok(both.every(row => row.status === 'preserved'));
});

test('Предикаты changed и unchanged ограничивают только указанный путь и соответствующую ветвь', async t => {
  const ir = await compile(t, library + `
    @snapshot(View)
    @ensures(#{implies: #[#{path: "arg.enabled"}, #{changed: "data.entry"}]})
    @ensures(#{not: #{unchanged: "data.counter"}})
    @ensures(#{not: #{changed: "data.entry.profile.note"}})
    op explicit(enabled: boolean): void;`);
  const report = analyzeChanges(ir);
  const on = properties(report, 'void', true), off = properties(report, 'void', false);
  assert.equal(on['new.data.entry'], 'allowed');
  assert.equal(off['new.data.entry'], undefined);
  for (const branch of [on, off]) {
    assert.equal(branch['new.data.counter'], 'allowed');
    assert.equal(branch['new.data.entry.profile.note'], 'preserved');
    assert.equal(branch['new.data.entry.profile.title'], 'unknown');
    assert.equal(branch['new.data.entry.label'], 'unknown');
  }
  assert.deepEqual([...expandChanges(analyzeChanges(ir, { compact: true }))], [...expandChanges(report)]);
});

test('Неразобранные охраны на пределе ветвей дают analysis-limit', async t => {
  const inputs = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth'];
  const ir = await compile(t, library + `
    @snapshot(View)
    ${inputs.map(name => `@ensures(#{implies: #[#{path: "arg.${name}"}, #{unchanged: "data.counter"}]})`).join('\n')}
    op guarded(${inputs.map(name => name + ': boolean').join(', ')}): void;`);
  const report = analyzeChanges(ir);
  assert.equal(report.status, 'partial');
  const rows = [...expandChanges(report, 'Frame.guarded')];
  assert.ok(rows.some(row => row.reason === 'analysis-limit'));
  assert.ok(report.diagnostics.some(issue => issue.code === 'changes.limit' && issue.operation === 'Frame.guarded'));
  for (const issue of report.diagnostics.filter(issue => issue.code === 'changes.unknown')) {
    const covered = rows.filter(row => row.newPath === issue.path && row.reason === 'no-preservation-proof');
    assert.equal((issue.value as { branches: number }).branches, covered.length);
  }
});

test('При конфликте changed с сохранностью поля или всего снимка изменение остаётся неизвестным', async t => {
  const ir = await compile(t, library + `
    @snapshot(View)
    @ensures(#{changed: "data.counter"})
    @ensures(#{unchanged: "data.counter"})
    op conflictAtField(): void;
    @snapshot(View)
    @ensures(#{unchanged: "data"})
    @ensures(#{changed: "data.counter"})
    op conflictAtRoot(): void;`);
  const report = analyzeChanges(ir);
  const conflicts = [...expandChanges(report)].filter(row => row.newPath === 'new.data.counter');
  assert.equal(conflicts.length, 2);
  assert.ok(conflicts.every(row => row.status === 'unknown'));
});

test('Альтернативы массива, словаря и кортежа могут менять метки одинаковых элементов', async t => {
  const ir = await compile(t, library + `
    model Left {}
    model Right {}
    model Collections {
      rows: Left[] | Right[];
      lookup: Record<Left> | Record<Right>;
      packed: [Left] | [Right];
      nested: Record<Left[] | Right[]>;
      scalars: string[] | int32[];
      fixed: Left[];
    }
    @snapshot(Collections) @ensures(#{eq: #[#{old: "data"}, #{new: "data"}]})
    op dataMatch(): void;
    @snapshot(Collections) @ensures(#{unchanged: "data"})
    op typesMatch(): void;`);
  const report = analyzeChanges(ir);
  const dataMatch = [...expandChanges(report, 'Frame.dataMatch')];
  assert.deepEqual(Object.fromEntries(dataMatch.map(row => [row.newPath, row.status])), {
    'new.data.rows': 'unknown', 'new.data.lookup': 'unknown', 'new.data.packed': 'unknown',
    'new.data.nested': 'unknown', 'new.data.scalars': 'preserved', 'new.data.fixed': 'preserved',
  });
  const typesMatch = [...expandChanges(report, 'Frame.typesMatch')];
  assert.equal(typesMatch.length, 6);
  assert.ok(typesMatch.every(row => row.status === 'preserved'));
});
