import type { Spec } from '../src/index.mjs';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { analyzeSpec } from '../src/analysis.mjs';
import { compileSpec } from '../src/compiler.mjs';
import { analyzeBoundaries, analyzeFormalization, parseFeature, simulate } from '../src/index.mjs';
import {
  conditionPaths, evaluateCondition, expressionType, validateCondition, validateExpression,
} from '../src/conditions.mjs';

const path = (name: string) => ({ path: name });
const rows = path('arg.rows');
const options = { resolvePath: (name: string) => ({
  'arg.rows': 'array', 'arg.rows.0': 'object', 'arg.rows.0.values': 'array', 'arg.rows.0.values.0': 'number',
  'arg.rows.0.label': 'string', 'arg.rows.0.active': 'boolean',
  'arg.tuple': 'array', 'arg.tuple.0': 'string', 'arg.tuple.1': 'number',
})[name] };

test('if с is проверяет только достижимые типы и исполняет обе возможные ветви', async t => {
  const root = await mkdtemp(join(tmpdir(), 'spec-if-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'test.tsp'), `import "@spec-validation/contracts";
    using Spec; namespace App;
    model Batch { ids: string[]; }
    const values = #{path: "arg.values"};
    const isList = #{\`is\`: #[values, "array"]};
    const positive = #{gt: #[#{count: values}, 0]};
    const batch = #{gt: #[#{count: #{path:"arg.values.ids"}}, 0]};
    @ensures(#{\`if\`: #[isList, positive, true]})
    op single(values: Batch): void;
    @ensures(#{\`if\`: #[isList, positive, batch]})
    op mixed(values: Batch | string[]): void;
    @ensures(#{\`if\`: #[isList, positive, #{gt: #[#{length: values}, 0]}]})
    op many(values: string[]): void;
    @ensures(#{\`if\`: #[isList, #{count: values}, true]})
    op unreachableNumber(values: Batch): void;`);
  const ir = await compileSpec({ root, entries: ['test.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);
  const run = (op: string, value: unknown, expected?: string) => {
    const parsed = parseFeature(`Feature: Collections
      Scenario: Choose a branch
        When I call App.${op}(values=${JSON.stringify(value)}) as p
        Then p is void`);
    assert.deepEqual(parsed.diagnostics, []);
    const result = simulate(ir, parsed.scenarios[0]);
    assert.deepEqual(result.diagnostics.map(d => d.code), expected ? [expected] : []);
    if (!expected) assert.equal(result.scenario.status, 'passed');
  };
  run('single', { ids: [] });
  run('mixed', { ids: ['x'] });
  run('mixed', ['x']);
  run('mixed', [], 'POSTCONDITION_FAILED');
  run('mixed', { ids: [] }, 'POSTCONDITION_FAILED');
  run('many', ['x']);
  run('unreachableNumber', { ids: [] });
});

test('уточнение типа в if не скрывает ошибки путей, формы и достижимых выражений', () => {
  const value = path('arg.value'), is = { is: [value, 'array'] };
  const count = (v: unknown) => ({ gt: [{ count: v }, 0] });
  const check = (type, yes, no, expected, test = is) => {
    const ir = { types: [
      { id: 'Batch', kind: 'Model', properties: [{ name: 'ids', type: 'List' }] },
      { id: 'List', kind: 'Array', element: 'string' },
      { id: 'Either', kind: 'Union', variants: ['List', 'Batch'] },
      { id: 'Several', kind: 'Union', variants: ['List', 'Batch', 'string'] },
    ], operations: [{ id: 'run', parameters: [{ name: 'value', type }], returns: ['void'] }],
    rules: [{ id: 'r', owner: 'run', kind: 'ensures', args: [{ if: [test, yes, no] }] }] };
    const { diagnostics } = analyzeSpec(ir);
    assert.deepEqual(diagnostics.map(d => d.code), expected ? [expected] : [], JSON.stringify(ir.rules));
  };
  const size = count(value), length = { gt: [{ length: value }, 0] };
  check('Batch', size, true);
  check('List', size, length);
  check('Either', size, count(path('arg.value.ids')));
  check('Either', size, size, 'condition.type');
  check('Several', size, size, 'condition.type');
  check('unknown', size, size, 'condition.type');
  check('Either', length, true, 'condition.type');
  check('Either', { count: value }, true, 'condition.type');
  check('Either', count(path('arg.value.ids')), true, 'condition.path');
  check('Either', true, { exists: path('arg.value.0') }, 'condition.path');
  check('Batch', true, size, 'condition.type');
  check('List', length, true, 'condition.type');
  check('Batch', { missingOperator: value }, true, 'condition.operator');
  check('Batch', { eq: [value] }, true, 'condition.arity');
  check('Batch', { malformed: true, expression: true }, true, 'condition.shape');
  check('Batch', count(path('arg.value.typo')), true, 'condition.path');
  check('Batch', { let: ['b', value, count(path('b.typo'))] }, true, 'condition.path');
  check('Batch', { let: ['n', 1, count(path('n'))] }, true, 'condition.type');
  check('Batch', { let: ['n', 1, { if: [{ is: [path('n'), 'array'] }, count(path('n')), true] }] }, true);
  check('Either', { let: ['alias', value, count(path('alias.ids'))] }, true, 'condition.path');
  check('Batch', { is: [value, 'Missing'] }, true, 'condition.type');
  check('Batch', size, true, 'condition.type', false);
  check('Batch', size, true, 'condition.type', { is: [value, 'Batch'] });
  check('Batch', size, true, 'condition.type', { is: [path('arg.value.ids'), 'array'] });
});

test('известные let определяют доступность аргумента в общем условии', () => {
  const mode = path('mode'), settings = path('arg.settings'), match = { eq: [settings, 'ready'] };
  const needsSettings = { ne: [mode, 'inspect'] };
  const guard = { not: { eq: [mode, 'inspect'] } };
  const shared = { and: [path('arg.enabled'), { implies: [needsSettings, match] }, { if: [guard, match, true] }] };
  const run = (name: string, value: unknown) => ({ let: ['mode', name, { let: ['options', [name], value] }] });
  const rules = [
    ['inspect', run('inspect', shared), false],
    ['save', run('save', shared), true],
    ['restore', run('restore', shared), true],
    ['saveWithoutSettings', run('save', shared), false],
    ['restoreWithoutSettings', run('restore', shared), false],
    ['withoutGuard', run('inspect', match), false],
    ['shadowed', { let: ['mode', 'inspect', run('save', shared)] }, false],
  ] as const;
  const ir: Spec = {
    types: [],
    operations: rules.map(([id, , settings]) => ({ id, returns: ['void'], parameters: [
      { name: 'enabled', type: 'boolean' }, ...(settings ? [{ name: 'settings', type: 'string' }] : []),
    ] })),
    rules: rules.map(([owner, expr]) => ({ id: owner, owner, kind: 'ensures', args: [expr] })),
  };
  const { diagnostics } = analyzeSpec(ir);
  assert.ok(diagnostics.every(d => d.code === 'condition.path' && d.message.includes('arg.settings')));
  assert.deepEqual([...new Set(diagnostics.map(d => d.owner))],
    ['saveWithoutSettings', 'restoreWithoutSettings', 'withoutGuard', 'shadowed']);
  assert.deepEqual(conditionPaths(rules[0][1]), ['arg.enabled']);
  assert.deepEqual(conditionPaths(rules[1][1]), ['arg.enabled', 'arg.settings']);
  assert.equal(evaluateCondition(rules[0][1], { arg: { enabled: true } }), true);
  assert.equal(evaluateCondition(rules[1][1], { arg: { enabled: true, settings: 'other' } }), false);
});

test('короткое замыкание оставляет предыдущие операнды, а неизвестность не скрывает путь', () => {
  const mode = path('mode'), flag = path('arg.flag'), missing = path('arg.missing');
  const eq = { eq: [mode, 'read'] }, ne = { ne: [mode, 'read'] };
  const wrap = (body: unknown) => ({ let: ['mode', 'read', body] });
  const options = { resolvePath: (p: string, mode?: string) => p === 'arg.flag' ? 'boolean' :
    mode === 'kinds' ? [] : assert.fail('Путь должен быть недостижимым: ' + p) };
  for (const expression of [
    wrap({ or: [flag, eq, missing] }),
    wrap({ not: { and: [flag, ne, missing] } }),
    wrap({ implies: [{ xor: [eq, true] }, missing] }),
    { let: ['cfg', { literal: { mode: 'read' } }, { implies: [{ ne: [path('cfg.mode'), 'read'] }, missing] }] },
  ]) {
    assert.deepEqual(validateCondition(expression, options), []);
    assert.ok(!conditionPaths(expression).includes('arg.missing'));
    assert.equal(evaluateCondition(expression), true);
  }
  const nested = { let: ['mode', { let: ['unused', flag, 'read'] }, { if: [ne, missing, flag] }] };
  assert.deepEqual(validateCondition(nested, options), []);
  assert.deepEqual(conditionPaths(nested), ['arg.flag']);
  assert.equal(evaluateCondition(nested, { arg: { flag: true } }), true);
  assert.equal(evaluateCondition(nested), null);
  const inactiveCall = { define: [{ name: 'getFlag', params: [], body: missing }, wrap({ if: [ne, { call: ['getFlag'] }, flag] })] };
  assert.deepEqual(conditionPaths(inactiveCall), ['arg.flag']);
  const activeCall = { define: [inactiveCall.define[0], wrap({ if: [eq, { call: ['getFlag'] }, flag] })] };
  assert.deepEqual(conditionPaths(activeCall), ['arg.missing']);
  for (const expression of [
    wrap({ or: [missing, eq] }),
    wrap({ not: { and: [missing, ne] } }),
    { let: ['mode', flag, { implies: [eq, missing] }] },
    wrap({ implies: [{ let: ['unused', flag, ne] }, missing] }),
    { let: ['values', ['read'], { implies: [{ eq: [path('values.1'), 'read'] }, missing] }] },
    { define: [{ name: 'getFlag', params: [], body: missing },
      { and: [{ or: [true, { call: ['getFlag'] }] }, { call: ['getFlag'] }] }] },
  ]) {
    assert.throws(() => validateCondition(expression, options), /arg\.missing/);
  }
  for (const [bad, code] of [
    [{ unrecognized: missing }, 'condition.operator'],
    [{ eq: [missing] }, 'condition.arity'],
    [{ path: 'unbound.field' }, 'condition.path'],
    [{ path: 'arg.__proto__.field' }, 'condition.path'],
    [{ not: 'text' }, 'condition.type'],
  ] as const) {
    assert.equal(validateCondition(wrap({ implies: [ne, bad] }), options)[0]?.code, code);
  }
  let deep: unknown = true;
  for (let i = 0; i < 65; i++) deep = { not: deep };
  assert.equal(validateCondition(wrap({ implies: [ne, deep] }), options)[0]?.code, 'condition.limit');
});

test('проекция значения из if не требует поле недостижимого источника', () => {
  const expr = { let: ['mode', true, { let: ['selected', { if: [path('mode'), path('arg.active'), path('arg.inactive')] },
    { exists: path('selected.id') }] }] };
  const spec = (activeId: boolean): Spec => ({
    types: [
      { id: 'Active', kind: 'Model', properties: activeId ? [{ name: 'id', type: 'string' }] : [] },
      { id: 'Inactive', kind: 'Model', properties: [] },
    ],
    operations: [{ id: 'run', returns: ['void'], parameters: [
      { name: 'active', type: 'Active' }, { name: 'inactive', type: 'Inactive' },
    ] }],
    rules: [{ id: 'rule', owner: 'run', kind: 'ensures', args: [expr] }],
  });
  assert.deepEqual(analyzeSpec(spec(true)).diagnostics, []);
  assert.deepEqual(conditionPaths(expr), ['arg.active', 'arg.active.id']);
  const { diagnostics } = analyzeSpec(spec(false));
  assert.deepEqual(diagnostics.map(d => d.code), ['condition.path']);
  assert.match(diagnostics[0].message, /arg\.active\.id/);
});

test('пропущенная проверка под известной охраной не засчитывается как формализация', () => {
  const flag = path('arg.enabled');
  const rule = (owner: string, mode: string, field: string) => ({ id: owner, owner, kind: 'ensures', args: [
    { let: ['ignored', path('arg.enabled'), { let: ['mode', mode, {
      implies: [{ ne: [path('mode'), 'inspect'] }, path(field)],
    }] }] },
  ] });
  const tautology = (owner: string, branch: unknown) => ({ id: owner, owner, kind: 'ensures', args: [
    { let: ['mode', 'inspect', { if: [{ eq: [path('mode'), 'inspect'] }, branch, path('arg.missing')] }] },
  ] });
  const ir: Spec = {
    types: [],
    operations: ['vacuous', 'identity', 'excludedMiddle', 'effective'].map(id => ({ id, returns: ['void'], parameters: [
      { name: 'enabled', type: 'boolean' },
    ] })),
    rules: [rule('vacuous', 'inspect', 'arg.missing'), tautology('identity', { eq: [flag, flag] }),
      tautology('excludedMiddle', { or: [flag, { not: flag }] }), rule('effective', 'save', 'arg.enabled')],
  };
  const { diagnostics } = analyzeSpec(ir);
  assert.deepEqual(diagnostics, []);
  const { operations } = analyzeFormalization(ir, diagnostics);
  assert.deepEqual(operations.evidence.map(x => x.id), ['effective']);
  assert.deepEqual(operations.missing.map(x => [x.id, x.reason]),
    ['vacuous', 'identity', 'excludedMiddle'].map(id => [id, 'no-checkable-rule']));
});

test('отсутствующий источник не скрывает тип выбранной ветви', async t => {
  const ir = await compileBranches(t, `
    enum Sites { next }
    const values = #{let: #["mode", "take", #{\`if\`: #[#{eq: #[#{path: "mode"}, "take"]},
      #{path: "arg.values"}, #{path: "arg.context"}]}]};
    const mapped = #{let: #["mode", "take", #{\`if\`: #[#{eq: #[#{path: "mode"}, "take"]},
      #{map: #[#{path: "arg.values"}, #{path: "item"}]},
      #{map: #[#{path: "arg.context"}, #{path: "item"}]}]}]};
    op take(value: string): void;
    @call(Sites.next, take, {forEach: typeof values, parameter: take::parameters.value})
    op run(values: string[]): void;
    @call(Sites.next, take, {forEach: typeof mapped, parameter: take::parameters.value})
    op runMapped(values: string[], other: string[], numbers: int32[], enabled: boolean,
      optionalStrings?: string[], optionalNumbers?: int32[]): void;
  `);
  const { data } = analyzeSpec(ir);
  assert.ok(data.hasDirectedEdge('App.run::parameters.values', 'App.take::parameters.value'));
  assert.ok(data.hasDirectedEdge('App.runMapped::parameters.values', 'App.take::parameters.value'));

  const mapped = (name: string) => ({ map: [path('arg.' + name), path('item')] });
  const mappedRule = ir.rules.find(rule => rule.kind === 'call' && rule.owner === 'App.runMapped')!;
  const checkMapped = (condition: unknown, other: string, code?: string) => {
    const forEach = { if: [condition, mapped('values'), mapped(other)] };
    const rule = { ...mappedRule, args: [...mappedRule.args.slice(0, 2), { ...mappedRule.args[2], forEach }] };
    const { diagnostics } = analyzeSpec({ ...ir, rules: ir.rules.map(current => current === mappedRule ? rule : current) });
    assert.deepEqual(diagnostics.map(issue => [issue.code, issue.rule]), code ? [[code, rule.id]] : []);
  };
  checkMapped(path('arg.enabled'), 'other');
  checkMapped(path('arg.enabled'), 'context', 'call.collection');
  checkMapped(path('arg.enabled'), 'numbers', 'call.element');
  checkMapped(true, 'numbers', 'call.element');
  checkMapped(true, 'optionalStrings');
  checkMapped(true, 'optionalNumbers', 'call.element');
  checkMapped(path('arg.enabled'), 'optionalStrings', 'call.collection');

  const invalid: Spec = {
    types: [
      { id: 'Envelope', kind: 'Model', properties: [{ name: 'detail', type: 'Detail' }] },
      { id: 'Detail', kind: 'Model', properties: [{ name: 'n', type: 'int32' }] },
      { id: 'OtherEnvelope', kind: 'Model', properties: [{ name: 'detail', type: 'OtherDetail' }] },
      { id: 'OtherDetail', kind: 'Model', properties: [] },
    ],
    operations: [{ id: 'run', returns: ['void'], parameters: [
      { name: 'n', type: 'int32' }, { name: 'active', type: 'Envelope' }, { name: 'inactive', type: 'OtherEnvelope' },
    ] }],
    rules: [],
  };
  const choose = (yes: unknown, no: unknown) => ({ if: [path('mode'), yes, no] });
  const projection = { let: ['row', choose(path('arg.active'), path('arg.inactive')),
    { let: ['detail', path('row.detail'), path('detail.n')] }] };
  for (const expression of [
    choose(path('arg.n'), path('arg.context')),
    choose(path('arg.n'), { exists: path('arg.context') }),
    projection,
    { not: projection },
  ]) {
    const rule = { id: 'rule', owner: 'run', kind: 'requires', args: [{ let: ['mode', true, expression] }] };
    assert.deepEqual(analyzeSpec({ ...invalid, rules: [rule] }).diagnostics.map(d => d.code), ['condition.type']);
  }
});

test('у недостижимого обхода записи нет пути элемента, а у варианта-массива он есть', async t => {
  const ir = await compileBranches(t, `
    model Note { label: string; }
    const x = #{path:"x"};
    const list = #{\`is\`:#[x,"array"]};
    const known = #{eq:#[#{path:"x.label"},"ok"]};
    const found = #{anyOf:#[x,#{eq:#[#{path:"item"},"ok"]}]};
    @invariant(#{let:#["x",#{path:"self.note"},#{\`if\`:#[list,found,known]}]})
    model Envelope { note: Note; }
    op send(envelope: Envelope):void;
    const visit = #{name:"visit", params:#["x"], body:#{\`if\`:#[list,
      #{anyOf:#[x,#{call:#["visit",#{path:"item"}]}]},known]}};
    const valid = #{define:#[visit,#{call:#["visit",#{path:"arg.data"}]}]};
    @ensures(valid) op single(data:Note):void;
    @ensures(valid) op mixed(data:Note | Note[]):void;`);
  checkBranch(ir, 'send(envelope={"note":{"label":"ok"}})', 'void');
  checkBranch(ir, 'single(data={"label":"ok"})', 'void');
  checkBranch(ir, 'mixed(data=[{"label":"ok"}])', 'void');
  checkBranch(ir, 'mixed(data=[{"label":"other"}])', 'void', 'POSTCONDITION_FAILED');
});

test('в исключённой ветви проверяются явные пути, настоящие массивы и форма тела', () => {
  const data = path('arg.data'), x = path('x'), item = path('item');
  const guard = { is: [x, 'array'] };
  const any = (source: unknown) => ({ anyOf: [source, { exists: item }] });
  const check = (body, expected, address, type = 'Box') => {
    const expr = { let: ['x', data, { if: [guard, body, true] }] };
    const { diagnostics } = analyzeSpec({
      types: [
        { id: 'Box', kind: 'Model', properties: [{ name: 'rows', type: 'List' }, { name: 'byId', type: 'Index' }] },
        { id: 'Index', kind: 'Record', element: 'Box' },
        { id: 'List', kind: 'Array', element: 'Box' },
        { id: 'Either', kind: 'Union', variants: ['Box', 'List'] },
      ],
      operations: [{ id: 'read', parameters: [{ name: 'data', type }], returns: ['void'] }],
      rules: [{ id: 'r', owner: 'read', kind: 'ensures', args: [expr] }],
    });
    assert.deepEqual(diagnostics.map(d => d.code), expected ? [expected] : [], JSON.stringify(body));
    if (address) assert.ok(diagnostics[0].message.endsWith(address), diagnostics[0].message);
  };
  check({ forAll: [x, any(item)] });
  check(any({ filter: [x, true] }));
  check({ anyOf: [x, { eq: [item, path('x.typo')] }] }, 'condition.path', 'arg.data.typo');
  check({ exists: path('x.0') }, 'condition.path', 'arg.data.0');
  check({ exists: { at: [x, 0] } }, 'condition.path', 'arg.data.0');
  check({ anyOf: [x, { badOperator: item }] }, 'condition.operator');
  check({ anyOf: [x, { eq: [item] }] }, 'condition.arity');
  const typo = { exists: path('item.typo') };
  check({ anyOf: [path('x.rows'), typo] }, 'condition.path', 'arg.data.rows.0.typo');
  check({ anyOf: [{ entries: path('x.byId') }, { exists: path('item.value.typo') }] },
    'condition.path', 'arg.data.byId.0.typo');
  check({ anyOf: [x, typo] }, 'condition.path', 'arg.data.0.typo', 'Either');
});

test('функция внутри исключённой ветви не запрашивает элемент ни у одного источника', () => {
  const value = path('v'), a = path('arg.a'), b = path('arg.b'), flag = path('arg.flag');
  const fn = { name: 'lookup', params: ['rows'], body: { anyOf: [path('rows'), { exists: path('item.name') }] } };
  const test = (data: unknown) => ({ let: ['v', data, { if: [{ is: [value, 'array'] }, { call: ['lookup', value] }, true] }] });
  const expr = { define: [fn, { and: [test(a), test({ if: [flag, a, b] })] }] };
  const seen = [];
  const schema = { resolvePath(name: string) { seen.push(name); return name === flag.path ? 'boolean' : 'object'; } };
  assert.deepEqual(validateCondition(expr, schema), []);
  assert.deepEqual(seen, ['arg.a', 'arg.flag', 'arg.b']);
  assert.ok(conditionPaths(expr).includes('arg.a.0.name'));
});

test('после is элемент массива и значение словаря проверяются по своим вариантам', async t => {
  const ir = await compileBranches(t, `
    model Row { id: string; rows: Row[]; }
    model Tag { label: string; rows: Tag[]; }
    const x = #{path:"arg.data"};
    const list = #{\`is\`:#[x,"array"]};
    const valid = #{\`if\`:#[list,#{anyOf:#[x,#{exists:#{path:"item.id"}}]},true]};
    @ensures(valid) op keyed(data:Row[] | Record<Tag>):void;
    @ensures(valid) op plain(data:Row[] | Tag):void;
    @ensures(valid) op text(data:Row[] | Record<string>):void;
    @ensures(valid) op choose(data:Row[] | Record<Tag>, other:string | Record<Tag>, pick:boolean):void;`);
  const data = path('arg.data'), list = { is: [data, 'array'] };
  const each = (source: unknown, field: string) => ({ anyOf: [source, { exists: path('item.' + field) }] });
  const check = (op, yes, no, code) => checkExpression({
    ...ir, rules: ir.rules.filter(rule => rule.owner === 'App.' + op),
  }, { if: [list, yes, no] }, code);
  for (const op of ['keyed', 'plain']) {
    checkBranch(ir, op + '(data=[{"id":"a","rows":[]}])', 'void');
    check(op, each(data, 'label'), true, 'condition.path');
  }
  const nested = (field: string) => ({ forAll: [{ filter: [data, true] }, 'row',
    { let: ['v', path('row'), each(path('v.rows'), field)] }] });
  check('keyed', nested('id'), each({ entries: data }, 'value.label'));
  check('keyed', nested('label'), true, 'condition.path');
  check('keyed', true, each({ entries: data }, 'value.id'), 'condition.path');
  check('text', { anyOf: [data, { gt: [{ length: path('item') }, 0] }] }, true, 'condition.type');
  const selected = { if: [path('arg.pick'), data, path('arg.other')] };
  const v = path('v'), choice = { ...ir, rules: ir.rules.filter(rule => rule.owner === 'App.choose') };
  const read = (field: string) => ({ let: ['v', selected, { if: [{ is: [v, 'array'] }, each(v, field), true] }] });
  checkExpression(choice, read('id'));
  checkExpression(choice, read('label'), 'condition.path');
});

test('is уточняет массив результата в истории и сохраняет проверку поля элемента', async t => {
  const ir = await compileBranches(t, `
    enum S { children }
    model Child { id:string; hidden:boolean; }
    model Unavailable { parent:string; }
    op children(parent:string):Child[] | Unavailable;
    const value = #{path:"read.result"};
    const visible = #{map: #[#{path:"history.App.S.children"}, "read",
      #{\`if\`: #[#{\`is\`: #[value, "array"]},
        #{map: #[#{filter: #[value, #{not: #{path:"item.hidden"}}]}, #{path:"item.id"}]}, #[]]}]};
    @call(S.children,children,{forEach:"arg.parents",parameter:children::parameters.parent})
    @ensures(#{eq: #[visible, #{path:"arg.visible"}]})
    op run(parents:string[], visible:string[][]):void;`);
  const feature = parseFeature(`Feature: History
    Scenario: Navigation
      When I call App.run(parents=["a","b"],visible=[["ok"],[]]) as p
      And I call App.children(parent="a") as a at p.App.S.children
      Then a is App.Child[] = [{"id":"ok","hidden":false},{"id":"skip","hidden":true}]
      When I call App.children(parent="b") as b at p.App.S.children
      Then b is App.Unavailable = {"parent":"b"}
      And p is void`);
  assert.deepEqual(feature.diagnostics, []);
  const outcome = simulate(ir, feature.scenarios[0]);
  assert.deepEqual(outcome.diagnostics, []);
  assert.equal(outcome.scenario.status, 'passed');

  const condition = ir.rules.find(rule => rule.kind === 'ensures')!;
  condition.args[0].eq[0].map[2].if[1].map[0].filter[1].not.path = 'item.hiddden';
  const { diagnostics } = analyzeSpec(ir);
  assert.deepEqual(diagnostics.map(d => [d.code, d.rule]), [['condition.path', condition.id]]);
  assert.match(diagnostics[0].message, /history\.App\.S\.children\.0\.result\.0\.hiddden/);
});

test('ветви if не меняют тип соседнего выражения и одноимённой внутренней переменной', () => {
  const value = path('arg.value'), x = path('x');
  const count = (v: unknown) => ({ gt: [{ count: v }, 0] });
  const array = (v: unknown) => ({ is: [v, 'array'] });
  const schema = { resolvePath: (name: string) => ({ 'arg.value': 'object', 'arg.rows': 'array', 'arg.rows.0': 'string' })[name] };
  const safe = { let: ['x', value, { if: [array(x), count(x), true] }] };
  assert.deepEqual(validateCondition(safe, schema), []);
  const shadow = { let: ['x', rows, { if: [array(x), { forAll: [rows, 'x', count(x)] }, true] }] };
  const sibling = { and: [safe, count(value)] };
  for (const expr of [shadow, sibling]) {
    assert.deepEqual(validateCondition(expr, schema).map(d => d.code), ['condition.type']);
  }
});

test('квантор, let и параметры функции проецируются в путь элемента модели', () => {
  const fn = { name: 'active', params: ['row'], body: path('row.active') };
  const enabled = { call: ['active', path('item')] };
  const expr = { define: [fn, { let: ['list', rows,
    { forAll: [path('list'), { implies: [enabled,
      { anyOf: [path('item.values'), 'n', { gt: [path('n'), 0] }] }] }] }] }] };
  assert.deepEqual(validateCondition(expr, options), []);
  assert.deepEqual(conditionPaths(expr), [
    'arg.rows', 'arg.rows.0', 'arg.rows.0.active', 'arg.rows.0.values', 'arg.rows.0.values.0',
  ]);
  const bad = { define: [{ ...fn, body: path('row.label') }, { forAll: [rows, enabled] }] };
  assert.equal(validateCondition(bad, options)[0].code, 'condition.type');
});

test('преобразования сохраняют типы элементов, в том числе у вложенных массивов', () => {
  const filtered = { filter: [rows, path('item.active')] };
  const values = { flatMap: [filtered, 'row', path('row.values')] };
  const mapped = { map: [filtered, path('item.label')] };
  const grouped = { groupBy: [rows, path('item.label')] };
  const group = { forAll: [grouped, { anyOf: [path('item.items'), 'row', path('row.active')] }] };
  assert.deepEqual(validateCondition(group, options), []);
  assert.ok(conditionPaths(group).includes('arg.rows.0.active'));
  assert.equal(expressionType({ at: [values, 0] }, options), 'number');
  assert.equal(expressionType({ at: [path('arg.tuple'), 1] }, options), 'number');
  assert.equal(expressionType({ at: [['a', 1], 0] }), 'string');
  assert.deepEqual(validateExpression({ sum: values }, options), []);
  for (const bad of [{ sum: mapped }, { sum: [1, 'a'] }, { acyclic: rows }, { cartesian: values },
    { concat: values }, { anyOf: [values, path('item')] },
    { filter: [rows, path('item.label')] }, { map: [rows, { length: path('item.active') }] }]) {
    assert.equal(validateExpression(bad, options)[0].code, 'condition.type');
  }
});

test('выбор ветви, свёртка, граф и литеральный ключ сохраняют проверку пути', () => {
  const y = path('arg.y'), z = path('arg.z'), edges = path('arg.edges');
  const types = {
    'arg.y': 'object', 'arg.z': 'object', 'arg.rows': 'array', 'arg.rows.0': 'object',
    'arg.edges': 'array', 'arg.edges.0': 'array', 'arg.edges.0.0': 'object',
  };
  for (const [source, expected] of [
    [{ if: [true, y, z] }, ['arg.y.typo', 'arg.z.typo']],
    [{ reduce: [rows, y, path('item')] }, ['arg.y.typo', 'arg.rows.0.typo']],
    [{ at: [{ descendants: [edges, y] }, 0] }, ['arg.edges.0.0.typo']],
  ]) {
    const seen = [];
    const expr = { let: ['x', source, { absent: { get: [path('x'), { literal: 'typo' }] } }] };
    validateCondition(expr, { resolvePath(p: string) { seen.push(p); return types[p]; } });
    assert.deepEqual(seen.filter(p => p.endsWith('.typo')), expected);
  }
  const unsafe = { get: [y, { literal: 'constructor' }] };
  assert.equal(validateExpression(unsafe)[0].code, 'condition.path');
});

test('TypeSpec const переиспользуется, опечатка в absent над связанным элементом обнаруживается', async t => {
  const root = await mkdtemp(join(tmpdir(), 'spec-expression-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'test.tsp'), `import "@spec-validation/contracts";
using Spec;
namespace Demo;

model Line { quantity: int32; }
model Order { lines: Line[]; }
const positive = #{
  name: "positive", params: #["n"],
  body: #{gt: #[#{path: "n"}, 0]}
};
@requires(#{define: #[positive, #{call: #["positive", #{path: "arg.quantity"}]}]})
op add(quantity: int32): void;

@requires(#{define: #[positive, #{forAll: #[#{path: "arg.rows"}, "row",
  #{forAll: #[#{path: "row.lines"}, #{call: #["positive", #{path: "item.quantity"}]}]}
]}]})
op save(rows: Order[]): void;`);
  const ir = await compileSpec({ root, entries: ['test.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);
  const rule = ir.rules.find(row => row.owner === 'Demo.save');
  for (const quantity of [0, 1]) {
    assert.equal(evaluateCondition(rule.args[0], { arg: { rows: [{ lines: [{ quantity }] }] } }), quantity > 0);
  }
  const lines = { flatMap: [rows, path('item.lines')] };
  for (const source of [lines, { filter: [lines, true] }, { map: [lines, path('item')] }]) {
    const expr = { forAll: [source, 'line', { absent: path('line.quantitty') }] };
    const bad = analyzeSpec({ ...ir, rules: [{ ...rule, args: [expr] }] });
    const error = bad.diagnostics.find(d => d.code === 'condition.path');
    assert.match(error?.message ?? '', /arg\.rows\.0\.lines\.0\.quantitty/);
  }
});

async function compileBranches(t: TestContext, body: string) {
  const root = await mkdtemp(join(tmpdir(), 'spec-branches-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'test.tsp'), 'import "@spec-validation/contracts"; using Spec; namespace App;\n' + body);
  const ir = await compileSpec({ root, entries: ['test.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);
  return ir;
}

function checkBranch(ir: Spec, call: string, result: string, code?: string) {
  const feature = parseFeature('Feature: Branches\nScenario: Choice\nWhen I call App.' +
    call + ' as p\nThen p is ' + result);
  assert.deepEqual(feature.diagnostics, []);
  const run = simulate(ir, feature.scenarios[0]);
  assert.deepEqual(run.diagnostics.map(d => d.code), code ? [code] : []);
  if (!code) assert.equal(run.scenario.status, 'passed');
  return run.scenario;
}

function checkExpression(ir: Spec, expr: unknown, expected?: string) {
  const rule = { ...ir.rules[0], args: [expr] };
  const { diagnostics } = analyzeSpec({ ...ir, rules: [rule] });
  assert.deepEqual(diagnostics.map(d => d.code), expected ? [expected] : [], JSON.stringify(expr));
}

test('if по локальному числу одинаково проверяется до вычисления и со схемой операции', async t => {
  const ir = await compileBranches(t, `
    const x = #{path:"x"};
    const ok = #{\`if\`:#[#{\`is\`:#[x,"array"]}, #{gt:#[#{count:x},0]}, true]};
    @ensures(#{let:#["x",1,ok]})
    @ensures(#{let:#["x",#{add:#[1,2]},ok]})
    op run():void;`);
  checkBranch(ir, 'run()', 'void');
  for (const { args: [expr] } of ir.rules) {
    assert.deepEqual(validateCondition(expr), []);
    assert.equal(evaluateCondition(expr), true);
    const bad = structuredClone(expr);
    bad.let[2].if[0].is[1] = 'number';
    checkExpression(ir, bad, 'condition.type');
    assert.deepEqual(validateCondition(bad).map(d => d.code), ['condition.type']);
  }
});

test('каждое достижимое сравнение требует двух строк или двух чисел', async t => {
  const ir = await compileBranches(t, `
    model Marker {}
    const x = #{path:"arg.x"};
    @ensures(#{\`if\`:#[#{\`is\`:#[x,"object"]},true,
      #{\`if\`:#[#{\`is\`:#[x,"string"]},#{ge:#[x,"a"]},#{gt:#[x,0]}]}]})
    op run(x:int32 | string | Marker):void;`);
  for (const value of ['1', '"ab"', '{}']) checkBranch(ir, 'run(x=' + value + ')', 'void');
  checkBranch(ir, 'run(x=0)', 'void', 'POSTCONDITION_FAILED');
  const x = path('arg.x'), guard = (test: unknown) => ({ if: [{ is: [x, 'object'] }, true, test] });
  for (const op of ['lt', 'le', 'gt', 'ge']) {
    checkExpression(ir, guard({ [op]: [x, 0] }), 'condition.type');
    checkExpression(ir, guard({ [op]: ['a', x] }), 'condition.type');
    checkExpression(ir, guard({ [op]: [x, x] }));
  }
});

test('уточнённый тип аргумента сохраняется в let и в параметре функции', async t => {
  const ir = await compileBranches(t, `
    const x = #{path:"arg.x"};
    const valid = #{gt:#[#{count:#{path:"v"}},0]};
    @ensures(#{\`if\`:#[#{\`is\`:#[x,"array"]},#{let:#["v",x,valid]},true]})
    @ensures(#{define:#[#{name:"check",params:#["v"],body:valid},
      #{\`if\`:#[#{\`is\`:#[x,"array"]},#{call:#["check",x]},true]}]})
    op run(x:string[] | string):void;`);
  checkBranch(ir, 'run(x=["a"])', 'void');
  checkBranch(ir, 'run(x="a")', 'void');
  checkBranch(ir, 'run(x=[])', 'void', 'POSTCONDITION_FAILED');
  for (const { args: [expr] } of ir.rules) {
    checkExpression(ir, JSON.parse(JSON.stringify(expr).replace('"count"', '"length"')), 'condition.type');
  }
});

test('два квантора над одним filter независимо уточняют item и сохраняют границу', async t => {
  const ir = await compileBranches(t, `
    const x = #{path:"item"};
    const xs = #{path:"xs"};
    @ensures(#{let:#["xs",#{filter:#[#{path:"arg.x"},true]},
      #{forAll:#[xs,#{\`if\`:#[#{\`is\`:#[x,"string"]},
        #{forAll:#[xs,#{\`if\`:#[#{\`is\`:#[x,"array"]},#{gt:#[#{count:x},0]},true]}]},true]}]}]})
    op run(x:(int32[] | string)[]):void;`);
  const scenario = checkBranch(ir, 'run(x=[[1],"s"])', 'void');
  checkBranch(ir, 'run(x=[[],"s"])', 'void', 'POSTCONDITION_FAILED');
  checkBranch(ir, 'run(x=[[]])', 'void');
  const boundaries = analyzeBoundaries(ir, [scenario]);
  assert.deepEqual(boundaries.unsupported, []);
  const points = boundaries.points.filter(p => p.path === 'item');
  assert.deepEqual(points.map(p => p.value), [-1, 0, 1]);
  assert.deepEqual(points.map(p => p.evidence.length), [0, 0, 1]);
  const bad = JSON.parse(JSON.stringify(ir.rules[0].args[0]).replace('"count"', '"length"'));
  checkExpression(ir, bad, 'condition.type');
});

test('is учитывает проверенное поле варианта через функцию, let и выбор позиции кортежа', async t => {
  const ir = await compileBranches(t, `
    model Numbered { tag:"numbered"; code:int32; }
    model Named { tag:"named"; code:string | { label:string }; }
    model Entry { scope:"single"; data:Numbered | Named; }
    const key = #{name:"key", params:#["x"], body:#{\`if\`:#[
      #{eq:#[#{path:"x.scope"}, "single"]}, #[#{path:"x.data.tag"}], #["other"]
    ]}};
    const code = #{path:"entry.data.code"};
    const named = #{\`if\`:#[#{\`is\`:#[code,"object"]},true,#{eq:#[#{indexOf:#[code,"a"]},0]}]};
    const accept = #{name:"accept", params:#["entry"], body:#{let:#["keyParts",
      #{call:#["key",#{path:"entry"}]},
      #{and:#[
        #{eq:#[#{path:"entry.scope"},"single"]},
        #{\`if\`:#[#{eq:#[#{path:"keyParts.0"},"numbered"]},true,named]}
      ]}
    ]}};
    @ensures(#{define:#[key,#{define:#[accept,#{forAll:#[#{path:"arg.rows"},#{call:#["accept",#{path:"item"}]}]}]}]})
    op check(rows:Entry[]):void;`);
  const check = (tag, code, error) => {
    const rows = [{ scope: 'single', data: { tag, code } }];
    checkBranch(ir, 'check(rows=' + JSON.stringify(rows) + ')', 'void', error);
  };
  check('numbered', 2);
  check('named', { label: 'x' });
  check('named', 'abc');
  check('named', 'bcd', 'POSTCONDITION_FAILED');
  const code = path('item.data.code'), tag = path('item.data.tag');
  const named = { if: [{ is: [code, 'object'] }, true, { eq: [{ indexOf: [code, 'a'] }, 0] }] };
  const when = (test: unknown, other: unknown = named) => ({ if: [test, true, other] });
  const byTag = when({ eq: [tag, 'numbered'] });
  const verify = (expr, expected = ['condition.type'], types = ir.types) => {
    const rule = { ...ir.rules[0], args: [{ forAll: [rows, expr] }] };
    assert.deepEqual(analyzeSpec({ ...ir, types, rules: [rule] }).diagnostics.map(d => d.code), expected);
  };
  verify(byTag, []);
  verify(named);
  verify(when({ eq: [tag, 'named'] }));
  verify(when({ eq: [path('item.scope'), 'numbered'] }));
  verify(when({ eq: [tag, 'numbered'] }, { forAll: [rows, named] }));
  const optional = ir.types.map(t => t.id !== 'App.Numbered' ? t : { ...t,
    properties: t.properties.map(f => f.name === 'tag' ? { ...f, optional: true } : f) });
  verify(byTag, ['condition.type'], optional);
});

test('if объединяет массив подтипа и необязательный массив базовой модели', async t => {
  const ir = await compileBranches(t, `
    model Base { n:int32; }
    model Label extends Base { kind:"text"; label:string; }
    model Failure { backup?:Base[]; }
    model Other { label:string; }
    const failed = #{\`is\`:#[#{path:"result"},"object"]};
    const backup = #{path:"result.backup"};
    const rows = #{\`if\`:#[failed,#{\`if\`:#[#{exists:backup},backup,#[]]},#{path:"result"}]};
    const valid = #{forAll:#[rows,#{gt:#[#{length:#{path:"item.label"}},0]}]};
    @ensures(valid)
    @ensures(#{\`if\`:#[failed,true,valid]})
    op read():Label[] | Failure;
    @ensures(#{forAll:#[rows,#{\`if\`:#[
      #{eq:#[#{path:"item.kind"},"special"]}, #{gt:#[#{path:"item.weight"},0]}, true
    ]}]})
    op grouped():(Label | { kind:"special"; weight:int32; n:int32; })[] | Failure;
    op other():Other[] | Failure;`);
  checkBranch(ir, 'read()', 'App.Label[] = [{"n":1,"kind":"text","label":"ok"}]');
  checkBranch(ir, 'read()', 'App.Failure = {}');
  checkBranch(ir, 'read()', 'App.Failure = {"backup":[{"$type":"App.Label","n":1,"kind":"text","label":"ok"}]}');
  checkBranch(ir, 'read()', 'App.Failure = {"backup":[{"n":1}]}', 'CONDITION_UNKNOWN');
  checkBranch(ir, 'read()', 'App.Failure = {"backup":[{"n":1,"label":"ok"}]}', 'RESULT_VALUE');
  const single = ir.rules.find(r => r.owner === 'App.read' && r.args[0].forAll);
  const verify = (rule, path) => {
    const diagnostics = analyzeSpec({ ...ir, rules: [rule] }).diagnostics;
    assert.ok(diagnostics.some(d => d.code === 'condition.path' && d.message.includes(path)), JSON.stringify(diagnostics));
  };
  verify({ ...single, owner: 'App.other' }, 'result.backup.0.label');
  const nested = ir.rules.find(r => r.owner === 'App.read' && r.args[0].if);
  verify({ ...nested, args: JSON.parse(JSON.stringify(nested.args).replaceAll('result.backup', 'result.typo')) }, 'result.typo');
  const grouped = ir.rules.find(r => r.owner === 'App.grouped');
  verify({ ...grouped, args: JSON.parse(JSON.stringify(grouped.args).replace('item.weight', 'item.missing')) }, 'result.0.missing');
});
