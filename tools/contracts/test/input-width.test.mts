import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyzeComplexity, analyzeInputWidth, runValidation } from '../src/index.mjs';
import type { Operation, Parameter, Spec, SpecType } from '../src/model.mjs';

const parameter = (name: string, type = 'boolean'): Parameter => ({ name, type, optional: false });
const operation = (id: string, parameters: Parameter[]): Operation => ({ id, parameters, returns: ['void'] });
const source = { file: 'main.tsp', line: 1, column: 1 };
function spec(operations: Operation[], types: SpecType[], rules: Spec['rules'] = []): Spec {
  return { operations, types, rules, diagnostics: [], formalizationExceptions: [], operationAliases: {} };
}

async function project(t: TestContext, content: string) {
  const root = await mkdtemp(join(tmpdir(), 'contracts-width-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.tsp'), 'import "@spec-validation/contracts";\nusing Spec;\n' + content);
  return root;
}

test('считает параметры и поля отдельно от подтверждённых кандидатов', () => {
  const fields = Array.from({ length: 8 }, (_, i) => parameter('field' + i));
  const op = operation('verify', [parameter('draft', 'Draft'), ...fields.slice(1)]);
  const types: SpecType[] = [{ id: 'Draft', kind: 'Model', properties: fields }];
  const ir = spec([op, { ...op, id: 'unformalized' }, { ...op, id: 'whole' }], types, [
    { owner: 'verify', id: 'field-read', kind: 'requires', args: [{ path: 'arg.draft.field0' }], source },
    { owner: 'whole', id: 'model-read', kind: 'requires', args: [{ eq: [{ path: 'arg.draft' }, { path: 'arg.draft' }] }], source },
  ]);
  const { inputWidth: report, inputUsage } = analyzeComplexity(ir);
  assert.equal(report.scope, 'full');
  assert.equal(report.wideOperations, 3);
  assert.equal(report.potentialExcessOperations, 1);
  assert.deepEqual(report.byOperation[0].width.map(({ kind, count }) => [kind, count]), [['parameters', 8], ['fields', 8]]);
  assert.deepEqual(report.byOperation[0].potentialExcess, [
    { kind: 'fields', path: 'arg.draft', candidates: 7, total: 8 },
    { kind: 'parameters', path: 'arg', candidates: 7, total: 8 },
  ]);
  assert.deepEqual(report.byOperation[1].potentialExcess, []);
  assert.deepEqual(report.byOperation[2].potentialExcess, []);
  assert.equal(inputUsage.operations[1].parameters[0].paths[0].status, 'insufficient');
});

test('общие, циклические и глубокие типы дают короткий свидетельствующий путь', () => {
  const variants = Array.from({ length: 500 }, (_, i) => '"' + i + '"');
  const fields = Array.from({ length: 12 }, (_, i) => parameter('field' + i));
  const types: SpecType[] = [
    { id: 'Choice', kind: 'Union', variants, source },
    { id: 'States', kind: 'Enum', members: Array.from({ length: 16 }, (_, i) => 'e' + i), values: Array.from({ length: 16 }, (_, i) => i) },
    { id: 'Items', kind: 'Tuple', elements: Array<string>(8).fill('boolean') },
    { id: 'Draft', kind: 'Model', properties: [...fields, parameter('self', 'Draft'), parameter('rows', 'Rows')] },
    { id: 'Rows', kind: 'Array', element: 'Row' },
    { id: 'Row', kind: 'Model', properties: [parameter('chosen', 'Choice'), parameter('draft', 'Draft')] },
  ];
  for (let i = 0; i < 3000; i++) {
    types.push({ id: 'Link' + i, kind: 'Model', properties: [parameter('next', i ? 'Link' + (i - 1) : 'Draft')] });
  }
  const readers = Array.from({ length: 100 }, (_, i) => operation('reader' + i, [parameter('draft', 'Draft')]));
  const report = analyzeInputWidth(spec([...readers, operation('deep', [parameter('value', 'Link2999')]),
    operation('other', [parameter('state', 'States'), parameter('items', 'Items')])], types));
  assert.equal(report.operations, 102);
  for (const row of report.byOperation.slice(0, 100)) {
    assert.deepEqual(row.width.map(({ kind, count }) => [kind, count]), [['fields', 14], ['unionVariants', 500]]);
    assert.deepEqual(row.width[1], { kind: 'unionVariants', path: 'arg.draft.rows[].chosen', count: 500, threshold: 12,
      type: 'Choice', depth: 3, source });
    assert.equal(row.potentialExcess.length, 0);
  }
  const deep = report.byOperation[100].width.find(signal => signal.kind === 'unionVariants');
  assert.equal(deep?.type, 'Choice');
  assert.equal(deep?.depth, 3003);
  assert.equal(deep?.pathTruncated, true);
  assert.ok(deep?.path.endsWith('…'));
  assert.deepEqual(report.byOperation[101].width.map(({ kind, count }) => [kind, count]),
    [['enumMembers', 16], ['tupleItems', 8]]);
});

test('показывает вложенный широкий путь, даже когда большая часть прямых полей используется', async t => {
  const used = Array.from({ length: 11 }, (_, i) => 'f' + i);
  const variants = Array.from({ length: 500 }, (_, i) => 'v' + i + ': "v' + i + '"');
  const root = await project(t, `
    union ActionKind { ${variants.join(', ')} }
    model Action { called: ActionKind; }
    model Attempt { actions: Action[]; ${used.map(x => x + ': boolean;').join(' ')} }
    @requires(#{and: #[${used.map(x => '#{path: "arg.attempt.' + x + '"}').join(', ')}]})
    op inspect(attempt: Attempt): void;
  `);
  const report = await runValidation({ root, stage: 'complexity' });
  assert.equal(report.ok, true);
  const { inputWidth } = report.complexity!;
  const row = inputWidth!.byOperation[0];
  assert.equal(row.parameters[0].directFields, 12);
  const union = row.width.find(signal => signal.kind === 'unionVariants');
  assert.equal(union?.path, 'arg.attempt.actions[].called');
  assert.equal(union?.count, 500);
  assert.deepEqual(row.potentialExcess, [{ kind: 'wide-branch', path: 'arg.attempt.actions[].called',
    candidatePath: 'arg.attempt.actions', width: union }]);
});

test('локальные входы учитывают сигнатуру вызова рядом со связанными метриками и при их блокировке', async t => {
  const broken = `
    enum Site { read }
    @requires(#{path: "arg.missing"}) op read(flag: boolean): boolean;
    model Draft { flag: boolean; x1: boolean; x2: boolean; x3: boolean; x4: boolean; x5: boolean; x6: boolean; x7: boolean; }
    @call(Site.read, read)
    @inputFlow(inspect::parameters.draft, Site.read, read::parameters.flag, {field: "flag"})
    @ensures(#{path: "steps.Site.read.result"})
    op inspect(draft: Draft): void;
  `;
  for (const free of [false, true]) {
    const root = await project(t, broken + (free ? 'op free(): void;' : ''));
    const report = await runValidation({ root, stage: 'complexity' });
    assert.equal(report.ok, false);
    assert.ok(report.diagnostics.some(({ code }) => code === 'condition.path'));
    assert.ok(report.partialAnalysis?.localSections?.includes('complexity.inputWidth'));
    assert.ok(report.partialAnalysis?.localSections?.includes('complexity.inputUsage'));
    const complexity = report.complexity!;
    assert.equal(complexity.status, free ? 'evaluated' : 'not-evaluated');
    if (complexity.status === 'evaluated') assert.equal(complexity.operations, 1);
    assert.equal(complexity.inputWidth?.scope, 'local');
    assert.equal(complexity.inputUsage?.scope, 'local');
    assert.equal(complexity.inputUsage?.operationCount, free ? 2 : 1);
    assert.deepEqual(complexity.inputWidth?.byOperation.map(row => row.operation).sort(), free ? ['free', 'inspect'] : ['inspect']);
    const paths = complexity.inputUsage?.operations.find(row => row.operation === 'inspect')?.parameters[0].paths;
    const flag = paths?.find(item => item.path === 'arg.draft.flag');
    assert.equal(flag?.status, 'used');
    assert.equal(flag?.evidence?.kind, 'inputFlow');
    assert.equal(paths?.find(item => item.path === 'arg.draft.x1')?.status, 'candidate');
    assert.deepEqual(complexity.inputWidth?.byOperation.find(row => row.operation === 'inspect')?.potentialExcess, [
      { kind: 'fields', path: 'arg.draft', candidates: 7, total: 8 },
    ]);
  }
});

test('оба CLI отображают входные контракты, а strong сохраняет результат проверки', async t => {
  const args = Array.from({ length: 8 }, (_, i) => 'flag' + i + ': boolean');
  const root = await project(t, '@requires(#{path: "arg.flag0"}) op inspect(' + args.join(', ') + '): void;');
  const strong = await runValidation({ root });
  assert.equal(strong.ok, true);
  assert.equal(strong.complexity?.inputWidth?.wideOperations, 1);
  const skipped = await runValidation({ root, skip: ['complexity'] });
  assert.deepEqual(skipped.complexity, { status: 'not-evaluated', reason: 'skip:complexity' });
  for (const [file, cliArgs] of [
    ['../src/cli.mjs', []],
    ['../../validators/validate.mjs', ['--check', 'contracts']],
  ] as const) {
    const command = fileURLToPath(new URL(file, import.meta.url));
    for (const format of ['text', 'json']) {
      const cli = spawnSync(process.execPath, [command, '--root', root, '--stage', 'complexity', '--format', format, ...cliArgs],
        { encoding: 'utf8' });
      assert.equal(cli.status, 0, cli.stderr || cli.stdout);
      if (format === 'text') {
        assert.match(cli.stdout, /Входные контракты .*широких операций 1/);
        assert.match(cli.stdout, /Широкий вход inspect arg — 8 параметров/);
      } else {
        const json = JSON.parse(cli.stdout);
        const report = cliArgs.length ? json.results.find(item => item.id === 'contracts').report : json;
        assert.equal(report.complexity.inputWidth.wideOperations, 1);
        assert.equal(report.complexity.inputUsage.operations[0].operation, 'inspect');
      }
    }
  }
});

test('без скомпилированной модели подсекции complexity не вычисляются', async t => {
  const root = await project(t, 'op broken(value: UnknownType): void;');
  const report = await runValidation({ root, stage: 'complexity' });
  assert.equal(report.ok, false);
  assert.deepEqual(report.complexity, { status: 'not-evaluated', reason: 'compile-error' });
});
