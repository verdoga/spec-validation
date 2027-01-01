import test from 'node:test';
import assert from 'node:assert/strict';
import { parseFeature } from '../src/gherkin.mjs';
import { vocabulary } from '../src/vocabulary.mjs';

const outline = `Feature: Basket
  Background:
    Given a string "q" as key
  Rule: Amount
    Scenario Outline: Pay <n>
      When I call Cart.pay(id=$key, obj={"x":"a,b","list":[1, 2]}, n=<n>) as p
      Then p is integer = <n>
      Examples:
        | n |
        | 1 |
        | 2 |`;

test('официальные Pickle раскрывают Rule, Background и Examples с координатами строк', () => {
  const { scenarios, diagnostics } = parseFeature(outline, 'cart.feature');
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(scenarios.map(s => s.id), ['cart.feature:10', 'cart.feature:11']);
  assert.deepEqual(scenarios.map(s => s.name), ['Pay 1', 'Pay 2']);
  for (const [i, s] of scenarios.entries()) {
    assert.equal(s.steps[0].alias, 'key');
    assert.equal(s.steps[0].source.line, 3);
    assert.deepEqual(s.steps[1].parameters, [
      { name: 'id', ref: 'key' },
      { name: 'obj', value: { x: 'a,b', list: [1,2] } },
      { name: 'n', value: i+1 },
    ]);
    assert.equal(s.steps[1].expected.value, i+1);
  }
});

test('русский словарь, кириллица и вложенная ссылка', () => {
  const parsed = parseFeature(`# language: ru
Функция: Билет
  Сценарий: Чтение
    Дано значение Документ {"номер": 1} как вход
    Когда вызываю Билеты.чтение(номер=$вход.номер) как итог
    Тогда итог имеет тип "на руках"`);
  assert.deepEqual(parsed.diagnostics, []);
  assert.equal(parsed.scenarios[0].steps[1].expected.type, '"на руках"');
});

test('получатель и ссылка во вложенном аргументе дочернего вызова разбираются вместе', () => {
  const input = `# language: ru
Функция: Запись
  Сценарий: Дочерний вызов
    Дано значение string "ключ" как key
    Когда вызываю Parent.run(name="text) как alias") как parent
    И вызываю Child.run(packet={"name":$parent::arg.name}) для $key как child на parent.Site.save
    Тогда child имеет тип void`;
  const { scenarios, diagnostics } = parseFeature(input);
  assert.deepEqual(diagnostics, []);
  const step = scenarios[0].steps[2];
  assert.equal(step.action, 'call');
  assert.equal(step.parent, 'parent');
  assert.deepEqual(step.receiver, { ref: 'key' });
  assert.deepEqual(step.parameters[0].bindings, [{ targetField: 'name', ref: 'parent::arg.name' }]);
});

test('неожиданный конец файла не добавляет отсутствующий в Gherkin столбец', () => {
  const { diagnostics } = parseFeature('Feature: X\n@foo\n');
  assert.equal(diagnostics[0].code, 'GHERKIN_PARSE');
  assert.deepEqual(diagnostics[0].source, {file: 'scenario.feature', line: 3});
  assert.deepEqual(parseFeature('').diagnostics[0].source, {file: 'scenario.feature', line: 1, column: 1});
});

test('ошибки языка и ошибочная привязка диагностируются независимо от TypeSpec', () => {
  const base = 'Feature: A\n Scenario: X\n  When I call op() as x\n  Then x is int32';
  for (const [content, code] of [
    ['', 'EMPTY_FEATURE'], [base + '\n  not a step', 'GHERKIN_PARSE'],
    [base.replace('call', 'try'), 'GHERKIN_STEP'],
    [base.replace('Then', 'When'), 'GHERKIN_STEP'],
    [base.replace('()', '(a=2, a=3)'), 'GHERKIN_STEP'],
    [base.replace('()', '(v={"__proto__":{}})'), 'GHERKIN_STEP'],
    [base.replace('()', '(v={"id":1,"\\u0069d":2})'), 'GHERKIN_STEP'],
    [base.replace('()', '(n=1e400)'), 'GHERKIN_STEP'],
    [base.replace('()', '(n=$x)'), 'UNKNOWN_ALIAS'],
    [base.replace('as x', 'as x at parent.Tick.site'), 'UNKNOWN_PARENT'],
    [base + '\n  And x is int32', 'DUPLICATE_RESULT'],
    [base + '\n  When I call other() as x', 'DUPLICATE_ALIAS'],
    [base.replace('Then x', 'Then y'), 'UNKNOWN_CALL'],
    [base.replace('When I call op() as x', 'Given a int32 2 as x'), 'UNKNOWN_CALL'],
    [base.split('  Then')[0], 'NO_ASSERTION'],
    [base + '\n  Then violation WRONG', 'VIOLATION_POSITION'],
    [base.replace('When I call op() as x\n  Then x is int32', 'Then state P.X'), 'ORPHAN_STATE'],
    [outline.replace(/\n        \| 1 \|[\s\S]+/, ''), 'EMPTY_EXAMPLES'],
  ]) {
    const { diagnostics } = parseFeature(content);
    assert.equal(diagnostics[0]?.code, code, content);
    assert.ok(diagnostics[0].source.line > 0);
  }
});
test('машинный словарь содержит все формы, каждый пример принят настоящим парсером', () => {
  const all = new Map(vocabulary.map(row => [row.id, row]));
  assert.deepEqual([...all.keys()].sort(), [
    'call', 'expected-state', 'initial-state', 'nested-call', 'outcome', 'outcome-data', 'state-flow-open', 'time', 'value', 'violation',
  ]);
  assert.equal(vocabulary.length, all.size);
  for (const lang of ['exampleEn', 'exampleRu']) {
    const ru = lang === 'exampleRu';
    const title = ru ? '# language: ru\nФункция: A\n Сценарий: example\n' : 'Feature: A\n Scenario: example\n';
    const context = ru ? 'Когда вызываю Parcel.prepare() как ticket' : 'When I call Parcel.prepare() as ticket';
    for (const sequence of [
      ['initial-state', 'value', 'time', 'call', null, 'outcome-data', 'nested-call', 'outcome', 'expected-state'],
      ['value', 'call', 'violation'],
      ['value', 'call', 'state-flow-open'],
    ]) {
      const sample = sequence.map(name => name ? all.get(name)[lang] : context);
      const { scenarios, diagnostics } = parseFeature(title + '  ' + sample.join('\n  '));
      assert.deepEqual(diagnostics, []);
      for (const [i, name] of sequence.entries()) {
        if (!name) continue;
        const row = all.get(name);
        const step = scenarios[0].steps[i];
        assert.equal(step.action, row.action);
        if (row.action === 'state') assert.equal(step.initial, row.keyword === 'Given');
        if (row.action === 'call') assert.equal(!!step.parent, name === 'nested-call');
        if (row.action === 'result') assert.equal(Object.hasOwn(step,'value'), name === 'outcome-data');
      }
    }
  }
});
