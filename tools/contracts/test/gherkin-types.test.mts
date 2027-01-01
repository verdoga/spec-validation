import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { compileSpec, parseFeature, simulate } from '../src/index.mjs';

const en = (steps: string) => parseFeature('Feature: Dispatch\nScenario: Transfer\n' + steps);
const ru = (steps: string) => parseFeature('# language: ru\nФункция: Отправка\nСценарий: Передача\n' + steps);

test('составной тип одинаково распознаётся в Given и Then и сверяется с сигнатурой', async t => {
  const root = await mkdtemp(join(tmpdir(), 'gherkin-types-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const literal = JSON.stringify('close < | > =  ask as name');
  const escaped = JSON.stringify('close =  ask as "name" \\');
  await writeFile(join(root, 'main.tsp'), `namespace Cargo;
    model Text { label: string; }
    model Count { quantity: int32; }
    model Pair<L, R> { left: L; right: R; }
    model Packet<T> { item: T; }
    alias Transfer = Packet<Pair<Text | Count, Count[]>[]>;
    op transfer(packet: Transfer): Transfer | void;
    op list(): (Text | Count)[] | void;
    op token(): Packet<${literal}> | ${escaped};`);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);

  function verify(parsed: ReturnType<typeof parseFeature>, error?: string) {
    assert.deepEqual(parsed.diagnostics, []);
    const result = simulate(ir, parsed.scenarios[0]);
    assert.deepEqual(result.diagnostics.map(d => d.code), error ? [error] : [], JSON.stringify(result.diagnostics));
    if (!error) assert.equal(result.scenario.status, 'passed');
  }

  const canonical = 'Cargo.Packet<Cargo.Pair<Cargo.Text | Cargo.Count, Cargo.Count[]>[]>';
  const compact = 'Cargo.Packet <Cargo.Pair<Cargo.Text|Cargo.Count,Cargo.Count[ ]>[]> ';
  const sample = JSON.stringify({ item: [
    { left: { label: 'lead =  quote " as item' }, right: [{ quantity: 2 }] },
    { left: { quantity: 3 }, right: [] },
  ] });
  const transfer = (given: string, result: string, data = sample) => en(
    `Given an ${given} ${sample} as source\nWhen I call Cargo.transfer(packet=$source) as reply\n` +
    `Then reply is ${result}=${data}`);
  for (const name of [canonical, compact]) {
    const parsed = transfer(name, name);
    verify(parsed);
    assert.equal(parsed.scenarios[0].steps[0].type, canonical);
    assert.equal(parsed.scenarios[0].steps[2].type, canonical);
  }
  verify(transfer(canonical, 'Cargo.Packet<Cargo.Count>'), 'INVALID_OUTCOME');
  verify(transfer('Cargo.Packet<Cargo.Count>', canonical), 'UNKNOWN_TYPE');
  verify(transfer(canonical, canonical, sample.replace('"quantity":2', '"quantity":"2"')), 'RESULT_VALUE');

  const array = '(Cargo.Text|Cargo.Count)[]';
  const data = JSON.stringify([{ label: 'деталь как итог = "значение"' }, { quantity: 4 }]);
  const russian = ru(`Дано значение ${array} ${data} как вход\nКогда вызываю Cargo.list() как итог\n` +
    `Тогда итог имеет тип ${array} = ${data}`);
  verify(russian);
  assert.equal(russian.scenarios[0].steps[0].type, '(Cargo.Text | Cargo.Count)[]');
  verify(ru(`Когда вызываю Cargo.list() как итог\nТогда итог имеет тип ${array}`));

  const token = 'When I call Cargo.token() as reply\nThen reply is ';
  verify(en(`Given a ${escaped} ${escaped} as input\n${token}${escaped}`));
  verify(en(`${token}Cargo.Packet<${literal}> = {"item":${literal}}`));
  verify(en(`${token}Cargo.Packet<${literal.replace('=  ask', '= ask')}>`), 'INVALID_OUTCOME');
});

test('границы типа, значения и псевдонима не зависят от размера JSON', () => {
  const text = 'as input = [ {|} ] \\" '.repeat(5000) + '\\';
  const sample = JSON.stringify([text, 'plain']);
  const parsed = en(`Given a [ string , "plain" ] ${sample} as input\n` +
    `And an int32[] [] as empty\nAnd a string ${JSON.stringify(text)} as label\n` +
    `When I call use(data=$input) as reply\nThen reply is [string,"plain"]=${sample}`);
  assert.deepEqual(parsed.diagnostics, []);
  const [input, empty, label, , result] = parsed.scenarios[0].steps;
  assert.equal(input.type, '[string, "plain"]');
  assert.deepEqual(input.value, [text, 'plain']);
  assert.equal(empty.type, 'int32[]');
  assert.deepEqual(empty.value, []);
  assert.equal(label.value, text);
  assert.deepEqual(result.value, input.value);
});

test('аргументы обобщений принимают массивы и объекты значений TypeSpec', async t => {
  const root = await mkdtemp(join(tmpdir(), 'gherkin-values-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.tsp'), `
    model Settings { labels: string[]; }
    model ArrayBox<T extends valueof string[]> { x: string; }
    model ObjectBox<T extends valueof Settings[]> { x: string; }
    model EmptyBox<T extends valueof {}> { x: string; }
    op fetch(item: ArrayBox<#["ok"]>): ArrayBox<#["ok"]>;
    op empty(): EmptyBox<#{}>;
    op list(): ArrayBox<#[]>;
    op configure(): ObjectBox<#[#{labels: #[" a | b = c as d ", "other"]}]>;
  `);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);

  const array = 'ArrayBox<#["ok"]>';
  const object = 'ObjectBox<#[#{labels: #[" a | b = c as d ", "other"]}]>';
  const compact = 'ObjectBox<#[#{labels:#[" a | b = c as d ","other"]}]>';
  const parsed = en(`Given a ${array} {"x":"sample"} as item\n` +
    `When I call fetch(item=$item) as a\nThen a is ${array}\n` +
    'When I call empty() as e\nThen e is EmptyBox<#{}>\n' +
    'When I call list() as l\nThen l is ArrayBox<#[]>\n' +
    `When I call configure() as c\nThen c is ${compact} = {"x":"complete"}`);
  assert.deepEqual(parsed.diagnostics, []);
  assert.equal(parsed.scenarios[0].steps.at(-1).type, object);
  const result = simulate(ir, parsed.scenarios[0]);
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.scenario.status, 'passed');
});

test('литералы проверяются без изменения способа записи', () => {
  const escaped = String.raw`"\u0061"[]`;
  const parsed = en(`Given a ${escaped} ["a"] as input\nWhen I call use() as reply\nThen reply is -0.0`);
  assert.deepEqual(parsed.diagnostics, []);
  assert.equal(parsed.scenarios[0].steps[0].type, escaped);
  assert.equal(parsed.scenarios[0].steps.at(-1).type, '-0.0');
});

test('несогласованные разделители, лишние слова и ошибки JSON остаются ошибками шага', () => {
  const call = 'When I call fetch() as reply';
  for (const body of [
    'Then reply is Packet<A | B',
    'Then reply is Packet<[A, B)>',
    'Then reply is Packet<A,>',
    'Then reply is arbitrary words',
    'Then reply is A |',
    'Then reply is "not a closed quote = {}',
    'Then reply is Packet<A | B> =',
    'Then reply is Packet<A | B> = {"x":1,"x":2}',
    'Then reply is ' + 'Box<'.repeat(300) + 'string' + '>'.repeat(300),
    'Then reply is string' + '[]'.repeat(300),
    'Then reply is ' + 'A|'.repeat(17_000) + 'B',
    'Then reply is Box<#[#{key: #["wrong"}]]>',
    String.raw`Then reply is Box<#["bad\q"]>`,
    String.raw`Given a "bad\q" [ ] ["x"] as input`,
    'Given a 01 [ ] [1] as input',
    'Given a TypeSpec.01 [ ] [1] as input',
    'Given a Packet<A | B>{} as input',
    'Given a Packet<A | B> {"x": 1, "x": 2} as input',
    'Given a Packet<A | B> {"x": "as input"',
    'Given a Packet<A | B> ' + '['.repeat(66) + '0' + ']'.repeat(66) + ' as input',
  ]) {
    const given = body.startsWith('Given');
    const parsed = en(given ? `${body}\n${call}\nThen reply is void` : `${call}\n${body}`);
    assert.equal(parsed.diagnostics[0]?.code, 'GHERKIN_STEP', body);
    assert.equal(parsed.diagnostics[0]?.source?.line, given ? 3 : 4, body);
  }
});
