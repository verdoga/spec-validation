import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { analyzeComplexity, analyzeDataFlow, analyzeImpact, analyzeSpec, compileSpec } from '../src/index.mjs';
import { plans } from '../src/mutation-operators.mjs';
import { checkSequences } from '../src/sequence-analysis.mjs';
import { typeIndex } from '../src/trace-types.mjs';
import type { Rule } from '../src/model.mjs';

async function fixture(t: TestContext, source: string) {
  const root = await mkdtemp(join(tmpdir(), 'sequence-analysis-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.tsp'), 'import "@spec-validation/contracts"; using Spec; namespace App;\n' + source);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  return ir;
}

const definitions = `
  enum S { edit, drop, prep, other }
  model Failure { reason:string; }
  model Pending { index:int32; }
  op edit(title:string, version?:int32):string | Failure;
  op drop():void;
  model Edit { key:"edit"; args:edit::parameters; type?:string; reply?:string | Failure; }
  model Drop { key:"drop"; args:drop::parameters; }
  model Log { visits:({ key:"edit"; args:edit::parameters; reply:string | Failure; } | Drop)[]; }
  model Batch { items:(Edit | Drop)[]; }`;

test('объединение команд, Op::parameters, наблюдение, исходы остановки и номера повтора сохраняются в графах', async t => {
  const ir = await fixture(t, definitions + `
    @snapshot(Log)
    @call(S.edit,edit,{sequence:"arg.data.items", key:"edit", stopOn:Failure, pauseOn:Pending, observed:"new.data.visits"})
    @call(S.drop,drop,{sequence:"arg.data.items", key:"drop", pauseOn:Pending, observed:"new.data.visits"})
    @returnFlow(S.edit,string,string,{index:3})
    op run(data:Batch):Pending | string;
    @call(S.other,edit,{forEach:"arg.names", parameter:edit::parameters.title, stopOn:[Failure,string]})
    op each(names:string[]):void;`);
  const graphs = analyzeSpec(ir);
  assert.deepEqual(graphs.diagnostics, []);
  const { data, behavior } = graphs;
  const origin = 'App.run::parameters.data', edit = 'App.run#App.S.edit';
  const edges = data.export().edges.filter(e => e.attributes.kind === 'sequence');
  assert.deepEqual(edges.map(e => [e.source, e.target, e.attributes.key, e.attributes.field]), [
    [origin, 'App.edit::parameters.title', 'edit', 'items.*.args.title'],
    [origin, 'App.edit::parameters.version', 'edit', 'items.*.args.version'],
    [origin, 'App.run#App.S.drop', 'drop', undefined],
  ]);
  assert.ok(data.someEdge(edit, 'App.run::new.data.visits', (_, a) => a.kind === 'observed'));
  assert.deepEqual(behavior.filterEdges((_, a) => a.kind === 'precedes'), []);
  const report = analyzeComplexity(ir, { graphs });
  assert.deepEqual(report, analyzeComplexity(ir));
  assert.equal(report.calls, 3);
  const [first, second, third] = report.sites;
  assert.equal(first.count, undefined);
  assert.equal(first.sequence, 'arg.data.items');
  assert.equal(first.key, 'edit');
  assert.equal(first.stopOn, 'App.Failure');
  assert.equal(second.pauseOn, 'App.Pending');
  assert.equal(second.observed, 'new.data.visits');
  assert.deepEqual(third.stopOn, ['App.Failure', 'string']);
  const changes = [...plans(ir, ['changeCount'])];
  assert.deepEqual(changes[0].after, { sequence: 'arg.data.items', key: 'edit', plus: 1 });
  assert.deepEqual(changes[2].before, { length: 'arg.names', stopOn: ['App.Failure', 'string'] });
  const impact = analyzeImpact(ir, { targets: ['App.Pending', 'App.Failure', origin] });
  assert.deepEqual(impact.diagnostics, []);
  const [pause, stop, plan] = impact.results;
  assert.ok(pause.rules.includes(first.rule) && pause.rules.includes(second.rule));
  assert.ok(stop.rules.includes(first.rule) && stop.rules.includes(third.rule));
  assert.ok(plan.paths.some(p => p.operation === 'App.edit' && p.steps.some(s => s.kind === 'sequence')));
});

test('план различает параметры двух специализаций одной операции', async t => {
  const invalidRows = {
    Crossed: 'Format.note::parameters',
    Wrong: '{payload:string;}',
    Missing: '{destination?:string;}',
    Optional: '{payload?:Card;}',
    Extra: '{payload:Card; copies:int32;}',
  };
  const ir = await fixture(t, `
    enum S { card, note }
    model Card { id:string; }
    model Note { body:string; }
    op Write<T>(payload:T, destination?:string):void;
    interface Format { card is Write<Card>; note is Write<Note>; }
    model CardRow { key:"card"; args:Format.card::parameters; }
    alias NoteArgs = Format.note::parameters;
    model NoteRow { key:"note"; args:NoteArgs; }
    model ExplicitRow { key:"card"; args:{payload:Card;}; }
    @call(S.card,Format.card,{sequence:"arg.rows",key:"card"})
    @call(S.note,Format.note,{sequence:"arg.rows",key:"note"})
    op run(rows:(CardRow|NoteRow|ExplicitRow)[]):void;
    ` + Object.entries(invalidRows).map(([name, args]) => `
    model ${name}Row { key:"card"; args:${args}; }
    @call(S.card,Format.card,{sequence:"arg.rows",key:"card"})
    op reject${name}(rows:${name}Row[]):void;
    `).join(''));
  const { diagnostics, data } = analyzeSpec(ir);
  assert.equal(diagnostics.length, Object.keys(invalidRows).length);
  for (const name of Object.keys(invalidRows)) {
    const owner = 'App.reject' + name;
    const rule = ir.rules.find(r => r.owner === owner)!;
    const diagnostic = diagnostics.find(d => d.owner === owner)!;
    assert.deepEqual([diagnostic.code, diagnostic.rule, diagnostic.source], ['call.sequence', rule.id, rule.source]);
    assert.match(diagnostic.message, /\.args несовместимы с параметрами App\.Format\.card/);
  }
  const targets = data.export().edges.filter(e => e.attributes.kind === 'sequence' &&
    e.source === 'App.run::parameters.rows').map(e => e.target).sort();
  assert.deepEqual(targets, [
    'App.Format.card::parameters.destination', 'App.Format.card::parameters.payload',
    'App.Format.note::parameters.destination', 'App.Format.note::parameters.payload',
  ]);
});

test('план подготовки задаёт порядок ровно один раз, after/on сужает допустимые исходы', async t => {
  const ir = await fixture(t, definitions + `
    op prepare():Batch | Failure;
    @call(S.edit,edit,{sequence:"steps.App.S.prep.result.items",key:"edit",after:S.prep,on:Batch})
    @call(S.drop,drop,{sequence:"steps.App.S.prep.result.items",key:"drop",after:S.prep,on:Batch})
    @call(S.prep,prepare)
    op run():void;`);
  const { diagnostics, data, behavior } = analyzeSpec(ir);
  assert.deepEqual(diagnostics, []);
  const prep = 'App.run#App.S.prep';
  const precedes = behavior.export().edges.filter(e => e.attributes.kind === 'precedes');
  assert.equal(precedes.length, 2);
  assert.ok(precedes.every(e => e.source === prep && e.attributes.on === 'App.Batch'));
  assert.ok(data.hasDirectedEdge('App.prepare::result:App.Batch', prep));
  assert.ok(!data.hasDirectedEdge('App.prepare::result:App.Failure', prep));
  assert.ok(data.hasDirectedEdge(prep, 'App.edit::parameters.title'));
  assert.deepEqual([...plans(ir, ['reverseOrder'])].map(p => p.skip), ['order-conflict', 'order-conflict']);
  delete ir.rules[0].args[2].on;
  assert.deepEqual(analyzeSpec(ir).diagnostics.map(d => d.code), ['call.sequence']);
});

test('каждый исход подготовки допускает только собственные и общие ключи плана', async t => {
  const ir = await fixture(t, `
    enum S { prep, a, b }
    model A { items:{key:"a";args:{}}[]; }
    model B { items:{key:"b";args:{}}[]; }
    op prep():A | B;
    op work():void;
    @call(S.prep,prep)
    @call(S.a,work,{sequence:"steps.App.S.prep.result.items",key:"a",after:S.prep,on:A})
    @call(S.b,work,{sequence:"steps.App.S.prep.result.items",key:"b",after:S.prep,on:B})
    op run():void;`);
  const [, a, b] = ir.rules;
  function check(valid: boolean) {
    const { data, diagnostics } = analyzeSpec(ir);
    const flow = analyzeDataFlow(ir);
    const sources = data.export().edges.filter(e => e.attributes.kind === 'produces');
    assert.deepEqual(diagnostics.map(d => [d.code, d.source?.line]), valid ? [] : [['call.sequence', a.source.line]]);
    assert.deepEqual(flow.diagnostics.map(d => d.code), valid ? [] : ['call.sequence']);
    assert.equal(flow.results.linked, valid ? 2 : 0);
    assert.deepEqual(sources.map(e => [e.attributes.rule, e.source]), valid ? [
      [a.id, 'App.prep::result:App.A'], [b.id, 'App.prep::result:App.B'],
    ] : []);
  }
  check(true);
  a.args[2].on = 'App.B';
  b.args[2].on = 'App.A';
  check(false);
  delete b.args[2].on;
  check(false);
  a.args[2].on = 'App.A';
  check(true);
});

test('несовместимые режимы и неверные исходы указывают на объявление шага', async t => {
  const plan = 'sequence:"arg.list",key:"edit"';
  const each = 'forEach:"arg.names",parameter:edit::parameters.title';
  const cases = [
    ['stopOn:Failure', 'call.stopOn'], ['count:2,stopOn:Failure', 'call.stopOn'],
    [each + ',stopOn:[]', 'call.stopOn'], [plan + ',stopOn:[Failure,Failure]', 'call.stopOn'],
    [plan + ',stopOn:Pending', 'call.stopOn'], [plan + ',stopOn:[Failure,void]', 'call.stopOn'],
    [plan + ',count:1', 'call.sequence'], [plan + ',parameter:edit::parameters.title', 'call.sequence'],
    [plan + ',' + each, 'call.sequence'], [each + ',key:"x"', 'call.sequence'],
    ['pauseOn:Pending', 'call.sequence'], ['observed:"new.data.visits"', 'call.sequence'],
    ['sequence:"arg.list"', 'call.key'], ['sequence:"arg.list",key:" "', 'call.key'],
    ['sequence:"arg.list",key:1', 'call.key'], ['sequence:1,key:"edit"', 'call.sequence'],
    [plan + ',pauseOn:Failure', 'call.pauseOn'], [plan + ',pauseOn:Maybe', 'call.pauseOn'],
    [plan + ',pauseOn:Text', 'call.pauseOn'], [plan + ',observed:"new.data.visits"', 'call.observed'],
  ];
  const ir = await fixture(t, definitions + `
    model Maybe { index?:integer; }
    model Text { index:string; }
    ` + cases.map(([options], i) => '@call(S.edit,edit,{' + options + '})\n' +
      'op bad' + i + '(list:Edit[],names:string[]):Pending | Maybe | Text;').join('\n'));
  const { diagnostics } = analyzeSpec(ir);
  assert.deepEqual(diagnostics.map(d => [d.owner, d.code, d.source?.line]),
    cases.map(([, code], i) => ['App.bad' + i, code, ir.rules[i].source.line]));
});

test('обязательные поля и типы проверяются на каждом варианте в плане и в журнале', async t => {
  const cases = [
    'key?:"edit";args:edit::parameters;', 'key:"bad";args:edit::parameters;', 'key:int32;args:edit::parameters;',
    'key:"edit";args?:edit::parameters;', 'key:string;args:string;', 'key:string;args:{title?:string;};',
    'key:string;args:{title:int32;};', 'key:string;args:{title:string;extra?:int32;};',
    'key:"edit";args:edit::parameters;type:int32;', 'key:"edit";args:edit::parameters;type:"App.Pending";',
    'key:"edit";args:edit::parameters;type:"App.Failure";reply:string;',
    'key:"edit";args:edit::parameters;reply:string | int32;',
  ];
  const ir = await fixture(t, definitions + cases.map((row, i) => `
    model Bad${i} { ${row} }
    @call(S.edit,edit,{sequence:"arg.list",key:"edit"})
    op bad${i}(list:(Edit | Bad${i})[]):void;`).join('') + `
    model Observed { optional:Edit[]; missing:Drop[]; text:string; }
    @snapshot(Observed)
    @call(S.edit,edit,{sequence:"arg.list",key:"edit",observed:"new.data.optional"})
    op optional(list:Edit[]):void;
    @snapshot(Observed)
    @call(S.edit,edit,{sequence:"arg.list",key:"edit",observed:"new.data.missing"})
    op missing(list:Edit[]):void;
    @snapshot(Observed)
    @call(S.edit,edit,{sequence:"arg.list",key:"edit",observed:"new.data.text"})
    op text(list:Edit[]):void;
    @snapshot(Observed)
    @call(S.edit,edit,{sequence:"arg.list",key:"edit",observed:"old.data.optional"})
    op old(list:Edit[]):void;`);
  const { diagnostics } = analyzeSpec(ir);
  assert.deepEqual(diagnostics.map(d => [d.owner, d.code, d.source?.line]),
    ir.rules.filter(r => r.kind === 'call').map((r, i) => [
      r.owner, i < cases.length ? 'call.sequence' : 'call.observed', r.source.line,
    ]));
});

test('условие активации каждого места разрешает только необязательные контейнеры журнала', async t => {
  const ir = await fixture(t, definitions + `
    model Data { workflow?: { transaction?:Log; }; }
    model EditData { workflow?: { transaction?: {
      visits:{key:"edit";args:edit::parameters;reply:string | Failure;}[];
    }; }; }
    model OptionalLog { transaction?:{ visits?:Edit[]; }; }
    model WrongLog { transaction?:{ visits:{key:"edit";args:edit::parameters;reply:int32;}[]; }; }
    model ScalarLog { transaction?:{ visits:string; }; }
    op prepare():Batch;
    const tautology = #{or: #[true,false]};
    const fixedTitles = #["first"];
    @snapshot(Data)
    @call(S.edit,edit,{sequence:"arg.items",key:"edit",observed:"new.data.workflow.transaction.visits",
      when:{path:"arg.enabled"}})
    @call(S.drop,drop,{sequence:"arg.items",key:"drop",observed:"new.data.workflow.transaction.visits"},
      #{path:"arg.enabled"})
    op valid(items:(Edit|Drop)[], enabled:boolean):void;
    @snapshot(Data)
    @call(S.edit,edit,{sequence:"arg.items",key:"edit",observed:"new.data.workflow.transaction.visits",
      when:{path:"arg.enabled"}})
    @call(S.drop,drop,{sequence:"arg.items",key:"drop",observed:"new.data.workflow.transaction.visits"})
    op partlyActive(items:(Edit|Drop)[], enabled:boolean):void;
    @snapshot(Data)
    @call(S.prep,prepare,{count:2})
    @call(S.edit,edit,{sequence:"arg.items",key:"edit",observed:"new.data.workflow.transaction.visits",
      after:S.prep,on:Batch,when:typeof tautology})
    @call(S.drop,drop,{sequence:"arg.items",key:"drop",observed:"new.data.workflow.transaction.visits",
      after:S.prep})
    op always(items:(Edit|Drop)[]):void;
    @snapshot(EditData)
    @call(S.prep,edit,{forEach:typeof fixedTitles,parameter:edit::parameters.title})
    @call(S.edit,edit,{sequence:"arg.items",key:"edit",observed:"new.data.workflow.transaction.visits",after:S.prep})
    op fixedVisit(items:Edit[]):void;
    @snapshot(Data)
    @call(S.edit,edit,{sequence:"arg.items",key:"edit",observed:"new.data.workflow.transaction.visits",after:S.drop})
    @call(S.drop,drop,{sequence:"arg.items",key:"drop",observed:"new.data.workflow.transaction.visits"})
    op samePlan(items:(Edit|Drop)[]):void;
    @snapshot(Data)
    @call(S.edit,edit,{sequence:"arg.items",key:"edit",observed:"new.data.workflow.transaction.missing"},
      #{path:"arg.enabled"})
    op missing(items:Edit[],enabled:boolean):void;
    @snapshot(OptionalLog)
    @call(S.edit,edit,{sequence:"arg.items",key:"edit",observed:"new.data.transaction.visits"},#{path:"arg.enabled"})
    op terminal(items:Edit[],enabled:boolean):void;
    @snapshot(WrongLog)
    @call(S.edit,edit,{sequence:"arg.items",key:"edit",observed:"new.data.transaction.visits"},#{path:"arg.enabled"})
    op wrong(items:Edit[],enabled:boolean):void;
    @snapshot(ScalarLog)
    @call(S.edit,edit,{sequence:"arg.items",key:"edit",observed:"new.data.transaction.visits"},#{path:"arg.enabled"})
    op scalarJournal(items:Edit[],enabled:boolean):void;`);
  const { diagnostics, data } = analyzeSpec(ir);
  const cases = [
    ['partlyActive', 'drop', /new\.data\.workflow.*when.*after.*on/],
    ['always', 'edit', /new\.data\.workflow.*when.*after.*on/],
    ['fixedVisit', 'edit', /new\.data\.workflow.*предшественником/],
    ['samePlan', 'edit', /new\.data\.workflow.*предшественником/],
    ['missing', 'edit', /new\.data\.workflow\.transaction\.missing/],
    ['terminal', 'edit', /обязательный массив журнала new\.data\.transaction\.visits/],
    ['wrong', 'edit', /проверьте type и reply/],
    ['scalarJournal', 'edit', /обязательный путь к массиву/],
  ] as const;
  assert.equal(diagnostics.length, cases.length);
  for (const [owner, site, message] of cases) {
    const rule = ir.rules.find(r => r.owner === 'App.' + owner && r.args[0] === 'App.S.' + site)!;
    const [diagnostic] = diagnostics.filter(d => d.owner === rule.owner);
    assert.deepEqual([diagnostic.code, diagnostic.rule, diagnostic.source], ['call.observed', rule.id, rule.source]);
    assert.match(diagnostic.message, message);
  }
  assert.equal(data.filterEdges((_, edge) => edge.kind === 'observed').length, 2);
});

test('места с общим предшественником проверяют длинную цепочку активации один раз', () => {
  const origin = { file: 'main.tsp', line: 1, column: 1 };
  const call = (name: string, options: object): Rule => ({
    id: name, owner: 'run', kind: 'call', args: [name, 'visit', options], source: origin,
  });
  const length = 7000, count = 200;
  const root = call('S.root', { when: { path: 'arg.enabled' } });
  const chain = Array.from({ length }, (_, i) => call('S.phase' + i,
    { after: i === 0 ? 'S.root' : 'S.phase' + (i - 1) }));
  const actions = Array.from({ length: count }, (_, i) => call('S.visit' + i, {
    sequence: 'arg.actions', key: 'visit' + i, after: chain.at(-1)!.id, observed: 'new.data.log.visits',
  }));
  const rules = [root, ...chain, ...actions], byName = new Map(rules.map(rule => [rule.id, rule]));
  const snapshot: Rule = { id: 'snapshot', owner: 'run', kind: 'snapshot', args: ['Data'], source: origin };
  const index = typeIndex({ types: [
    { id: 'Data', kind: 'Model', properties: [{ name: 'log', type: 'Log', optional: true }] },
    { id: 'Log', kind: 'Model', properties: [{ name: 'visits', type: 'Actions', optional: false }] },
    { id: 'Actions', kind: 'Array', element: 'Action' },
    { id: 'Action', kind: 'Model', properties: [
      { name: 'key', type: 'string', optional: false }, { name: 'args', type: 'Args', optional: false },
    ] },
    { id: 'Args', kind: 'Model', properties: [] },
  ] });
  const ops = new Map([
    ['run', { id: 'run', parameters: [{ name: 'actions', type: 'Actions', optional: false }], returns: ['void'] }],
    ['visit', { id: 'visit', parameters: [], returns: ['void'] }],
  ]);
  const reports: string[] = [];
  let lookups = 0, links = 0;
  checkSequences(rules, { index, ops, snapshot, lookup: name => { lookups++; return byName.get(name); },
    link: () => { links++; }, report: (_, code) => reports.push(code) });
  assert.deepEqual(reports, []);
  assert.equal(links, count);
  assert.equal(lookups, length + count);
});

test('границы группы, источники, порядок и локальные номера проверяются независимо', async t => {
  const ir = await fixture(t, definitions + `
    model Optional { items?:Edit[]; }
    op prepare():Edit[];
    @call(S.edit,edit,{sequence:"arg.a",key:"edit"})
    @call(S.other,edit,{sequence:"arg.b",key:"edit"})
    op separate(a:Edit[],b:Edit[]):void;
    @call(S.edit,edit,{sequence:"arg.a",key:"edit"})
    @call(S.other,edit,{sequence:"arg.a",key:"edit"})
    op duplicate(a:Edit[]):void;
    @call(S.edit,edit,{sequence:"arg.a",key:"edit",pauseOn:Pending})
    @call(S.drop,drop,{sequence:"arg.a",key:"drop"})
    op pause(a:(Edit|Drop)[]):Pending;
    @snapshot(Log)
    @call(S.edit,edit,{sequence:"arg.a",key:"edit",observed:"new.data.visits"})
    @call(S.drop,drop,{sequence:"arg.a",key:"drop"})
    op observed(a:(Edit|Drop)[]):void;
    @call(S.edit,edit,{sequence:"new.data.items",key:"edit"})
    op snapshot():void;
    @call(S.edit,edit,{sequence:"arg.a.items",key:"edit"})
    op optional(a:Optional):void;
    @call(S.edit,edit,{sequence:"steps.App.S.prep.result",key:"edit"})
    @call(S.prep,prepare,{count:2})
    op repeated():void;
    @call(S.edit,edit,{sequence:"steps.App.S.prep.result",key:"edit"})
    @call(S.prep,prepare,{after:S.edit})
    op cycle():void;
    @call(S.edit,edit,{sequence:"steps.App.S.prep.result",key:"edit"})
    @call(S.prep,prepare)
    @parallel(S.edit,S.prep)
    op conflict():void;
    @call(S.edit,edit,{sequence:"arg.a",key:"edit"})
    @returnFlow(S.edit,string,string)
    op ordinal(a:Edit[]):string;`);
  const { diagnostics } = analyzeSpec(ir);
  assert.deepEqual(diagnostics.map(d => [d.owner, d.code]).sort(), [
    ['App.duplicate','call.key'], ['App.pause','call.pauseOn'], ['App.observed','call.observed'],
    ['App.snapshot','call.sequence'], ['App.optional','call.sequence'], ['App.repeated','call.sequence'],
    ['App.cycle','call.cycle'], ['App.conflict','call.parallel'], ['App.ordinal','flow.index'],
  ].sort());
});

test('широкий план с общими подтипами и обратной ссылкой адресует каждый ключ отдельно', t => {
  const count = 3000;
  const ids = Array.from({ length: count }, (_, i) => 'C' + i);
  const param = { name: 'title', type: 'string', optional: false };
  const ir = { types: [
    { id: 'Plan', kind: 'Array', element: 'Entry' },
    { id: 'Entry', kind: 'Union', variants: ['Entry', ...ids] },
    { id: 'Args', kind: 'Model', properties: [param] },
    ...ids.map(id => ({ id, kind: 'Model', properties: [
      { name: 'key', type: JSON.stringify(id) }, { name: 'args', type: 'Args' }] })),
  ], operations: [
    { id: 'run', parameters: [{ name: 'list', type: 'Plan' }], returns: ['void'] },
    { id: 'edit', parameters: [param], returns: ['void'] },
  ], rules: ids.map(id => ({ id, kind: 'call', owner: 'run',
    args: ['S.' + id, 'edit', { sequence: 'arg.list', key: id }] })) };
  const start = performance.now();
  const { data, diagnostics } = analyzeSpec(ir);
  assert.deepEqual(diagnostics, []);
  assert.equal(data.filterEdges((_, a) => a.kind === 'sequence').length, count);
  t.diagnostic(count + ' вариантов за ' + Math.round(performance.now() - start) + ' мс');
  ir.types.at(-1)!.properties[1].type = 'string';
  assert.deepEqual(analyzeSpec(ir).diagnostics.map(d => [d.code, d.rule]), [['call.sequence', ids.at(-1)]]);
});
