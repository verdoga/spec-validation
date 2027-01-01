import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { analyzeSpec, compileSpec } from '../src/index.mjs';

test('forEach сохраняет только варианты с дискриминатором из списка строк в filter', async t => {
  const root = await mkdtemp(join(tmpdir(), 'spec-iteration-membership-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'test.tsp'), `
    import "@spec-validation/contracts";
    using Spec;
    namespace App;
    enum S { save }
    enum Kind { Renamed: "renamed", Archived: "archived", Imported: "imported" }
    scalar Key extends string;
    scalar ExternalKey extends string;
    model Created { kind: "created"; key: Key; }
    model Renamed { kind: Kind.Renamed; key: Key; }
    model Archived { kind: Kind.Archived; }
    model Imported { kind: Kind.Imported; key: ExternalKey; }
    model Unknown { kind: string; }
    op save(key: Key): void;

    const accepted = #["created", "renamed"];
    const selection = #{filter: #[#{path: "arg.records"}, "row", #{contains: #[accepted, #{path: "row.kind"}]}]};
    const keys = #{reduce: #[selection, #{path: "arg.keys"}, "row", "keys",
      #{flatMap: #[#[#{path: "keys"}, #[#{path: "row.key"}]], #{path: "item"}]}
    ]};
    @call(S.save, save, {forEach: typeof keys, parameter: save::parameters.key})
    op run(records: (Created | Renamed | Archived | Imported)[], keys: Key[],
      mixed: (Created | Renamed | Unknown)[], kind: string, allowed: string[]): void;
  `);
  const ir = await compileSpec({ root, entries: ['test.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);

  const call = ir.rules.find(rule => rule.kind === 'call' && rule.owner === 'App.run')!;
  function check(forEach: unknown, code?: string, missing?: string) {
    const rule = { ...call, args: [call.args[0], call.args[1], { ...call.args[2], forEach }] };
    const { diagnostics } = analyzeSpec({ ...ir, rules: ir.rules.map(current => current === call ? rule : current) });
    assert.deepEqual(diagnostics.map(d => [d.code, d.rule, d.source]), code ? [[code, rule.id, rule.source]] : [],
      JSON.stringify(forEach));
    if (missing) assert.equal(diagnostics[0].message, rule.owner + ' — В forEach недоступен путь ' + missing);
  }

  const path = (path: string) => ({ path });
  const accepted = ['created', 'renamed'];
  const project = (values: unknown, kind = 'row.kind', source = 'arg.records') => ({
    map: [{ filter: [path(source), 'row', { contains: [values, path(kind)] }] }, path('item.key')],
  });
  check(project(accepted));
  check(project({ literal: accepted }));
  check({ let: ['allowed', accepted, project(path('allowed'))] });
  check(project([...accepted, 'archived']), 'call.collection', 'arg.records.0.key');
  check(project([...accepted, 'imported']), 'call.element');
  check(project(accepted, 'arg.kind'), 'call.collection', 'arg.records.0.key');
  check(project(accepted, 'row.kind', 'arg.mixed'), 'call.collection', 'arg.mixed.0.key');
  check(project(path('arg.allowed')), 'call.collection', 'arg.records.0.key');
  for (const values of [[], [...accepted, 7], ['unknown']]) {
    check(project(values), 'call.collection', 'arg.records.0.key');
  }
});
