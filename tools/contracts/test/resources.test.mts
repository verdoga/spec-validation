import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { analyzeSpec, compileSpec, parseFeature, simulate, type Spec } from '../src/index.mjs';
import { analyzeResources, resourceEvents } from '../src/resources.mjs';

async function fixture(t: TestContext, source: string) {
  const root = await mkdtemp(join(tmpdir(), 'spec-resources-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.tsp'), 'import "@spec-validation/contracts"; using Spec; namespace App;\n' + source);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);
  return ir;
}

function run(ir: Spec, body: string) {
  const parsed = parseFeature('Feature: Use\nScenario: Test\n' + body, 'use.feature');
  assert.deepEqual(parsed.diagnostics, []);
  const { graph, scenario, diagnostics } = simulate(ir, parsed.scenarios[0]);
  assert.deepEqual(diagnostics, []);
  const before = structuredClone(scenario);
  const report = analyzeResources(ir, { scenarios: [scenario], graph });
  assert.deepEqual(scenario, before);
  return report;
}

const ticket = `model Ticket { id:string; }
  @error model Failure { reason:string; }
  @acquires(Ticket) op open(): Ticket | Failure;
  @releases(Ticket) op close(ticket:Ticket): void;
  op work(): true | Failure;`;
const prefix = `When I call App.open() as a
Then a is App.Ticket
When I call App.open() as b
Then b is App.Ticket
When I call App.work() as w
Then w is App.Failure`;
const close = (...aliases: string[]) => aliases.map((name, i) =>
  '\nWhen I call App.close(ticket=$' + name + ') as z' + i + '\nThen z' + i + ' is void').join('');

test('даже после @error освобождаются именно приобретённые экземпляры', async t => {
  const ir = await fixture(t, ticket);
  assert.equal(analyzeResources(ir).reason, 'no-resource-context');
  for (const order of [['a', 'b'], ['b', 'a']]) {
    const report = run(ir, prefix + close(...order));
    assert.deepEqual(report.diagnostics, []);
    assert.deepEqual(report.events.map(e => e.instance), ['a', 'b', ...order]);
    assert.equal(report.acquired, 2);
    assert.equal(report.released, 2);
  }
  const repeated = run(ir, prefix + close('a', 'a'));
  assert.deepEqual(repeated.findings.map(d => [d.code, d.alias, d.instance, d.source.line]), [
    ['resource.double-release', 'z1', 'a', 11], ['resource.leak', 'b', 'b', 5],
  ]);
  assert.ok(repeated.findings.every(d => d.rule && d.scenario && d.source.file === 'use.feature'));
  assert.deepEqual(repeated.events.map(e => e.applied), [true, true, true, false]);
  assert.equal(repeated.released, 1);
  assert.equal(repeated.leaks, 1);
  assert.deepEqual(run(ir, prefix + close('a')).findings.map(d => d.alias), ['b']);
  const equal = 'Given a App.Ticket {"id":"X"} as other\n' + prefix.replaceAll('is App.Ticket', 'is App.Ticket = {"id":"X"}');
  assert.deepEqual(run(ir, equal + close('b', 'a')).diagnostics, []);
  assert.deepEqual(run(ir, equal + close('b', 'b')).findings.map(d => d.instance), ['b', 'a']);
  assert.deepEqual(run(ir, equal + close('b', 'other')).findings.map(d => d.code),
    ['resource.unmatched-release', 'resource.leak']);
  const failed = run(ir, prefix.replace('a is App.Ticket', 'a is App.Failure') + close('b'));
  assert.deepEqual(failed.diagnostics, []);
  assert.equal(failed.acquired, 1);
});

test('охраны действий, отрицательный вызов, неоднозначность и граница сценария', async t => {
  const ir = await fixture(t, ticket + `
    @requires(#{path:"arg.allowed"}) @releases(Ticket) op deny(ticket:Ticket,allowed:boolean):void;
    @acquires(Ticket, #{path:"arg.active"}) op maybe(active:boolean):Ticket;
    @releases(Ticket, #{path:"arg.active"}) op drop(ticket:Ticket,active:boolean):void;
    @releases(Ticket) op choose(left:Ticket,right:Ticket):void;`);
  const disabled = run(ir, `When I call App.maybe(active=false) as x
Then x is App.Ticket
When I call App.drop(ticket=$x,active=false) as y
Then y is void`);
  assert.deepEqual(disabled.events, []);
  const negative = run(ir, prefix + close('b') + `
When I call App.deny(ticket=$a,allowed=false) as d
Then violation PRECONDITION_FAILED`);
  assert.deepEqual(negative.events.map(e => e.alias), ['a', 'b', 'z0']);
  assert.deepEqual(negative.findings.map(d => d.alias), ['a']);
  const ambiguous = run(ir, prefix + '\nWhen I call App.choose(left=$a,right=$b) as z\nThen z is void');
  assert.equal(ambiguous.status, 'partial');
  assert.equal(ambiguous.eventsPartial, true);
  assert.equal(ambiguous.unknown, 1);
  assert.equal(ambiguous.released, 0);
  assert.deepEqual(ambiguous.diagnostics.map(d => [d.code, d.severity]), [['resource.unknown', 'warning']]);
  const scenarios = parseFeature(`Feature: Reset
Scenario: Hold
When I call App.open() as a
Then a is App.Ticket
Scenario: Separate
Given a App.Ticket {"id":"1"} as a
When I call App.close(ticket=$a) as x
Then x is void`).scenarios;
  assert.deepEqual(analyzeResources(ir, { scenarios }).findings.map(d => d.code),
    ['resource.leak', 'resource.unmatched-release']);
});

test('статические ветви различают два производителя, неудачный захват и передачу поля', async t => {
  const ir = await fixture(t, `
    scalar Ticket;
    model Box { key: Ticket; }
    @error model Failure { reason: string; }
    enum S { a, b, x, y }
    @acquires(Ticket) op open():Ticket;
    @acquires(Ticket) op maybe():Ticket | Failure;
    @acquires(Ticket) op pack():Box;
    @releases(Ticket) op close(key:Ticket):void;
    @call(S.a,pack) @returnFlow(S.a,Box,Box) op wrap():Box;
    @call(S.x,close) @inputFlow(unpack::parameters.box,S.x,close::parameters.key,{field:"key"})
    op unpack(box:Box):void;
    @call(S.a,wrap) @call(S.x,unpack,{after:S.a})
    @flow(S.a,Box,S.x,unpack::parameters.box)
    op correct():void;
    @call(S.a,maybe) @call(S.x,close,{after:S.a,on:Ticket})
    @flow(S.a,Ticket,S.x,close::parameters.key)
    op optional():void;
    @call(S.a,open) @call(S.b,open)
    @call(S.x,close,{after:S.a}) @call(S.y,close,{after:S.x})
    @flow(S.a,Ticket,S.x,close::parameters.key) @flow(S.a,Ticket,S.y,close::parameters.key)
    op wrong():void;`);
  const report = analyzeResources(ir);
  assert.equal(report.status, 'evaluated');
  assert.equal(report.contracts.delegated, 1);
  assert.equal(report.contracts.acquired, 5);
  assert.equal(report.contracts.released, 3);
  assert.deepEqual(report.findings.map(d => [d.operation, d.code, d.alias]), [
    ['App.wrong', 'resource.double-release', 'App.S.y'], ['App.wrong', 'resource.leak', 'App.S.b'],
  ]);
  assert.deepEqual(resourceEvents(ir), { events: [], eventsPartial: undefined });
});

test('системный ресурс и два скалярных ключа, в том числе равный литералу Given', async t => {
  const ir = await fixture(t, `scalar Id extends string;
    @acquires("service") op start():void;
    @releases("service") op stop():void;
    @acquires(Id) op enter(id:Id):void;
    @releases(Id) op leave(id:Id):void;`);
  const body = `Given a App.Id "A" as first
When I call App.start() as start
Then start is void
When I call App.enter(id=$first) as a
Then a is void
When I call App.enter(id="B") as b
Then b is void
When I call App.leave(id="A") as x
Then x is void
When I call App.stop() as stop
Then stop is void`;
  const leak = run(ir, body);
  assert.deepEqual(leak.findings.map(d => d.alias), ['b']);
  assert.equal(leak.events[0].scope, 'system');
  assert.equal(leak.events[1].scope, 'instance');
  assert.equal(leak.events[1].instance, leak.events[3].instance);
  assert.notEqual(leak.events[2].instance, leak.events[3].instance);
  const inverse = body.replace('enter(id=$first)', 'enter(id="A")').replace('leave(id="A")', 'leave(id=$first)');
  assert.deepEqual(run(ir, inverse + '\nWhen I call App.leave(id="B") as y\nThen y is void').diagnostics, []);
});

test('результат проходит через @returnFlow и @inputFlow с сохранением источника', async t => {
  const ir = await fixture(t, `scalar Ticket;
    enum S { take, drop }
    @acquires(Ticket) op open():Ticket;
    @releases(Ticket) op close(ticket:Ticket):void;
    @call(S.take,open)
    @returnFlow(S.take,Ticket,Ticket)
    op get():Ticket;
    @call(S.drop,close)
    @inputFlow(put::parameters.item,S.drop,close::parameters.ticket)
    op put(item:Ticket):void;
    @call(S.take,get)
    @call(S.drop,put,{after:S.take})
    @flow(S.take,Ticket,S.drop,put::parameters.item)
    op run():void;`);
  const report = run(ir, `When I call App.get() as p
And I call App.open() as a at p.App.S.take
Then a is App.Ticket
And p is App.Ticket = $a
When I call App.put(item=$p) as w
And I call App.close(ticket=$w::arg.item) as c at w.App.S.drop
Then c is void
And w is void`);
  assert.deepEqual(report.diagnostics, []);
  assert.deepEqual(report.events.map(e => e.instance), ['a', 'a']);
  assert.equal(report.contracts.delegated, 1);
  assert.equal(report.contracts.released, 1);
});

test('ресурс во вложенном возврате сохраняет источник захвата', async t => {
  const ir = await fixture(t, `
    model Ticket { id: string; }
    model Envelope { ticket: Ticket; }
    enum S { take, drop }
    @acquires(Ticket) op open(): Ticket;
    @releases(Ticket) op close(ticket: Ticket): void;
    @acquires(Ticket)
    @call(S.take, open)
    @returnFlow(S.take, Ticket, Envelope, { targetField: "ticket" })
    op get(): Envelope;
    @call(S.drop, close)
    @inputFlow(put::parameters.envelope, S.drop, close::parameters.ticket, { field: "ticket" })
    op put(envelope: Envelope): void;
  `);
  const body = `When I call App.get() as p
And I call App.open() as a at p.App.S.take
Then a is App.Ticket = {"id":"one"}
And p is App.Envelope = {"ticket":$a}
When I call App.put(envelope=$p) as q
And I call App.close(ticket=$q::arg.envelope.ticket) as c at q.App.S.drop
Then c is void
And q is void`;
  const report = run(ir, body);
  assert.deepEqual(report.diagnostics, []);
  assert.deepEqual(report.events.map(e => e.instance), ['a', 'a', 'a']);
  const swapped = run(ir, ('Given a App.Envelope {"ticket":{"id":"one"}} as other\n' + body)
    .replace('put(envelope=$p)', 'put(envelope=$other)'));
  assert.deepEqual(swapped.findings.map(f => f.code), ['resource.unmatched-release', 'resource.leak']);
});

test('возврат из серии передаёт ровно один из приобретённых экземпляров ресурса', async t => {
  const parent = (name: string, selector: string) => `
    @call(S.take,open,{count:2})
    @returnFlow(S.take,Ticket,Envelope,{index:"${selector}",targetField:"ticket"})
    op ${name}():Envelope;`;
  const ir = await fixture(t, ticket + `
    model Envelope { ticket: Ticket; }
    enum S { take, drop }
    @call(S.drop,close)
    @inputFlow(put::parameters.envelope,S.drop,close::parameters.ticket,{field:"ticket"})
    op put(envelope:Envelope):void;
  ` + parent('chooseAny', 'anyOutcome') + parent('chooseLatest', 'lastOutcome'));
  for (const [operation, selected, other] of [['chooseAny', 'a', 'b'], ['chooseAny', 'b', 'a'], ['chooseLatest', 'b', 'a']]) {
    const report = run(ir, `When I call App.${operation}() as p
And I call App.open() as a at p.App.S.take
Then a is App.Ticket = {"id":"same"}
When I call App.open() as b at p.App.S.take
Then b is App.Ticket = {"id":"same"}
And p is App.Envelope = {"ticket":$${selected}}
When I call App.put(envelope=$p) as q
And I call App.close(ticket=$q::arg.envelope.ticket) as c at q.App.S.drop
Then c is void
And q is void
When I call App.close(ticket=$${other}) as remaining
Then remaining is void`);
    assert.ok(report.findings.some(finding => finding.code === 'resource.unknown' && finding.scenario === undefined));
    assert.deepEqual(report.findings.filter(finding => finding.scenario), []);
    assert.deepEqual(report.events.map(event => event.instance), ['a', 'b', selected, other]);
    assert.deepEqual([report.acquired, report.released], [2, 2]);
  }
});

test('происхождение ключа ресурса определяется по фактическому исходу группы', async t => {
  const ir = await fixture(t, `scalar Ticket;
    enum S { take, drop }
    model Ready { ticket: Ticket; }
    model Resumed { ticket: Ticket; }
    model Queued { ticket: Ticket; }
    model Retried { ticket: Ticket; }
    model Empty { }
    union Immediate { Ready, Resumed }
    union Deferred { Queued, Retried }
    @acquires(Ticket) op open(): Immediate | Deferred | Empty;
    @releases(Ticket) op close(ticket: Ticket): void;
    @call(S.take, open)
    @call(S.drop, close, {after: S.take, when: {not: {eq: [{path: "steps.App.S.take.type"}, "App.Empty"]}}})
    @flow(S.take, Immediate, S.drop, close::parameters.ticket, {field: "ticket"})
    @flow(S.take, Deferred, S.drop, close::parameters.ticket, {field: "ticket"})
    op run(): void;`);
  const report = analyzeResources(ir);
  assert.deepEqual(report.diagnostics, []);
  assert.deepEqual(report.contracts, { paths: 5, acquired: 4, released: 4, delegated: 0, leaks: 0 });
  const missing = analyzeResources({ ...ir, rules: ir.rules.filter(rule =>
    rule.kind !== 'flow' || rule.args[1] !== 'App.Deferred') });
  assert.deepEqual(missing.findings.map(item => [item.code, item.count]), [['resource.unknown', 2]]);
  assert.equal(missing.contracts.released, 2);
});

test('в статике учитываются все исходы, пропуск очистки, @finally и отсутствие @flow', async t => {
  function chain(owner: string, condition: string, final = '', flow = true) {
    return `
      @call(S.open,open)
      @call(S.work,work,{after:S.open})
      @call(S.close,close,{after:S.work,${condition}})
      ${flow ? '@flow(S.open,Ticket,S.close,close::parameters.ticket)' : ''}
      ${final}
      op ${owner}():void;`;
  }
  const ir = await fixture(t, `scalar Ticket;
    @error model Failure { reason:string; }
    enum S { open, work, close }
    @acquires(Ticket) op open():Ticket;
    op work():true | Failure;
    @releases(Ticket) op close(ticket:Ticket):void;
    ${chain('alwaysClean', 'always:true')}
    ${chain('withFinally', 'always:true', '@finally(close)')}
    ${chain('onlySuccess', 'on:true')}
    ${chain('onlyError', 'on:Failure')}
    ${chain('contradiction', 'on:true', '@finally(close)')}
    ${chain('gap', 'always:true', '', false)}`);
  const report = analyzeResources(ir);
  assert.equal(report.status, 'partial');
  assert.equal(report.leaks, 0);
  assert.equal(report.contracts.leaks, 3);
  assert.equal(report.contracts.paths, 12);
  assert.deepEqual(report.findings.map(d => [d.operation, d.code, d.steps.find(x => x.site === 'App.S.work').outcome]).sort(), [
    ['App.contradiction', 'resource.leak', 'App.Failure'], ['App.gap', 'resource.unknown', 'true'],
    ['App.onlyError', 'resource.leak', 'true'], ['App.onlySuccess', 'resource.leak', 'App.Failure'],
  ]);
  const contradiction = report.findings.find(d => d.operation === 'App.contradiction');
  assert.match(contradiction.message, /@finally/);
  assert.ok(contradiction.rules.some(id => ir.rules.some(r => r.id === id && r.kind === 'finally')));
  assert.ok(report.findings.every(d => d.source.file === 'main.tsp' && !d.scenario));
});

test('разветвлённая модель и рекурсия дают контролируемую неполноту', () => {
  const source = { file: 'test.tsp', line: 1, column: 1 };
  const ir: Spec = { diagnostics: [], formalizationExceptions: [], types: [], operationAliases: {},
    operations: ['open', 'work', 'run'].map(id => ({ id, parameters: [], returns:
      id === 'work' ? ['true', 'false'] : id === 'open' ? ['Ticket'] : ['void'] })),
    rules: [{ id: 'get', kind: 'acquires', args: ['Ticket'], owner: 'open', source },
      { id: 'start', kind: 'call', args: ['first', 'open'], owner: 'run', source },
      ...Array.from({ length: 40 }, (_, i) => ({ id: '' + i, owner: 'run', kind: 'call', args: ['s' + i, 'work'], source }))] };
  const report = analyzeResources(ir);
  assert.equal(report.status, 'partial');
  assert.equal(report.contracts.paths, 512);
  assert.equal(report.diagnostics.at(-1).code, 'resource.limit');
  ir.rules.push({ id: 'loop', kind: 'call', args: ['loop', 'run'], owner: 'run', source });
  assert.deepEqual(analyzeResources(ir).diagnostics.map(d => d.code), ['resource.unknown']);
});

test('длинная цепочка after сохраняет выбор on и ограничивает размер свидетеля', () => {
  const source = { file: 'long.tsp', line: 1, column: 1 };
  const ir: Spec = { diagnostics: [], formalizationExceptions: [], types: [], operationAliases: {},
    operations: ['take', 'act', 'drop', 'run'].map(id => ({ id, parameters: [],
      returns: id === 'act' ? ['true', 'false'] : ['void'] })),
    rules: [
      { id: 'acquire', owner: 'take', kind: 'acquires', args: ['"gate"'], source },
      { id: 'release', owner: 'drop', kind: 'releases', args: ['"gate"'], source },
      { id: 'begin', owner: 'run', kind: 'call', args: ['s0', 'take'], source: { ...source, line: 3 } },
    ] };
  const count = 30_000;
  for (let i = 1; i <= count; i++) {
    ir.rules.push({ id: 'step' + i, owner: 'run', kind: 'call', args: ['s' + i, 'act', { after: 's' + (i - 1) }], source });
  }
  const last = 's' + count;
  ir.rules.push({ id: 'end', owner: 'run', kind: 'call', args: ['end', 'drop', { after: last, always: true }], source });
  const good = analyzeResources(ir);
  assert.deepEqual(good.diagnostics, []);
  assert.equal(good.contracts.acquired, 1);
  assert.equal(good.contracts.released, 1);
  ir.rules.at(-1).args[2] = { after: last, on: 'true' };
  const bad = analyzeResources(ir);
  assert.equal(bad.status, 'evaluated');
  assert.equal(bad.contracts.released, 1);
  assert.equal(bad.contracts.leaks, 1);
  assert.deepEqual(bad.findings.map(f => [f.code, f.source.line]), [['resource.leak', 3]]);
  const [leak] = bad.findings;
  assert.deepEqual(leak.steps.at(-1), { site: last, outcome: 'false' });
  assert.ok(leak.steps.length <= 25);
  assert.match(leak.message, /30001/);
  ir.rules[2].args.push({}, { path: 'arg.allow' });
  const unknown = analyzeResources(ir);
  assert.deepEqual(unknown.findings.map(f => [f.code, f.source.line, f.rules]), [
    ['resource.unknown', 3, ['begin', 'acquire']],
  ]);
});

test('непроверенный sequence блокирует только ветвь с вызовом вложенной операции', () => {
  const source = { file: 'nested.tsp', line: 1, column: 1 };
  const ir: Spec = { diagnostics: [], formalizationExceptions: [], types: [], operationAliases: {},
    operations: ['take', 'step', 'drop', 'nested', 'run'].map(id => ({ id, parameters: [],
      returns: id === 'step' ? ['true', 'false'] : id === 'nested' ? Array.from({ length: 600 }, (_, i) => '' + i) : ['void'] })),
    rules: [
      { id: 'acquire', owner: 'take', kind: 'acquires', args: ['"gate"'], source },
      { id: 'release', owner: 'drop', kind: 'releases', args: ['"gate"'], source },
      { id: 'repeated', owner: 'nested', kind: 'call', args: ['inner', 'drop', { sequence: 'arg.items' }],
        source: { ...source, line: 3 } },
      { id: 'begin', owner: 'run', kind: 'call', args: ['first', 'take'], source },
      { id: 'act', owner: 'run', kind: 'call', args: ['act', 'step', { after: 'first' }], source },
      { id: 'conditional', owner: 'run', kind: 'call', args: ['end', 'nested', { after: 'act', on: 'true' }],
        source: { ...source, line: 6 } },
    ] };
  const report = analyzeResources(ir);
  assert.equal(report.status, 'partial');
  assert.deepEqual(report.findings.map(f => [f.code, f.rule, f.source.line]), [
    ['resource.unknown', 'repeated', 3], ['resource.unknown', 'conditional', 6], ['resource.leak', 'acquire', 1],
  ]);
  assert.match(report.findings[0].message, /повторного шага/);
  assert.deepEqual(report.findings[1].rules, ['conditional', 'release']);
  assert.deepEqual(report.findings[2].steps.at(-1), { site: 'act', outcome: 'false' });
});

test('прямая выдача и выдача поля соседней альтернативы сохраняют свои источники', async t => {
  const ir = await fixture(t, `scalar Ticket;
    model Box { key:Ticket; }
    @acquires(Ticket) op open():Ticket | Box;
    @releases(Ticket) op close(ticket:Ticket):void;`);
  const body = `When I call App.open() as a
Then a is App.Box
When I call App.open() as b
Then b is App.Ticket`;
  const both = run(ir, body + close('b', 'a.key'));
  assert.deepEqual(both.diagnostics, []);
  assert.deepEqual(both.events.map(e => e.instance), ['a.key', 'b', 'b', 'a.key']);
  assert.deepEqual(run(ir, body + close('b')).findings.map(d => [d.code, d.instance]), [['resource.leak', 'a.key']]);
});

test('выданный результат не меняет выбор независимого входного ключа того же типа', async t => {
  const ir = await fixture(t, `scalar Id extends string;
    @acquires(Id) op get():Id;
    @acquires(Id) op enter(id:Id):void;
    @releases(Id) op leave(id:Id):void;`);
  const begin = `Given a App.Id "B" as key
When I call App.get() as a
Then a is App.Id = "A"`;
  for (const key of ['$key', '"B"']) {
    const report = run(ir, begin + `
When I call App.enter(id=${key}) as b
Then b is void
When I call App.leave(id=$a) as x
Then x is void
When I call App.leave(id="B") as y
Then y is void`);
    assert.deepEqual(report.diagnostics, []);
    assert.equal(report.events[1].instance, report.events[3].instance);
    assert.notEqual(report.events[0].instance, report.events[1].instance);
  }
  const other = run(ir, begin + '\nWhen I call App.leave(id="B") as x\nThen x is void');
  assert.deepEqual(other.findings.map(f => f.code), ['resource.unmatched-release', 'resource.leak']);
  const uncertain = run(ir, begin + `
When I call App.get() as b
Then b is App.Id = "B"
When I call App.leave(id="A") as x
Then x is void`);
  assert.deepEqual(uncertain.findings.map(f => [f.code, f.alias]), [['resource.unknown', 'x'], ['resource.leak', 'b']]);
});

test('системное имя передаётся через вызов, порядок декораторов не меняет баланс', async t => {
  const ir = await fixture(t, `
    enum Gate { lock }
    enum Other { lock }
    enum S { begin, end, nested, one, two }
    @acquires(Gate.lock) op take():void;
    @releases(Gate.lock) op drop():void;
    @call(S.nested,drop) op release():void;
    @call(S.begin,take) @call(S.end,release,{after:S.begin}) op run():void;
    @acquires("lock") @releases("lock") op first():void;
    @releases(Other.lock) @acquires(Other.lock) op second():void;
    @call(S.one,first) @call(S.two,second) op both():void;
    @acquires(Gate) op enter(id:Gate):void;
    @releases(Gate) op leave(id:Gate):void;`);
  const result = run(ir, `When I call App.run() as p
And I call App.take() as a at p.App.S.begin
Then a is void
When I call App.first() as b
Then b is void
When I call App.second() as c
Then c is void
When I call App.release() as d at p.App.S.end
And I call App.drop() as e at d.App.S.nested
Then e is void
And d is void
And p is void
When I call App.enter(id="lock") as x
Then x is void
When I call App.leave(id="lock") as y
Then y is void`);
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.contracts.acquired, 3);
  assert.equal(result.contracts.released, 3);
  assert.equal(result.contracts.leaks, 0);
  assert.deepEqual(result.events.filter(e => e.kind === 'acquire').map(e => [e.resource, e.scope]), [
    ['App.Gate.lock', 'system'], ['"lock"', 'system'], ['App.Other.lock', 'system'], ['App.Gate', 'instance'],
  ]);
  assert.deepEqual(result.events.map(e => e.kind), ['acquire', 'acquire', 'release', 'acquire',
    'release', 'release', 'acquire', 'release']);
  assert.ok(result.events.every(e => e.applied));
});

test('общая неизвестная охрана объединяет предупреждения и сохраняет проверяемые исходы', () => {
  const source = { file: 'model.tsp', line: 1, column: 1 };
  const outcomes = Array.from({ length: 842 }, (_, i) => 'Result' + i);
  const guard = { path: 'arg.allow' };
  const ir: Spec = { operations: [
    { id: 'run', parameters: [{ name: 'allow', type: 'boolean', optional: false }], returns: outcomes },
    { id: 'enter', parameters: [], returns: ['void'] },
  ], rules: [
    { id: 'take', kind: 'acquires', args: ['"gate"'], owner: 'enter', source },
    { id: 'call', kind: 'call', args: ['S.take', 'enter', {}, guard], owner: 'run', source: { ...source, line: 3 } },
  ], types: [], diagnostics: [], formalizationExceptions: [], operationAliases: {} };
  const grouped = analyzeResources(ir);
  assert.equal(grouped.status, 'partial');
  assert.deepEqual(grouped.diagnostics.map(d => [d.code, d.rule, d.source.line]), [['resource.unknown', 'call', 3]]);
  const [finding] = grouped.findings;
  assert.deepEqual(finding.rules, ['call', 'take']);
  assert.equal(finding.alias, 'S.take');
  assert.equal(finding.count, outcomes.length);
  assert.deepEqual(finding.outcomes, outcomes);
  assert.equal(grouped.contracts.leaks, 0);
  ir.rules[1].args[3] = { or: [{ is: [{ path: 'result' }, outcomes[0]] }, guard] };
  const mixed = analyzeResources(ir);
  assert.equal(mixed.status, 'partial');
  assert.equal(mixed.contracts.leaks, 1);
  assert.deepEqual(mixed.findings.map(d => d.code), ['resource.leak', 'resource.unknown']);
  assert.equal(mixed.findings[0].outcome, outcomes[0]);
  assert.equal(mixed.findings[1].count, outcomes.length - 1);
  assert.deepEqual(mixed.findings[1].outcomes, outcomes.slice(1));
});
