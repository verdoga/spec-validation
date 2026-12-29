import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  analyzeFormalization, compileSpec, evaluateExpression, expressionType, InputError,
  runValidation, unknown, validateExpression,
} from '@spec-validation/contracts';

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const approval = fileURLToPath(new URL('../examples/approval/', import.meta.url));
const prelude = 'import "@spec-validation/contracts"; using Spec; namespace Demo;\n';
const ids = (rows: readonly { id: string }[]) => rows.map(row => row.id).sort();

async function fixture(t: TestContext, source: string) {
  const root = await mkdtemp(join(tmpdir(), 'spec-formalization-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.tsp'), prelude + source);
  return root;
}

test('Для каждой конкретной операции нужно собственное проверяемое обязательство', async t => {
  const root = await fixture(t, `
    op empty(): void;
    @idempotent @reads("cache") op marked(): void;
    @requires(true) op constant(): void;
    @requires(#{or: #[true, #{path:"arg.ok"}]}) op trivial(ok:boolean): void;
    @requires(#{gt: #[#{path:"arg.n"}, 0]}) op take(n:int32): void;
    @ensures(#{eq: #[#{path:"result"}, "ok"]}) op answer(): string;
    @requires(#{before: #["Demo.take", "Demo.answer"]}) op finish(): void;
    @waitsFor(take) op follow(): void;
    @formalizationException("  Доступность проверяет внешний монитор  ") op ping(): void;
    interface Generic<T> { get(x:T): T; }
    interface Inherited { @formalizationException("Сторонний интерфейс") read(): string; }
    interface Alias extends Inherited {}
  `);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  assert.equal(ir.formalizationExceptions.length, 2);
  assert.ok(!ir.rules.some(rule => rule.kind === 'formalizationException'));
  const info = await runValidation({ root, stage: 'formalization' });
  assert.equal(info.ok, true, JSON.stringify(info.diagnostics));
  const { operations } = info.formalization;
  assert.equal(operations.declared, 10);
  assert.equal(operations.total, 8);
  assert.equal(operations.percent, 50);
  assert.deepEqual(ids(operations.evidence), ['Demo.answer', 'Demo.finish', 'Demo.follow', 'Demo.take']);
  assert.deepEqual(ids(operations.exempt), ['Demo.Inherited.read', 'Demo.ping']);
  const exception = operations.exempt.find(item => item.id === 'Demo.ping');
  assert.equal(exception.reason, 'Доступность проверяет внешний монитор');
  assert.equal(exception.annotation.file, 'main.tsp');
  const required = await runValidation({ root, stage: 'check', requireFormalization: true });
  assert.equal(required.ok, false);
  assert.deepEqual(required.formalization.operations, operations);
  assert.deepEqual(ids(operations.missing), ['Demo.constant', 'Demo.empty', 'Demo.marked', 'Demo.trivial']);
  assert.equal(required.diagnostics.length, 4);
  for (const { id, source, reason } of operations.missing) {
    const diagnostic = required.diagnostics.find(d => d.operation === id);
    assert.equal(diagnostic.code, 'formalization.missing');
    assert.equal(reason, id === 'Demo.empty' ? 'no-rule' : 'no-checkable-rule');
    assert.equal(source.file, 'main.tsp');
    assert.deepEqual(diagnostic.source, source);
  }
});

test('Инварианты видимых типов и полей, наследование, циклы и исключение DTO', async t => {
  const root = await fixture(t, `
    model Unused { x:string; }
    model Payload { name:string; next?:Payload; }
    @formalizationException("Формат обмена утверждён отдельно") model Envelope { data: Payload; }
    @invariant(#{gt: #[#{path:"self.n"}, 0]}) model Base { n: int32; }
    model View extends Base {}
    model Row { @invariant(#{gt: #[#{path:"self"}, 0]}) count: int32; }
    model Box<T> { item:T; }
    @requires(#{gt: #[#{count: #{path:"arg.rows"}}, 0]})
    op save(rows: Box<Row>[], meta: { view:View; }): Envelope | Row;
  `);
  const result = await runValidation({ root, stage: 'formalization', requireFormalization: true });
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  const { models, properties } = result.formalization;
  assert.deepEqual(ids(models.evidence), ['Demo.Base', 'Demo.Row', 'Demo.View']);
  assert.deepEqual(ids(models.missing), ['Demo.Box<Demo.Row>', 'Demo.Payload']);
  assert.deepEqual(ids(models.exempt), ['Demo.Envelope']);
  assert.equal(models.percent, 60);
  assert.deepEqual(ids(properties.evidence), ['Demo.Row.count']);
  assert.equal(properties.evidence[0].source.file, 'main.tsp');
  assert.deepEqual(ids(properties.missing),
    ['Demo.Base.n', 'Demo.Box<Demo.Row>.item', 'Demo.Payload.name', 'Demo.Payload.next']);
  assert.equal(properties.percent, 20);
});

test('Пустое и повторное исключения отклоняются, ошибочные правила не засчитываются', async t => {
  for (const [source, code] of [
    ['@formalizationException("   ") op ping():void;', 'formalization.reason'],
    ['@formalizationException("A") @formalizationException("B") op ping():void;', 'formalization.duplicate'],
    ['@requires(#{bogus:true}) op ping():void;', 'condition.operator'],
  ]) {
    const root = await fixture(t, source);
    const report = await runValidation({ root, stage: 'formalization', requireFormalization: true });
    assert.equal(report.ok, false);
    assert.equal(report.diagnostics[0].code, code);
    assert.equal(report.diagnostics[0].source.file, 'main.tsp');
    if (code === 'condition.operator') assert.deepEqual(ids(report.formalization.operations.missing), ['Demo.ping']);
    else assert.equal(report.formalization.reason, 'compile-error');
  }
});

test('Отключение требования правил сохраняет строгие проверки покрытия и мутаций', async () => {
  const optional = await runValidation({ root: approval, requireFormalization: false });
  assert.equal(optional.ok, true);
  assert.equal(optional.strong, true);
  assert.equal(optional.formalization.required, false);
  const checked = await runValidation({ root: approval });
  assert.equal(checked.ok, false);
  assert.deepEqual(ids(checked.formalization.operations.missing),
    ['Approval.estimated', 'Approval.notify', 'Approval.requested']);
  assert.equal(checked.formalization.operations.percent, 40);
  assert.equal(checked.coverage.operations.percent, 100);
  assert.equal(checked.mutations.detected, optional.mutations.detected);
  for (const options of [{ requireFormalization: 1 }, { stage: 'gherkin', requireFormalization: true }]) {
    await assert.rejects(runValidation({ root: approval, ...options }), InputError);
  }
});

test('CLI без сценариев, отчёт с причиной исключения и адресная ошибка', async t => {
  const root = await fixture(t, '@formalizationException("Внешний источник") op feed():void;\n');
  await writeFile(join(root, 'broken.feature'), 'not a feature');
  const command = (...extra: string[]) => spawnSync(process.execPath, [cli, '--root', root,
    '--require-formalization', '--spec-only', ...extra], { encoding: 'utf8', timeout: 30000 });
  const ok = command();
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /Исключение Demo\.feed — Внешний источник/);
  await writeFile(join(root, 'main.tsp'), prelude + 'op feed():void;');
  const failed = command('--format', 'json');
  assert.equal(failed.status, 1, failed.stderr);
  const report = JSON.parse(failed.stdout);
  assert.equal(report.coverage.reason, 'spec-only');
  assert.equal(report.diagnostics[0].code, 'formalization.missing');
  assert.deepEqual(report.diagnostics[0].source, { file: 'main.tsp', line: 2, column: 1 });
});

test('Глубокая цепочка общих типов не разворачивается заново и не переполняет стек', () => {
  const size = 12000, source = { file: 'api.tsp', line: 1, column: 1 };
  const types = Array.from({ length: size }, (_, i) => ({
    id: 'T' + i, kind: 'Model', source, base: i + 1 < size ? 'T' + (i + 1) : undefined,
  }));
  const operations = Array.from({ length: size }, (_, i) => ({
    id: 'f' + i, source, parameters: [], returns: ['T0'],
  }));
  const rules = [{ id: 'r', kind: 'invariant', owner: 'T' + (size - 1), subject: { kind: 'Model' },
    args: [{ gt: [{ path: 'self.count' }, 0] }] }, { id: 'new', kind: 'marker', owner: 'f0' }];
  const report = analyzeFormalization({ types, operations, rules });
  assert.equal(report.operations.missing.length, size);
  assert.equal(report.models.covered, size);
});

test('Публичный ESM API различает неизвестное значение и null', () => {
  assert.deepEqual(validateExpression({ sum: [1, 2] }), []);
  assert.equal(expressionType({ sum: [1, 2] }), 'number');
  assert.equal(evaluateExpression({ sum: [1, 2] }), 3);
  assert.equal(evaluateExpression({ div: [1, 0] }), unknown);
  assert.equal(evaluateExpression(null), null);
});

test('противоречие обязательных условий исключает все правила невыполнимой операции', async t => {
  const root = await fixture(t, `
    const observedX = #{path: "arg.x"};
    @requires(observedX) @requires(#{not: observedX}) @ensures(#{path: "result"})
    op contradictory(x: boolean): boolean;
    @requires(#{ge: #[observedX, 1]}) @requires(#{lt: #[observedX, 1]})
    op emptyRange(x: int32): void;
    @requires(#{ge: #[observedX, 1]}) @requires(#{lt: #[observedX, 2]})
    op oneChoice(x: int32): void;`);
  const result = await runValidation({ root, stage: 'formalization', requireFormalization: true });
  assert.equal(result.diagnostics.filter(d => d.code === 'condition.contradiction').length, 2);
  assert.deepEqual(ids(result.formalization.operations.missing), ['Demo.contradictory', 'Demo.emptyRange']);
  assert.deepEqual(ids(result.formalization.operations.evidence), ['Demo.oneChoice']);
  assert.equal(result.diagnostics.filter(d => d.code === 'formalization.missing').length, 2);
});

test('тождества, неиспользуемое связывание и постоянная ошибка не подтверждают формализацию', async t => {
  const root = await fixture(t, `
    const observedX = #{path: "arg.x"};
    @requires(#{eq: #[observedX, observedX]}) op same(x: int32): void;
    @requires(#{ne: #[observedX, observedX]}) op different(x: int32): void;
    @requires(#{or: #[observedX, #{not: observedX}]}) op tautology(x: boolean): void;
    @requires(#{\`if\`: #[observedX, true, true]}) op identical(x: boolean): void;
    @requires(#{let: #["y", observedX, true]}) op unused(x: int32): void;
    @requires(#{eq: #[#{div: #[1, 0]}, observedX]}) op undefinedValue(x: int32): void;
    @requires(#{and: #[#{eq: #[observedX, observedX]}, #{gt: #[observedX, 0]}]}) op meaningful(x: int32): void;
    @requires(#{let: #["y", observedX, #{path: "y"}]}) op used(x: boolean): void;
    @requires(#{\`if\`: #[observedX, true, false]}) op branch(x: boolean): void;
    @requires(#{eq: #[#{div: #[1, observedX]}, 1]}) op reciprocal(x: int32): void;`);
  const report = await runValidation({ root, stage: 'formalization' });
  assert.deepEqual(report.diagnostics, []);
  assert.deepEqual(ids(report.formalization.operations.missing), [
    'Demo.different', 'Demo.identical', 'Demo.same', 'Demo.tautology', 'Demo.undefinedValue', 'Demo.unused',
  ]);
  assert.deepEqual(ids(report.formalization.operations.evidence), [
    'Demo.branch', 'Demo.meaningful', 'Demo.reciprocal', 'Demo.used',
  ]);
});

test('неуместная охрана одного перехода не отнимает отдельное выполнимое условие', () => {
  const rule = { id: 'transition', kind: 'transition', owner: 'run', args: ['P.A', 'P.A', 'void', {}, false] };
  const ir = { types: [], operations: [{ id: 'run', parameters: [], returns: ['boolean'] }],
    rules: [rule, { id: 'check', kind: 'ensures', owner: 'run', args: [{ path: 'result' }] }] };
  const info = analyzeFormalization(ir, [{ severity: 'error', rule: rule.id, code: 'condition.contradiction' }]);
  assert.equal(info.operations.evidence[0].rule, 'check');
});

test('Ошибки связываются только с точными отклонёнными правилами операции', async t => {
  const root = await fixture(t, `
    @requires(#{path: "arg.missing"}) @reads("x", #{path: "arg.unrelated"}) op one():void;
    @requires(#{path: "arg.first"}) @ensures(#{path: "arg.second"}) op multiple():void;
    @requires(#{gt: #[1]}) op malformed():void;
    @requires(#{path: "arg.missing"}) @ensures(#{path: "result"}) op covered():boolean;
    @requires(true) @reads("x", #{path: "arg.unrelated"}) op inapplicable():void;
    op absent():void;`);
  const report = await runValidation({ root, stage: 'formalization', requireFormalization: true });
  assert.equal(report.ok, false);
  const { evidence, missing } = report.formalization.operations;
  assert.deepEqual(ids(evidence), ['Demo.covered']);
  const causeMessages = new Map(report.diagnostics.map(d => [d.id, d.message]));
  const dependsOn = (id: string) => {
    const row = missing.find(item => item.id === 'Demo.' + id);
    const diagnostic = report.diagnostics.find(d => d.code === 'formalization.missing' && d.operation === row.id);
    assert.deepEqual(diagnostic.dependsOn, row.dependsOn);
    return row.dependsOn?.map(cause => causeMessages.get(cause)).sort();
  };
  assert.deepEqual(dependsOn('one'), ['Demo.one — Неизвестный путь arg.missing']);
  assert.deepEqual(dependsOn('multiple'), ['Demo.multiple — Неизвестный путь arg.first', 'Demo.multiple — Неизвестный путь arg.second']);
  assert.deepEqual(dependsOn('malformed'), ['Demo.malformed — $ Неверное количество операндов gt']);
  assert.equal(dependsOn('inapplicable'), undefined);
  assert.equal(dependsOn('absent'), undefined);
  assert.equal(missing.find(item => item.id === 'Demo.absent').reason, 'no-rule');
  assert.equal(missing.find(item => item.id === 'Demo.inapplicable').reason, 'no-checkable-rule');
});

test('Предел сохраняется в строгом отчёте, формализации, JSON и тексте', async t => {
  const deep = '#{not: '.repeat(65) + 'true' + '}'.repeat(65);
  const timing = '#{add: #[0, '.repeat(65) + '1' + ']}'.repeat(65);
  const root = await fixture(t, `
    const limited = ${deep};
    @requires(limited) op unchecked():void;
    @requires(limited) @ensures(#{path: "result"}) op covered():boolean;
    @timeout(${timing}) op timed():void;
    @invariant(limited) model Base { }
    model Derived extends Base { @invariant(limited) field: boolean; }
    @requires(#{path: "arg.flag"}) op use(flag:boolean):Derived;
    op absent():void;`);
  const report = await runValidation({ root, stage: 'strong' });
  assert.equal(report.ok, false);
  const { operations, models, properties } = report.formalization;
  assert.equal(operations.total, 5);
  assert.equal(operations.covered, 2);
  assert.deepEqual(ids(operations.missing), ['Demo.absent']);
  assert.deepEqual(ids(operations.unchecked), ['Demo.timed', 'Demo.unchecked']);
  assert.deepEqual(ids(models.unchecked), ['Demo.Base', 'Demo.Derived']);
  assert.deepEqual(ids(properties.unchecked), ['Demo.Derived.field']);
  assert.deepEqual(report.diagnostics.filter(d => d.code === 'formalization.missing').map(d => d.operation), ['Demo.absent']);
  for (const { id, rule, dependsOn } of operations.unchecked) {
    const issues = report.diagnostics.filter(d => d.code === 'condition.limit' && d.owner === id);
    const paths = id === 'Demo.timed' ? [0, 1].map(i => '$' + '.add[1]'.repeat(64) + '.add[' + i + ']')
      : ['$' + '.not'.repeat(65)];
    assert.ok(issues.every(issue => issue.rule === rule));
    assert.deepEqual(dependsOn, issues.map(issue => issue.id));
    assert.deepEqual(issues.map(issue => issue.conditionLimit), paths.map(path => ({ kind: 'depth', threshold: 64, observed: 65, path })));
  }
  const command = (...extra: string[]) => spawnSync(process.execPath, [cli, '--root', root,
    '--stage', 'strong', ...extra], { encoding: 'utf8', timeout: 30000 });
  const json = command('--format', 'json');
  assert.equal(json.status, 1, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout).diagnostics, JSON.parse(JSON.stringify(report.diagnostics)));
  const text = command();
  assert.equal(text.status, 1, text.stderr);
  assert.match(text.stdout, /Не проверено Demo\.unchecked — предел анализа правила/);
  assert.match(text.stderr, /condition\.limit.*глубина, порог 64, обнаружено 65, фрагмент \$\.not/);

  const prepare = await runValidation({ root, prepare: join(root, 'model.cache') });
  assert.equal(prepare.ok, false);
  assert.equal(prepare.cache, undefined);
  assert.deepEqual(await readdir(root), ['main.tsp']);
});

test('Предел проверки forEach сохраняет причину без ошибки об отсутствующем правиле', async t => {
  const array = '#{`if`: #[true, '.repeat(65) + '#[1]' + ', #[0]]}'.repeat(65);
  const root = await fixture(t, `
    enum Site { item }
    @formalizationException("Сторонний обработчик") op save(n:int32):void;
    const items = ${array};
    @call(Site.item, save, {forEach:typeof items, parameter:save::parameters.n}) op run():void;`);
  const report = await runValidation({ root, stage: 'formalization', requireFormalization: true });
  assert.equal(report.ok, false);
  const paths = [0, 1, 2].map(i => '$' + '.if[1]'.repeat(64) + '.if[' + i + ']');
  paths.push('$' + '.if[1]'.repeat(63) + '.if[2][0]');
  assert.deepEqual(report.diagnostics.map(d => d.code), paths.map(() => 'condition.limit'));
  const [diagnostic] = report.diagnostics;
  assert.equal(diagnostic.owner, 'Demo.run');
  assert.match(diagnostic.message, /В forEach/);
  assert.deepEqual(report.diagnostics.map(d => d.conditionLimit), paths.map(path => ({ kind: 'depth', threshold: 64,
    observed: 65, path })));
  assert.deepEqual(report.formalization.operations.missing, []);
  assert.deepEqual(report.formalization.operations.unchecked.map(row => [row.id, row.rule, row.dependsOn]),
    [['Demo.run', diagnostic.rule, report.diagnostics.map(d => d.id)]]);
});
