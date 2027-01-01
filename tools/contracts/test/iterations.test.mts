import type { Rule, Spec } from '../src/index.mjs';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { analyzeImpact, analyzeSpec, assessMutations, compileSpec, parseFeature, simulate } from '../src/index.mjs';

async function fixture(t: TestContext, spec: string, expected?: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), 'spec-iterations-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'test.tsp'), 'import "@spec-validation/contracts"; using Spec; namespace App;\n' + spec);
  const ir = await compileSpec({ root, entries: ['test.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  const { diagnostics } = analyzeSpec(ir);
  if (!expected) assert.deepEqual(diagnostics, []);
  else {
    const owners = new Map(ir.rules.map(rule => [rule.id, rule.owner]));
    assert.deepEqual(diagnostics.map(d => [owners.get(d.rule), d.code]).sort(), Object.entries(expected).sort());
  }
  return ir;
}

function run(ir: Spec, body: string, code?: string) {
  const feature = parseFeature('Feature: Calls\nScenario: Series\n' + body + '\nThen p is void');
  assert.deepEqual(feature.diagnostics, []);
  const result = simulate(ir, feature.scenarios[0]);
  assert.deepEqual(result.diagnostics.map(d => d.code), code ? [code] : [], JSON.stringify(result.diagnostics));
  if (!code) assert.equal(result.scenario.status, 'passed');
  return result;
}

test('повтор после чтения требует свой результат, хотя оба значения совпадают', async t => {
  const ir = await fixture(t, `
    enum S { read, save }
    model Row { key: string; }
    op read(): Row;
    op save(key:string):void;
    @call(S.read, read, {count:2})
    @call(S.save, save, {count:2, after:S.read})
    @flow(S.read, Row, S.save, save::parameters.key, {field:"key"})
    op run():void;`);
  const start = 'When I call App.run() as p';
  const read = (n: number) => 'When I call App.read() as r' + n + ' at p.App.S.read\nThen r' + n + ' is App.Row = {"key":"A"}';
  const save = (n: number) => 'When I call App.save(key=$r' + n + '.key) as s' + n + ' at p.App.S.save';
  const body = [start, read(1), read(2), save(1), save(2)].join('\n');
  const { graph, scenario } = run(ir, body);
  const edges = graph.filterEdges((_, a) => a.site === 'App.S.save');
  assert.deepEqual(edges.map(e => graph.getEdgeAttribute(e, 'iteration')), [0, 1]);
  assert.equal(scenario.hits.flows.length, 2);
  run(ir, body.replace('$r2.key', '$r1.key'), 'FLOW_ORIGIN');
  run(ir, body.replace('$r1.key', '$r2.key'), 'FLOW_ORIGIN');
  run(ir, [start, read(1), save(1), save(2).replace('$r2', '$r1'), read(2)].join('\n'), 'CALL_ORDER');
});

test('преобразование связывает обе пары псевдонимов', async t => {
  const ir = await fixture(t, `
    enum S { read, parse, save }
    op read():string;
    op parse(text:string):int32;
    op save(n:int32):void;
    @call(S.read,read,{count:2})
    @call(S.parse,parse,{count:2,after:S.read})
    @call(S.save,save,{count:2,after:S.parse})
    @derive(S.read,string,S.save,save::parameters.n,parse)
    op run():void;`);
  const body = `When I call App.run() as p
    When I call App.read() as a at p.App.S.read
    Then a is string = "1"
    When I call App.read() as b at p.App.S.read
    Then b is string = "1"
    When I call App.parse(text=$a) as x at p.App.S.parse
    Then x is int32 = 1
    When I call App.parse(text=$b) as y at p.App.S.parse
    Then y is int32 = 1
    When I call App.save(n=$x) as c at p.App.S.save
    When I call App.save(n=$y) as d at p.App.S.save`;
  run(ir, body);
  run(ir, body.replace('text=$b', 'text=$a'), 'FLOW_ORIGIN');
  run(ir, body.replace('n=$y', 'n=$x'), 'FLOW_ORIGIN');
});

test('on оставляет нужные позиции исходного массива даже при чередовании исходов', async t => {
  const ir = await fixture(t, `
    enum S { read, save }
    @requires(#{eq: #[#{path:"iteration.index"}, #{path:"arg.i"}]})
    op read(i:int32):string | false;
    op save(i:int32, key:string):void;
    @call(S.read, read, {forEach:"arg.ids", parameter:read::parameters.i})
    @call(S.save, save, {forEach:"arg.ids", parameter:save::parameters.i, after:S.read, on:string})
    @flow(S.read,string,S.save,save::parameters.key)
    @ensures(#{and: #[
      #{eq: #[#{path:"history.App.S.read.0.type"}, "false"]},
      #{eq: #[#{path:"history.App.S.read.1.arg.i"}, 1]},
      #{eq: #[#{path:"history.App.S.read.1.result"}, "A"]},
      #{eq: #[#{path:"steps.App.S.read.arg.i"}, 3]},
      #{sameOrigin: #[#{path:"history.App.S.read.1.result"}, #{path:"history.App.S.save.0.arg.key"}]}
    ]})
    op run(ids:int32[]):void;`);
  const body = `When I call App.run(ids=[0,1,2,3]) as p
    When I call App.read(i=0) as a at p.App.S.read
    Then a is false
    When I call App.read(i=1) as b at p.App.S.read
    Then b is string = "A"
    When I call App.read(i=2) as c at p.App.S.read
    Then c is false
    When I call App.read(i=3) as d at p.App.S.read
    Then d is string = "A"
    When I call App.save(i=1,key=$b) as x at p.App.S.save
    When I call App.save(i=3,key=$d) as y at p.App.S.save`;
  run(ir, body);
  run(ir, body.replace('key=$d', 'key=$b'), 'FLOW_ORIGIN');
  run(ir, body.replace('i=3,key', 'i=2,key'), 'CALL_ELEMENT');
  run(ir, body.replace('read(i=2)', 'read(i=3)'), 'PRECONDITION_FAILED');
  const early = body.split('\n');
  const [first, second] = early.splice(9);
  early.splice(7, 0, first, second.replace('key=$d', 'key=$b'));
  run(ir, early.join('\n'), 'CALL_ORDER');
});

test('для forEach берём отфильтрованные вложенные массивы результата по выбранному исходу', async t => {
  const ir = await fixture(t, `
    enum S { load, save }
    model Group { active:boolean; items:string[]; }
    model Batch { groups:Group[]; }
    op load():Batch | false;
    op save(key:string):void;
    @call(S.load,load)
    @call(S.save,save, {after:S.load, on:Batch,
      forEach:{flatMap:[{filter:[{path:"steps.App.S.load.result.groups"},{path:"item.active"}]},
                        {path:"item.items"}]}, parameter:save::parameters.key})
    op run():void;`);
  const start = 'When I call App.run() as p';
  const load = 'When I call App.load() as x at p.App.S.load';
  const groups = 'Then x is App.Batch = {"groups":[{"active":false,"items":["Z"]},{"active":true,"items":["A"]}]}';
  const save = 'When I call App.save(key="A") as a at p.App.S.save';
  const body = [start, load, groups, save].join('\n');
  const { scenario } = run(ir, body);
  run(ir, body.replace('key="A"', 'key="Z"'), 'CALL_ELEMENT');
  run(ir, [start, save, load, groups].join('\n'), 'CALL_ORDER');
  run(ir, [start, load, 'Then x is App.Batch'].join('\n'), 'CONDITION_UNKNOWN');
  run(ir, [start, load, 'Then x is false'].join('\n'));
  const impact = analyzeImpact(ir, { targets: ['App.load'] });
  assert.ok(impact.operations.includes('App.save'));
  const score = assessMutations(ir, [scenario], { kinds: ['reverseOrder'] });
  assert.equal(score.results[0].reason, 'order-conflict');
});

test('история повторов и декартово произведение дают типизированные кортежи', async t => {
  const ir = await fixture(t, `
    enum S { read, save }
    op read():string;
    op save(pair:[string, int32]):void;
    @call(S.read,read,{count:2})
    @call(S.save,save,{forEach:{cartesian:[
      {map:[{path:"history.App.S.read"},{path:"item.result"}]},{path:"arg.ids"}]},
      parameter:save::parameters.pair})
    op run(ids:int32[]):void;`);
  const body = `When I call App.run(ids=[2,3]) as p
    When I call App.read() as a at p.App.S.read
    Then a is string = "A"
    When I call App.read() as b at p.App.S.read
    Then b is string = "B"
    When I call App.save(pair=["A",2]) as x at p.App.S.save
    When I call App.save(pair=["A",3]) as y at p.App.S.save
    When I call App.save(pair=["B",2]) as z at p.App.S.save
    When I call App.save(pair=["B",3]) as w at p.App.S.save`;
  run(ir, body);
  run(ir, body.replace('["B",3]', '["A",3]'), 'CALL_ELEMENT');
  const lines = body.split('\n');
  lines.splice(3, 0, lines.splice(5, 1)[0]);
  run(ir, lines.join('\n'), 'CALL_ORDER');
});

test('статическая проверка пути, исхода, порядка, типа элементов и опечаток', async t => {
  const ir = await fixture(t, `
    enum S { read, save }
    model Batch { items:string[]; optional?:string[]; ids:int32[]; }
    op read():Batch;
    op save(text:string):void;
    @call(S.read,read)
    @call(S.save,save,{forEach:"steps.App.S.read.result.items",parameter:save::parameters.text})
    op run(rows:Batch[]):void;`);
  const read = ir.rules.find(r => r.args[0] === 'App.S.read');
  const save = ir.rules.find(r => r.args[0] === 'App.S.save');
  const check = (rules: Rule[], code: string) => assert.deepEqual(analyzeSpec({ ...ir, rules }).diagnostics.map(d => d.code), [code]);
  const change = (r: Rule, options: Record<string, unknown>) => ({ ...r, args: [...r.args.slice(0, 2), { ...r.args[2], ...options }] });
  const result = 'steps.App.S.read.result.';
  const group = { path: 'arg.rows' };
  const path = (name: string) => ({ path: name });
  for (const forEach of [result + 'missing', result + 'optional', 'steps.App.S.read.arg.items',
    'steps.App.S.other.result.items', 'arg.bad', 'arg.rows.0.ids.0', 'result', 'new.state',
    { flatMap: [group, path('item.optional')] }, { filter: [group, path('item.unknown')] },
    { filter: [group, path('item.items')] }, { map: [group, path('vars.future')] }]) {
    check([read, change(save, { forEach })], 'call.collection');
  }
  for (const forEach of [result + 'ids', { flatMap: [group, path('item.ids')] },
    { filter: [path(result + 'ids'), true] }, { cartesian: [path(result + 'ids')] }]) {
    check([read, change(save, { forEach })], 'call.element');
  }
  check([change(read, { count: 2 }), save], 'call.collection');
  check([change(read, { after: 'App.S.save' }), save], 'call.cycle');
  for (const name of ['history.App.S.unknown.0.type', 'history.App.S.read.key', 'history.App.S.read.-1.result',
    'history.App.S.read.0.result.missing', 'iteration.number', 'iteration.index.missing', 'self.name']) {
    check([read, save, { id: 'check', owner: 'App.run', kind: 'ensures', args: [{ exists: path(name) }] }],
      'condition.path');
  }
  const body = `When I call App.run(rows=[]) as p
    When I call App.read() as a at p.App.S.read
    Then a is App.Batch = {"items":["A"],"ids":[]}
    When I call App.save(text="A") as b at p.App.S.save`;
  run(ir, body);
  run(ir, body.replace('text="A"', 'text="B"'), 'CALL_ELEMENT');
});

test('снимок vars не видит текущих и будущих вызовов, но сохраняет происхождение доступных', async t => {
  const ir = await fixture(t, `
    op read():string;
    @requires(#{and: #[
      #{absent: #{path:"vars.later"}}, #{absent: #{path:"vars.p"}},
      #{sameOrigin: #[#{path:"vars.a"}, #{path:"arg.value"}]},
      #{eq: #[#{keys: #{path:"vars"}}, #["a"]]}
    ]})
    op run(value:string):void;`);
  const body = `When I call App.read() as a
    Then a is string = "A"
    When I call App.run(value=$a) as p
    When I call App.read() as later
    Then later is string = "A"`;
  run(ir, body);
  run(ir, body.replace('value=$a', 'value="A"'), 'CONDITION_UNKNOWN');
});

test('forEach различает подтипы с одинаковыми полями и на вложенном уровне', async t => {
  const ir = await fixture(t, `
    model Base { id:int32; }
    model A extends Base {}
    model B extends Base {}
    model Group { values:Base[]; }
    enum S { read, save }
    op read(item:Base):void;
    op save(item:Group):void;
    @call(S.read,read,{forEach:"arg.rows",parameter:read::parameters.item})
    @call(S.save,save,{forEach:"arg.groups",parameter:save::parameters.item})
    op run(rows:Base[], groups:Group[]):void;`);
  const row = '{"$type":"App.A","id":1}', group = '{"values":[' + row + ']}';
  const body = 'When I call App.run(rows=[' + row + '],groups=[' + group + ']) as p\n' +
    'And I call App.read(item=' + row + ') as a at p.App.S.read\n' +
    'And I call App.save(item=' + group + ') as b at p.App.S.save';
  run(ir, body);
  for (const value of [row, group]) {
    run(ir, body.replace('item=' + value, 'item=' + value.replace('App.A', 'App.B')), 'CALL_ELEMENT');
  }
});

test('forEach проверяет обязательный путь и тип элемента во всех вариантах объединения', async t => {
  const ir = await fixture(t, `
    enum S { save }
    op save(id:string):void;
    model Batch { ids:string[]; }
    model Tagged { ids:("x" | "y")[]; tag:int32; }
    union Group { Batch, Tagged }
    model Packet { group:Group; }
    @call(S.save,save,{forEach:"arg.value.ids",parameter:save::parameters.id})
    op run(value:Batch | Tagged):void;
    @call(S.save,save,{forEach:"arg.packet.group.ids",parameter:save::parameters.id})
    op nested(packet:Packet):void;
    @call(S.save,save,{forEach:{flatMap:[{path:"arg.groups"},{path:"item.ids"}]},parameter:save::parameters.id})
    op flatten(groups:Group[]):void;`);
  const child = 'And I call App.save(id="x") as a at p.App.S.save';
  for (const call of ['run(value={"ids":["x"]})', 'run(value={"ids":["x"],"tag":1})',
    'nested(packet={"group":{"ids":["x"],"tag":1}})', 'flatten(groups=[{"ids":[]},{"ids":["x"],"tag":2}])']) {
    const body = 'When I call App.' + call + ' as p\n' + child;
    run(ir, body);
    run(ir, body.replace('id="x"', 'id="y"'), 'CALL_ELEMENT');
  }
  const result = run(ir, 'When I call App.run(value={"ids":[]}) as p');
  assert.deepEqual(result.scenario.hits.calls, []);
  assert.ok(analyzeImpact(ir, { targets: ['App.Tagged.ids'] }).operations.includes('App.save'));

  const call = '@call(S.save,save,{forEach:"arg.value.ids",parameter:save::parameters.id})';
  await fixture(t, `
    enum S { save }
    op save(id:string):void;
    model Batch { ids:string[]; }
    model Missing { other:string[]; }
    model Optional { ids?:string[]; }
    model Scalar { ids:string; }
    model Wrong { ids:int32[]; }
    model Lists { ids:string[] | int32[]; }
    model Mixed { ids:(string | int32)[]; }
    ${call} op absent(value:Batch | Missing):void;
    ${call} op optional(value:Batch | Optional):void;
    ${call} op scalarBranch(value:Scalar | Batch):void;
    ${call} op wrong(value:Wrong | Batch):void;
    ${call} op lists(value:Lists):void;
    ${call} op mixed(value:Mixed):void;`, {
    'App.absent': 'call.collection', 'App.optional': 'call.collection', 'App.scalarBranch': 'call.collection',
    'App.wrong': 'call.element', 'App.lists': 'call.element', 'App.mixed': 'call.element',
  });
});

test('forEach уточняет вариант объединения в обеих ветвях if через let и обход элементов', async t => {
  const ir = await fixture(t, `
    enum S { save }
    model Answer { id:string; rank:int32; }
    model Step { task:Answer; }
    union Content {
      direct: { mode:"direct", answers:Answer[] },
      steps: { mode:"steps", steps:Step[] },
    }
    model Submission { content:Content; }
    op save(id:string):void;
    const mode = #{eq: #[#{literal:"direct"}, #{path:"kind"}]};
    const direct = #{map: #[#{path:"arg.submission.content.answers"}, #{path:"item.id"}]};
    const steps = #{map: #[#{path:"content.steps"}, #{path:"item.task.id"}]};
    const byMode = #{let: #["content", #{path:"arg.submission.content"},
      #{let: #["kind", #{path:"content.mode"}, #{\`if\`: #[mode, direct, steps]}]}]};
    const byItem = #{flatMap: #[#{path:"arg.submissions"}, "row",
      #{let: #["selected", #{\`if\`: #[#{eq: #[#{path:"row.content.mode"}, "direct"]},
        #{path:"row.content.answers"}, #[]]},
        #{map: #[#{path:"selected"}, "answer", #{path:"answer.id"}]}]}]};
    @call(S.save,save,{forEach:typeof byMode,parameter:save::parameters.id})
    op run(submission:Submission, other:Submission):void;
    @call(S.save,save,{forEach:typeof byItem,parameter:save::parameters.id})
    op scan(submissions:Submission[]):void;
    const directOnly = #{\`if\`: #[#{eq: #[#{path:"arg.submission.content.mode"}, "direct"]}, direct, #[]]};
    @call(S.save,save,{forEach:typeof directOnly,parameter:save::parameters.id})
    op scanDirect(submission:Submission):void;`);
  const direct = '{"content":{"mode":"direct","answers":[{"id":"a","rank":1},{"id":"b","rank":2}]}}';
  const steps = '{"content":{"mode":"steps","steps":[{"task":{"id":"a","rank":1}},{"task":{"id":"b","rank":2}}]}}';
  const calls = ['a', 'b'].map(id => `And I call App.save(id="${id}") as ${id} at p.App.S.save`).join('\n');
  for (const start of [`App.run(submission=${direct},other=${steps})`, `App.run(submission=${steps},other=${direct})`,
    `App.scan(submissions=[${steps},${direct}])`, `App.scanDirect(submission=${direct})`]) {
    const body = `When I call ${start} as p\n${calls}`;
    const { graph } = run(ir, body);
    assert.deepEqual(graph.filterEdges((_, edge) => edge.site === 'App.S.save')
      .map(edge => graph.getEdgeAttribute(edge, 'iteration')), [0, 1]);
    run(ir, body.replace('id="a"', 'id="b"'), 'CALL_ELEMENT');
  }
  run(ir, `When I call App.scanDirect(submission=${steps}) as p`);
  assert.ok(analyzeImpact(ir, { targets: ['App.run::parameters.submission'] }).operations.includes('App.save'));

  const path = (value: string) => ({ path: value });
  const runRule = ir.rules.find(r => r.kind === 'call' && r.owner === 'App.run')!;
  const [, , branch] = runRule.args[2].forEach.let[2].let;
  const [mode, yes, no] = branch.if;
  const original = branch.if;
  const check = (changed: unknown[], code: string, address?: string) => {
    branch.if = changed;
    const { diagnostics } = analyzeSpec(ir);
    assert.deepEqual(diagnostics.map(d => [d.code, d.rule, d.source]), [[code, runRule.id, runRule.source]]);
    if (address) assert.match(diagnostics[0].message, new RegExp(address));
  };
  check([mode, no, yes], 'call.collection', 'content.steps');
  check([true, yes, no], 'call.collection', 'content.answers');
  check([{ eq: [path('arg.other.content.mode'), 'direct'] }, yes, no], 'call.collection', 'content.answers');
  check([mode, { map: [yes.map[0], path('item')] }, no], 'call.element');
  branch.if = original;

  const directRule = ir.rules.find(r => r.kind === 'call' && r.owner === 'App.scanDirect')!;
  const directOptions = directRule.args[2], expression = directOptions.forEach;
  const [directMode, directMap, empty] = expression.if;
  directOptions.forEach = { if: [directMode, { map: [directMap.map[0], path('item.rank')] }, empty] };
  assert.deepEqual(analyzeSpec(ir).diagnostics.map(d => [d.code, d.rule]), [['call.element', directRule.id]]);
  directOptions.forEach = expression;

  const scanRule = ir.rules.find(r => r.kind === 'call' && r.owner === 'App.scan')!;
  scanRule.args[2].forEach.flatMap[2].let[1].if[1] = {
    flatMap: [path('arg.submissions'), 'row', path('row.content.answers')],
  };
  const { diagnostics } = analyzeSpec(ir);
  assert.deepEqual(diagnostics.map(d => [d.code, d.rule, d.source]), [['call.collection', scanRule.id, scanRule.source]]);
  assert.match(diagnostics[0].message, /answers/);
});

test('forEach сохраняет проверку объявленных путей в исключённой ветви дискриминатора', async t => {
  const ir = await fixture(t, `
    enum S { save }
    model Fixed { mode:"fixed"; ids:string[]; }
    model Other { mode:"other"; ids:string[]; }
    op save(id:string):void;
    const fixed = #{\`if\`: #[#{eq: #[#{path:"arg.value.mode"}, "fixed"]}, #[], #{path:"arg.value.ids"}]};
    const uncommon = #{\`if\`: #[#{eq: #[#{path:"arg.value.mode"}, "uncommon"]}, #{path:"arg.value.ids"}, #[]]};
    @call(S.save,save,{forEach:typeof fixed,parameter:save::parameters.id})
    op fixedOnly(value:Fixed):void;
    @call(S.save,save,{forEach:typeof uncommon,parameter:save::parameters.id})
    op supported(value:Fixed | Other):void;`);
  for (const [owner, mode] of [['fixedOnly', 'fixed'], ['supported', 'other']]) {
    run(ir, `When I call App.${owner}(value={"mode":"${mode}","ids":["a"]}) as p`);
  }
  for (const rule of ir.rules.filter(r => r.kind === 'call')) {
    const branches = rule.args[2].forEach.if;
    branches[rule.owner === 'App.fixedOnly' ? 2 : 1] = { path: 'arg.value.typo' };
  }
  assert.deepEqual(analyzeSpec(ir).diagnostics.map(d => [d.owner, d.code]), [
    ['App.fixedOnly', 'call.collection'], ['App.supported', 'call.collection'],
  ]);
});

test('forEach читает снимок до операции по пути и в выражении, сохраняет граф и влияние', async t => {
  const ir = await fixture(t, `
    enum S { save }
    model Queue { ids:string[]; }
    op save(id:string):void;
    @snapshot(Queue)
    @call(S.save,save,{forEach:"old.data.ids",parameter:save::parameters.id})
    op resume():void;
    @call(S.save,save,{forEach:{map:[{path:"old.data.ids"},{path:"item"}]},parameter:save::parameters.id})
    @snapshot(Queue)
    op copy():void;
    @snapshot(Queue)
    @call(S.save,save,{forEach:{filter:[{old:"data.ids"},{ne:[{path:"item"},""]}]},parameter:save::parameters.id})
    op select():void;`);
  const { data } = analyzeSpec(ir);
  for (const op of ['App.resume', 'App.copy', 'App.select']) {
    const start = 'Given snapshot before p = {"ids":["x","y"]}\nWhen I call ' + op + '() as p';
    const save = (id: string) => 'And I call App.save(id="' + id + '") as ' + id + ' at p.App.S.save';
    const end = 'Then snapshot after p = {"ids":[]}';
    const { scenario } = run(ir, [start, save('x'), save('y'), end].join('\n'));
    assert.equal(scenario.hits.calls.length, 2);
    run(ir, [start, save('y'), save('x'), end].join('\n'), 'CALL_ELEMENT');
    run(ir, [start, end].join('\n'), 'CALL_COUNT');
    run(ir, start, 'CONDITION_UNKNOWN');
    const empty = run(ir, [start.replace('"x","y"', ''), end].join('\n'));
    assert.deepEqual(empty.scenario.hits.calls, []);
    const snapshot = ir.rules.find(r => r.owner === op && r.kind === 'snapshot');
    const path = op + '::old.data.ids';
    assert.ok(data.hasDirectedEdge(snapshot.id, path));
    assert.ok(data.hasDirectedEdge(path, 'App.save::parameters.id'));
  }
  const impact = analyzeImpact(ir, { targets: ['App.Queue.ids'] });
  const chain = impact.results[0].paths.find(row => row.operation === 'App.save');
  assert.deepEqual(chain.steps.slice(-3, -1).map(edge => edge.kind), ['snapshotValue', 'forEach']);
  assert.equal(chain.steps.at(-2).target, 'App.save::parameters.id');
});

test('forEach исключает недоступные или необязательные поля снимка и неподходящие элементы', async t => {
  const call = (path: string) => '@call(S.save,save,{forEach:' + path + ',parameter:save::parameters.id})';
  await fixture(t, `
    enum S { save }
    model Queue { ids:string[]; maybe?:string[]; numbers:int32[]; }
    op save(id:string):void;
    ${call('"old.data.ids"')} op missing():void;
    @snapshot(Queue) ${call('"old.data.maybe"')} op optional():void;
    @snapshot(Queue) ${call('"old.data.unknown"')} op typo():void;
    @snapshot(Queue) ${call('"new.data.ids"')} op future():void;
    @snapshot(Queue) ${call('{new:"data.ids"}')} op expression():void;
    @snapshot(Queue) ${call('{old:"data.numbers"}')} op wrong():void;`, {
    'App.missing': 'call.collection', 'App.optional': 'call.collection', 'App.typo': 'call.collection',
    'App.future': 'call.collection', 'App.expression': 'call.collection', 'App.wrong': 'call.element',
  });
});

test('в forEach absent и exists различают отсутствие поля снимка и значение false', async t => {
  const ir = await fixture(t, `
    enum S { save }
    model Data { disabled?:boolean; }
    op save(id:string):void;
    const missing = #{filter: #[#[#{path:"arg.id"}], #{absent: #{path:"old.data.disabled"}}]};
    const present = #{filter: #[#[#{path:"arg.id"}], #{exists: #{old:"data.disabled"}}]};
    @snapshot(Data)
    @call(S.save,save,{forEach:typeof missing,parameter:save::parameters.id})
    op send(id:string):void;
    @snapshot(Data)
    @call(S.save,save,{forEach:typeof present,parameter:save::parameters.id})
    op copy(id:string):void;`);
  for (const op of ['send', 'copy']) for (const value of ['{}', '{"disabled":true}', '{"disabled":false}']) {
    const enabled = (op === 'send') === (value === '{}');
    const body = (call: boolean) => [
      'Given snapshot before p = ' + value,
      'When I call App.' + op + '(id="x") as p',
      ...(call ? ['And I call App.save(id="x") as s at p.App.S.save', 'Then s is void'] : []),
      'Then snapshot after p = ' + value,
    ].join('\n');
    assert.equal(run(ir, body(enabled)).scenario.hits.calls.length, Number(enabled));
    run(ir, body(!enabled), 'CALL_COUNT');
  }
});

test('проверка наличия в forEach не открывает обычное чтение пути и не скрывает опечатки', async t => {
  const ir = await fixture(t, `
    enum S { save }
    model Data { disabled?:boolean; ids?:string[]; }
    op save(id:string):void;
    @snapshot(Data)
    @call(S.save,save,{forEach:{filter:[[{path:"arg.id"}],{exists:{path:"arg.enabled"}}]},parameter:save::parameters.id})
    op send(id:string, enabled?:boolean):void;`);
  const rule = ir.rules.find(r => r.kind === 'call')!;
  const path = { path: 'old.data.disabled' }, check = { exists: path };
  for (const predicate of [path, { not: path }, { absent: { not: path } }, { absent: { path: 'old.data.typo' } },
    { exists: { path: 'arg.missing' } }, { exists: { path: 'new.data.disabled' } },
    { and: [check, path] }, { and: [path, check] }, { or: [{ absent: path }, { old: 'data.disabled' }] }]) {
    rule.args[2].forEach = { filter: [[{ path: 'arg.id' }], predicate] };
    const { diagnostics } = analyzeSpec(ir);
    assert.deepEqual(diagnostics.map(d => [d.code, d.rule, d.source]), [['call.collection', rule.id, rule.source]]);
  }
  rule.args[2].forEach = 'old.data.ids';
  assert.deepEqual(analyzeSpec(ir).diagnostics.map(d => d.code), ['call.collection']);
});

test('forEach читает необязательное поле внутри массива при доказанном наличии', async t => {
  const ir = await fixture(t, `
    enum S { save }
    model Settings { mode: string; fallback?: string; }
    model Data { mode?: string; other?: string; settings?: Settings; count?: int32; }
    op save(id: string): void;
    const mode = #{path: "old.data.mode"};
    const present = #{exists: mode};
    const select = #{\`if\`: #[present, #[mode], #[]]};
    const single = #[mode];
    @snapshot(Data)
    @call(S.save, save, {forEach: typeof select, parameter: save::parameters.id})
    op branch(mode?: string): void;
    @snapshot(Data)
    @call(S.save, save, {forEach: typeof single, parameter: save::parameters.id}, present)
    op guard(): void;
    @snapshot(Data)
    @call(S.save, save, {forEach: typeof single, parameter: save::parameters.id, when: {exists: {old: "data.mode"}}})
    op whenGuard(): void;`);
  for (const operation of ['branch', 'guard', 'whenGuard']) {
    const trace = (data: string, child = false) => [
      'Given snapshot before p = ' + data,
      'When I call App.' + operation + '() as p',
      ...(child ? ['And I call App.save(id="manual") as s at p.App.S.save', 'Then s is void'] : []),
      'Then snapshot after p = ' + data,
    ].join('\n');
    assert.equal(run(ir, trace('{"mode":"manual"}', true)).scenario.hits.calls.length, 1);
    assert.deepEqual(run(ir, trace('{}')).scenario.hits.calls, []);
  }

  const rule = ir.rules.find(r => r.kind === 'call' && r.owner === 'App.branch')!;
  const path = (path: string) => ({ path });
  const exists = (value: unknown) => ({ exists: value });
  const present = exists(path('old.data.mode'));
  const mode = path('old.data.mode'), other = path('old.data.other'), argMode = path('arg.mode');
  const settings = path('old.data.settings'), nested = path('old.data.settings.mode');
  const fallback = path('old.data.settings.fallback'), typo = path('old.data.settings.typo');
  const count = path('old.data.count');
  const choose = (test: unknown, yes: unknown, no: unknown = []) => ({ if: [test, yes, no] });
  const check = (forEach: unknown, guard?: unknown, code?: string) => {
    rule.args[2].forEach = forEach;
    rule.args[3] = guard;
    const { diagnostics } = analyzeSpec(ir);
    assert.deepEqual(diagnostics.map(d => [d.code, d.rule, d.source]), code ? [[code, rule.id, rule.source]] : []);
  };
  check(choose(present, choose(exists(other), [mode, other])));
  check(choose({ absent: mode }, [], [mode]));
  check(choose({ not: { absent: mode } }, [mode]));
  check(choose(exists(settings), [nested]));
  check(choose(exists(fallback), [fallback, nested]));
  check([nested], exists(settings));
  check(choose(exists(count), [count]), undefined, 'call.element');
  check(choose(present, [], [mode]), undefined, 'call.collection');
  check(choose({ not: present }, [mode]), undefined, 'call.collection');
  check(choose(exists(other), [mode]), undefined, 'call.collection');
  check(choose(exists(argMode), [mode]), undefined, 'call.collection');
  check(choose(exists(settings), [fallback]), undefined, 'call.collection');
  check(choose(exists(settings), [typo]), undefined, 'call.collection');
  check(choose({ or: [present, exists(other)] }, [mode]), undefined, 'call.collection');
  check([mode], { absent: mode }, 'call.collection');
  check([mode], exists(other), 'call.collection');
  check([mode], undefined, 'call.collection');
});

test('forEach по отсутствию поля исключает вариант с обязательным полем у того же элемента', async t => {
  const ir = await fixture(t, `
    enum S { save }
    model Envelope { printed?: boolean; }
    model Printed extends Envelope { reference: int32; }
    model Shipping { reference: string; }
    model Direct { stamp: string; envelope?: Envelope; id: string; }
    model Indirect { envelope?: Shipping; id: string; }
    model Other { id: string; }
    alias Row = Direct | Indirect | Other;
    op save(id: string): void;
    const stamp = #{path: "row.stamp"};
    const reference = #{path: "row.envelope.reference"};
    const prepared = #{\`if\`: #[#{exists: reference}, #{eq: #[reference, "x"]}, false]};
    const selected = #{filter: #[#{path: "arg.rows"}, "row",
      #{\`if\`: #[#{exists: stamp}, #{eq: #[stamp, "x"]}, prepared]}]};
    const ids = #{map: #[selected, #{path: "item.id"}]};
    @call(S.save, save, {forEach: typeof ids, parameter: save::parameters.id})
    op send(rows: Row[]): void;`);
  const rows = [
    { $type: 'App.Direct', stamp: 'x', envelope: { $type: 'App.Printed', reference: 7 }, id: 'first' },
    { $type: 'App.Indirect', envelope: { reference: 'x' }, id: 'second' },
    { $type: 'App.Indirect', envelope: { reference: 'y' }, id: 'third' },
    { $type: 'App.Other', id: 'fourth' },
  ];
  const calls = ['first', 'second'].map(id => `And I call App.save(id="${id}") as ${id} at p.App.S.save`);
  const start = 'When I call App.send(rows=' + JSON.stringify(rows) + ') as p';
  assert.equal(run(ir, [start, ...calls].join('\n')).scenario.hits.calls.length, 2);
  run(ir, [start, calls[0]].join('\n'), 'CALL_COUNT');

  const rule = ir.rules.find(r => r.kind === 'call')!;
  const filter = rule.args[2].forEach.map[0].filter;
  const [exists, direct, indirect] = filter[2].if;
  const path = (path: string) => ({ path });
  for (const predicate of [
    indirect,
    { if: [exists, indirect, false] },
    { if: [{ exists: path('arg.rows.0.stamp') }, false, indirect] },
    { if: [exists, direct, { anyOf: [path('arg.rows'), 'row', indirect] }] },
  ]) {
    filter[2] = predicate;
    const { diagnostics } = analyzeSpec(ir);
    assert.deepEqual(diagnostics.map(d => [d.code, d.rule, d.source]), [['call.collection', rule.id, rule.source]]);
    assert.match(diagnostics[0].message, /недоступен путь arg\.rows\.0\.envelope\.reference$/);
  }
});

test('forEach исключает вариант только при обязательности всего вложенного пути', async t => {
  const declarations = `
    enum S { save }
    model Marker { code: string; }
    model BackupMarker { code: int32; }
    model OptionalMarker { code?: string; }
    model NoMarker {}
    model Matched { header: Marker | BackupMarker; id: int32; }
    model Pending { header: NoMarker; id: string; }
    model OptionalHeader { header?: Marker; id: int32; }
    model OptionalCode { header: OptionalMarker; id: int32; }
    model Mixed { header: Marker | NoMarker; id: int32; }
    op save(id: string): void;
    const code = #{path: "row.header.code"};
    const id = #{path: "row.id"};
    const chosen = #{flatMap: #[#{path: "arg.rows"}, "row", #{\`if\`: #[#{exists: code}, #[], #[id]]}]};`;
  const call = '@call(S.save, save, {forEach: typeof chosen, parameter: save::parameters.id})';
  const ir = await fixture(t, declarations + `
    ${call} op run(rows: (Matched | Pending)[]): void;`);
  const rows = [
    { $type: 'App.Matched', header: { $type: 'App.Marker', code: 'x' }, id: 1 },
    { $type: 'App.Pending', header: {}, id: 'use' },
  ];
  const start = 'When I call App.run(rows=' + JSON.stringify(rows) + ') as p';
  const callSave = 'And I call App.save(id="use") as saved at p.App.S.save';
  assert.equal(run(ir, [start, callSave].join('\n')).scenario.hits.calls.length, 1);

  const rule = ir.rules.find(r => r.kind === 'call')!;
  const branches = rule.args[2].forEach.flatMap[2];
  const [test, empty, value] = branches.if;
  for (const [condition, onTrue, onFalse, code] of [
    [{ absent: test.exists }, value, empty],
    [{ not: test }, value, empty],
    [{ or: [false, test] }, empty, value],
    [{ and: [test, { eq: [{ path: 'row.id' }, 'x'] }] }, empty, value, 'call.element'],
  ]) {
    branches.if = [condition, onTrue, onFalse];
    const { diagnostics } = analyzeSpec(ir);
    assert.deepEqual(diagnostics.map(d => [d.code, d.rule, d.source]), code ? [[code, rule.id, rule.source]] : []);
  }

  await fixture(t, declarations + `
    ${call} op optionalHeader(rows: (OptionalHeader | Pending)[]): void;
    ${call} op optionalCode(rows: (OptionalCode | Pending)[]): void;
    ${call} op mixedHeader(rows: (Mixed | Pending)[]): void;`, {
    'App.optionalHeader': 'call.element', 'App.optionalCode': 'call.element', 'App.mixedHeader': 'call.element',
  });
});

test('forEach проверяет длинный путь без повторного сужения единственного варианта', async t => {
  const depth = 340, path = 'arg.root' + '.x'.repeat(depth);
  const layers = Array.from({ length: depth }, (_, offset) => {
    const i = depth - 1 - offset;
    return `model Layer${i} { x: Layer${i + 1}; }`;
  });
  await fixture(t, `
    enum S { save }
    model Layer${depth} { flag?: boolean; id: string; }
    ${layers.join('\n')}
    op save(id: string): void;
    const selected = #{\`if\`: #[#{exists: #{path: "${path}.flag"}}, #[], #[#{path: "${path}.id"}]]};
    @call(S.save, save, {forEach: typeof selected, parameter: save::parameters.id})
    op send(root: Layer0): void;`);
});

test('forEach проецирует необязательный массив до или после подстановки пустого массива', async t => {
  const declarations = `
    enum S { save }
    model Key { id: string; rank: int32; label?: string; }
    model Row { payload: Key; }
    model Batch { rows?: Row[]; backup?: Row[]; }
    model Data { batch?: Batch; }
    op save(id: string): void;
    const rows = #{path: "old.data.batch.rows"};
    const present = #{exists: rows};
    const selected = #{\`if\`: #[present, rows, #[]]};
    const key = #{path: "item.payload.id"};
    const projected = #{map: #[rows, key]};`;
  const ir = await fixture(t, declarations + `
    const branch = #{\`if\`: #[present, projected, #[]]};
    const fallback = #{map: #[selected, key]};
    const localRows = #{path: "batch.rows"};
    const localSelected = #{\`if\`: #[#{exists: localRows}, localRows, #[]]};
    const label = #{path: "row.payload.label"};
    const localKey = #{\`if\`: #[#{exists: label}, label, #{path: "row.payload.id"}]};
    const nested = #{flatMap: #[#{path: "arg.batches"}, "batch",
      #{map: #[localSelected, "row", localKey]}]};
    @snapshot(Data)
    @call(S.save, save, {forEach: typeof branch, parameter: save::parameters.id})
    op projectInBranch(): void;
    @snapshot(Data)
    @call(S.save, save, {forEach: typeof fallback, parameter: save::parameters.id})
    op projectFallback(): void;
    @call(S.save, save, {forEach: typeof nested, parameter: save::parameters.id})
    op projectNested(batches: Batch[]): void;`);

  const calls = (ids: string[]) => ids.map((id, i) =>
    'And I call App.save(id=' + JSON.stringify(id) + ') as s' + i + ' at p.App.S.save');
  const first = { payload: { id: 'b', rank: 1 } };
  const second = { payload: { id: 'a', rank: 2 } };
  const data = JSON.stringify({ batch: { rows: [first, second, first] } });
  for (const operation of ['projectInBranch', 'projectFallback']) {
    const trace = (snapshot: string, ids: string[]) => [
      'Given snapshot before p = ' + snapshot,
      'When I call App.' + operation + '() as p',
      ...calls(ids),
      'Then snapshot after p = ' + snapshot,
    ].join('\n');
    assert.equal(run(ir, trace(data, ['b', 'a', 'b'])).scenario.hits.calls.length, 3);
    run(ir, trace(data, ['a', 'b', 'b']), 'CALL_ELEMENT');
    run(ir, trace(data, ['b', 'a']), 'CALL_COUNT');
    for (const absent of ['{}', '{"batch":{}}', '{"batch":{"rows":[]}}']) {
      assert.deepEqual(run(ir, trace(absent, [])).scenario.hits.calls, []);
      run(ir, trace(absent, ['b']), 'CALL_COUNT');
    }
  }
  const batches = JSON.stringify([
    { rows: [first] },
    {},
    { rows: [] },
    { rows: [{ payload: { ...second.payload, label: 'c' } }, second] },
  ]);
  const nestedTrace = (ids: string[]) => [
    'When I call App.projectNested(batches=' + batches + ') as p',
    ...calls(ids),
  ].join('\n');
  assert.equal(run(ir, nestedTrace(['b', 'c', 'a'])).scenario.hits.calls.length, 3);
  run(ir, nestedTrace(['b', 'a', 'c']), 'CALL_ELEMENT');

  const invalid = await fixture(t, declarations + `
    const optional = #{map: #[selected, #{path: "item.payload.label"}]};
    const typo = #{\`if\`: #[present, #{map: #[rows, #{path: "item.payload.typo"}]}, #[]]};
    const unrelated = #{\`if\`: #[#{exists: #{path: "old.data.batch.backup"}}, projected, #[]]};
    const rank = #{map: #[selected, #{path: "item.payload.rank"}]};
    @snapshot(Data)
    @call(S.save, save, {forEach: typeof optional, parameter: save::parameters.id})
    op readOptional(): void;
    @snapshot(Data)
    @call(S.save, save, {forEach: typeof typo, parameter: save::parameters.id})
    op readTypo(): void;
    @snapshot(Data)
    @call(S.save, save, {forEach: typeof unrelated, parameter: save::parameters.id})
    op checkOtherArray(): void;
    @snapshot(Data)
    @call(S.save, save, {forEach: typeof rank, parameter: save::parameters.id})
    op saveRank(): void;`, {
    'App.readOptional': 'call.collection', 'App.readTypo': 'call.collection',
    'App.checkOtherArray': 'call.collection', 'App.saveRank': 'call.element',
  });
  const { diagnostics } = analyzeSpec(invalid);
  for (const [operation, path] of [
    ['readOptional', 'old.data.batch.rows.0.payload.label'],
    ['readTypo', 'old.data.batch.rows.0.payload.typo'],
    ['checkOtherArray', 'old.data.batch.rows'],
  ]) {
    const rule = invalid.rules.find(r => r.kind === 'call' && r.owner === 'App.' + operation)!;
    const diagnosis = diagnostics.find(d => d.rule === rule.id)!;
    assert.deepEqual(diagnosis.source, rule.source);
    assert.ok(diagnosis.message.endsWith('недоступен путь ' + path), diagnosis.message);
  }
});

test('forEach применяет проверку наличия только к выбранной позиции вычисленного массива', async t => {
  const ir = await fixture(t, `
    enum S { save }
    model Row { mode?: string; }
    op save(id: string): void;
    @call(S.save, save, {forEach: "arg.ids", parameter: save::parameters.id})
    op run(ids: string[], rows: Row[], first: boolean): void;`);
  const rule = ir.rules.find(r => r.kind === 'call')!;
  const path = (path: string) => ({ path });
  const branch = (field: string, value: unknown) => ({ if: [{ exists: path(field) }, [value], []] });
  const rows = path('arg.rows');
  const pair = (condition: unknown) => ({ flatMap: [{ cartesian: [rows, rows] }, 'pair', condition] });
  const filtered = (condition: unknown) => ({ let: ['xs', { filter: [rows, true] }, condition] });
  const check = (forEach: unknown, code?: string) => {
    rule.args[2].forEach = forEach;
    const { diagnostics } = analyzeSpec(ir);
    assert.deepEqual(diagnostics.map(d => [d.code, d.rule, d.source]), code ? [[code, rule.id, rule.source]] : []);
  };
  check(pair(branch('pair.0.mode', path('pair.0.mode'))));
  check(pair(branch('pair.1.mode', path('pair.1.mode'))));
  check(pair(branch('pair.0.mode', path('pair.1.mode'))), 'call.collection');
  check(filtered(branch('xs.1.mode', path('xs.1.mode'))));
  check(filtered(branch('xs.0.mode', path('xs.1.mode'))), 'call.collection');
  check(pair(branch('pair.0.mode', { get: [path('pair.0'), 'mode'] })));
  const selected = { if: [path('arg.first'), path('pair.0'), path('pair.1')] };
  check(pair(branch('pair.0.mode', { get: [selected, 'mode'] })), 'call.collection');
});

test('прямой путь в ветви if требует доказательства в контексте текущего вызова', async t => {
  const ir = await fixture(t, `
    enum S { start, save }
    model Data { phase:string; pending?:boolean; names?:string[]; }
    op start():void;
    op save(id:string):void;
    const ready = #{and: #[#{eq: #[#{path:"old.data.phase"}, "running"]}, #{absent: #{path:"old.data.pending"}}]};
    const active = #{and: #[#{not: #{eq: #[#{path:"old.data.phase"}, "closed"]}}, #{absent: #{path:"old.data.pending"}}]};
    const pick = #{\`if\`: #[#{and: #[active, #{absent: #{path:"old.data.names"}}]}, #["x"], #{path:"old.data.names"}]};
    @snapshot(Data)
    @call(S.start,start,{},ready)
    @call(S.save,save,{after:S.start,forEach:typeof pick,parameter:save::parameters.id})
    op send(phase:string):void;`);
  for (const data of ['{"phase":"running"}', '{"phase":"running","names":["y"]}']) {
    run(ir, `Given snapshot before p = ${data}
      When I call App.send(phase="closed") as p
      And I call App.start() as s at p.App.S.start
      Then s is void
      When I call App.save(id="${data.includes('names') ? 'y' : 'x'}") as c at p.App.S.save
      Then c is void
      Then snapshot after p = ${data}`);
  }
  const start = ir.rules.find(r => r.args[0] === 'App.S.start')!;
  const save = ir.rules.find(r => r.args[0] === 'App.S.save')!;
  const [phase, settled] = start.args[3].and;
  for (const guard of [phase, settled, { and: [settled, { eq: [{ path: 'arg.phase' }, 'running'] }] },
    { and: [settled, { eq: [{ path: 'old.data.phase' }, 'closed'] }] }]) {
    start.args[3] = guard;
    assert.deepEqual(analyzeSpec(ir).diagnostics.filter(d => d.rule === save.id).map(d => d.code), ['call.collection']);
  }
  start.args[3] = { and: [phase, settled] };
  delete save.args[2].after;
  assert.deepEqual(analyzeSpec(ir).diagnostics.map(d => d.code), ['call.collection']);
  save.args[2].forEach = { if: [{ exists: { path: 'old.data.names' } }, { path: 'old.data.names' }, ['x']] };
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);
});

test('map после filter по type использует только выбранный исход, не меняя полную историю', async t => {
  const ir = await fixture(t, `
    enum S { load, save }
    model Row { id:string; }
    op load(id:string):Row | false;
    op save(row:Row):void;
    @call(S.load,load,{forEach:"arg.ids",parameter:load::parameters.id})
    @call(S.save,save,{after:S.load,on:Row,
      forEach:{map:[{filter:[{path:"history.App.S.load"},{eq:[{path:"item.type"},"App.Row"]}]},{path:"item.result"}]},
      parameter:save::parameters.row})
    op run(ids:string[]):void;`);
  const start = `When I call App.run(ids=["a","b","c"]) as p
    And I call App.load(id="a") as a at p.App.S.load
    Then a is App.Row = {"id":"a"}
    When I call App.load(id="b") as b at p.App.S.load
    Then b is false
    When I call App.load(id="c") as c at p.App.S.load
    Then c is App.Row = {"id":"c"}`;
  const save = (key: string) => 'When I call App.save(row=$' + key + ') as s' + key + ' at p.App.S.save';
  run(ir, [start, save('a'), save('c')].join('\n'));
  run(ir, [start, save('c'), save('a')].join('\n'), 'CALL_ELEMENT');
  run(ir, [start, save('a')].join('\n'), 'CALL_COUNT');
  run(ir, start.replaceAll(/App.Row = .*$/gm, 'false'));
  const empty = run(ir, 'When I call App.run(ids=[]) as p');
  assert.deepEqual(empty.scenario.hits.calls, []);
  const { data } = analyzeSpec(ir);
  assert.ok(data.hasDirectedEdge('App.load::result:App.Row', 'App.run#App.S.load'));
  assert.ok(!data.hasDirectedEdge('App.load::result:false', 'App.run#App.S.load'));
  assert.ok(analyzeImpact(ir, { targets: ['App.load'] }).operations.includes('App.save'));

  const rule = ir.rules.find(r => r.args[0] === 'App.S.save');
  const options = rule.args[2];
  const path = (name: string) => ({ path: name });
  const source = path('history.App.S.load'), type = path('item.type');
  const map = (list: unknown) => ({ map: [list, path('item.result')] });
  const filter = (condition: unknown) => ({ filter: [source, condition] });
  const check = (forEach: unknown, expected?: string, extra?: Record<string, unknown>) => {
    const changed = { ...rule, args: [...rule.args.slice(0, 2), { ...options, forEach, ...extra }] };
    const result = analyzeSpec({ ...ir, rules: ir.rules.map(r => r === rule ? changed : r) });
    assert.deepEqual(result.diagnostics.map(d => d.code), expected ? [expected] : [], JSON.stringify(forEach));
  };
  check(options.forEach, undefined, { after: undefined, on: undefined });
  check(map({ filter: [source, 'row', { eq: [{ literal: 'App.Row' }, path('row.type')] }] }));
  for (const predicate of [{ eq: [type, 'App.Missing'] }, { eq: [path('item.typo'), 'App.Row'] },
    { eq: [type, false] }, { eq: [type] }, type]) check(map(filter(predicate)), 'call.collection');
  for (const predicate of [true, { eq: [type, 'false'] }, { eq: [path('item.arg.id'), 'App.Row'] },
    { or: [{ eq: [type, 'App.Row'] }, true] }]) check(map(filter(predicate)), 'call.element');
  check(map(source), 'call.element');
  check({ let: ['rows', options.forEach, map(source)] }, 'call.element');
  check({ let: ['rows', map(source), options.forEach] });
  check({ if: [true, options.forEach, map(source)] }, 'call.element');
});
