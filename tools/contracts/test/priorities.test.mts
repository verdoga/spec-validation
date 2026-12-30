import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runValidation } from '../src/index.mjs';
import { defaultLimits } from '../src/compute-limits.mjs';
import { analyzePriorities } from '../src/priorities.mjs';
import type { Diagnostic, Operation, Spec } from '../src/model.mjs';
import type { PartialAnalysisSection, ValidationReport } from '../src/validation-report.mjs';

const origin = {file:'contract.tsp', line:4, column:7};
const operation = (id: string, bounded = false): Operation => ({id, returns:['void'],
  parameters:bounded ? [{name:'n', type:'int32', optional:false, minValue:1}] : []});
const error = (id: string, owner: string, code = 'condition.path'): Diagnostic =>
  ({id, owner, code, severity:'error', message:id, source:origin});

function fixture(operations: Operation[], diagnostics: Diagnostic[], partialAnalysis?: PartialAnalysisSection) {
  const ir: Spec = {operations, types:[], rules:[], operationAliases:{}, formalizationExceptions:[], diagnostics:[]};
  const report: ValidationReport = {ok:false, stage:'all', strong:false, diagnostics, partialAnalysis, metrics:{},
    entries:['contract.tsp'], features:[], scenarios:[], coverage:{status:'not-evaluated'},
    sensitivity:{status:'not-evaluated'}, mutations:{status:'not-evaluated'}};
  return {ir, report};
}

test('общая первопричина объединяет применения и не получает прирост у цели с другим препятствием', () => {
  const missing = {...error('missing', 'save', 'formalization.missing'), dependsOn:['common1']};
  const {ir, report} = fixture([operation('save', true), operation('read', true), operation('join', true)],
    [error('extra', 'save'), error('common1', 'save', 'condition.arity'),
      error('common2', 'read', 'condition.arity'), missing], {
      status:'blocked', scope:'local', operations:[], protocols:[], rules:[], blockedProtocols:[], sections:[],
      blockedOperations:[{id:'save', cause:3}, {id:'read', cause:2}, {id:'join', cause:3}],
      causes:[{diagnosticIndices:[0], dependencies:[]}, {diagnosticIndices:[1], dependencies:[]},
        {diagnosticIndices:[2], dependencies:[1]}, {diagnosticIndices:[], dependencies:[0, 1, 2]}],
    });
  report.conditionGroups = [{definition:origin, diagnosticIndices:[1, 2]}];
  const result = analyzePriorities(ir, report);
  assert.equal(result.status, 'evaluated');
  const [common, extra] = result.causes;
  assert.deepEqual(common.diagnosticIndices, [1, 2, 3]);
  assert.deepEqual(common.source, origin);
  assert.equal(common.severity, 'error');
  assert.deepEqual(common.affectedOperations, ['join', 'read', 'save']);
  assert.deepEqual(common.examples, [{section:'boundaries', target:'read'},
    {section:'feasibility', target:'read → void'}, {section:'complexity', target:'read'}]);
  assert.equal(common.blockedChecks, 9);
  assert.equal(common.unlockedChecks, 3);
  assert.deepEqual(extra.affectedOperations, ['join', 'save']);
  assert.equal(extra.blockedChecks, 6);
  assert.equal(extra.unlockedChecks, 0);
  assert.equal(extra.blockedExamples.length, 5);
});

test('локальные проверки сохраняют доступную часть при полном блоке связанных этапов', () => {
  const {ir, report} = fixture([operation('save', true), operation('join', true), operation('free')],
    [error('blocking', 'save')], {
      status:'blocked', scope:'local', operations:[], protocols:[], rules:[], blockedProtocols:[], sections:[],
      blockedOperations:[{id:'save', cause:0}, {id:'join', cause:0}, {id:'free', cause:0}],
      causes:[{diagnosticIndices:[0], dependencies:[]}],
      local:{status:'partial', scope:'local', operations:['join', 'free'], protocols:[], rules:[], blockedProtocols:[],
        blockedOperations:[{id:'save', cause:0}], causes:[{diagnosticIndices:[0], dependencies:[]}]},
    });
  ir.rules.push({id:'save.snapshot', owner:'save', kind:'snapshot', args:['State'], source:origin},
    {id:'join.call', owner:'join', kind:'call', args:['read', 'save'], source:origin});
  report.skipReasons = {changes:'skip:changes'};
  const [cause] = analyzePriorities(ir, report).causes;
  assert.deepEqual(cause.examples, [{section:'boundaries', target:'save'},
    {section:'feasibility', target:'save → void'}, {section:'complexity', target:'save'},
    {section:'complexity', target:'join'}, {section:'complexity', target:'free'}]);
  assert.equal(cause.blockedChecks, 6);
  assert.equal(cause.unlockedChecks, 6);
  report.stage = 'boundaries';
  assert.deepEqual(analyzePriorities(ir, report).causes[0].examples, [{section:'boundaries', target:'save'}]);
});

test('неопределённость причины и отсутствующие входы не дают прироста', () => {
  const {ir, report} = fixture([operation('save', true)], [error('known', 'save')], {
    status:'blocked', scope:'local', operations:[], protocols:[], rules:[], blockedProtocols:[], sections:[],
    blockedOperations:[{id:'save', cause:1}], blockedScenarios:[{id:'unknown', causes:[1]}],
    causes:[{diagnosticIndices:[], dependencies:[], unknown:true}, {diagnosticIndices:[0], dependencies:[0]}],
  });
  const partial = analyzePriorities(ir, report);
  assert.equal(partial.status, 'partial');
  assert.equal(partial.causes[0].blockedChecks, 3);
  assert.equal(partial.causes[0].unlockedChecks, 0);
  assert.deepEqual(analyzePriorities(undefined, report), {status:'not-evaluated', reason:'compile-error', causes:[]});
});

test('неизвестный общий барьер сохраняет прямую причину без приписывания ей всех целей', () => {
  const {ir, report} = fixture([operation('save', true)], [error('global', 'save')], {
    status:'blocked', scope:'unknown', operations:[], protocols:[], rules:[], blockedProtocols:[], sections:[], globalBarrier:0,
    blockedOperations:[{id:'save', cause:0}], causes:[{diagnosticIndices:[0], dependencies:[]}],
  });
  const result = analyzePriorities(ir, report);
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.causes[0].affectedOperations, ['save']);
  assert.equal(result.causes[0].blockedChecks, 0);
  assert.equal(result.causes[0].unlockedChecks, 0);
});

test('повторные ссылки из сценария считаются одной проверкой, а чужая неизвестная операция мешает связи', () => {
  const {ir, report} = fixture([operation('save')], [error('path', 'save')], {
    status:'blocked', scope:'local', operations:[], protocols:[], rules:[], blockedOperations:[], blockedProtocols:[], sections:[],
    blockedScenarios:[{id:'known', causes:[0, 0]}, {id:'unknown', causes:[0]}],
    causes:[{diagnosticIndices:[0], dependencies:[]}],
  });
  report.features.push('saved.feature');
  const call = {action:'call', alias:'saved', op:'save', parameters:[]} as const;
  report.scenarios = [{id:'known', status:'parsed', steps:[{...call, parameters:[]}]},
    {id:'unknown', status:'parsed', steps:[{...call, parameters:[]}, {...call, op:'missing', parameters:[]}]}];
  const [cause] = analyzePriorities(ir, report).causes;
  assert.deepEqual(cause.examples, [{section:'scenarios', target:'known'}]);
  assert.equal(cause.blockedChecks, 1);
});

test('широкая общая область причин не материализуется для каждого сценария', () => {
  const count = 5_000;
  const diagnostics = Array.from({length:count + 1}, (_, i) => error('cause-' + i, 'save'));
  const causes = diagnostics.map((_, index) => ({diagnosticIndices:[index], dependencies:[] as number[]}));
  const shared = causes.push({diagnosticIndices:[], dependencies:diagnostics.slice(1).map((_, i) => i + 1)}) - 1;
  const blockedScenarios = Array.from({length:count}, (_, i) => ({id:'scenario-' + i, causes:[shared, 0]}));
  const {ir, report} = fixture([operation('save')], diagnostics, {
    status:'blocked', scope:'local', operations:[], protocols:[], rules:[], blockedProtocols:[], sections:[],
    blockedOperations:[], blockedScenarios, causes,
  });
  report.features.push('checks.feature');
  report.scenarios = blockedScenarios.map(({id}) => ({id, status:'parsed', steps:[]}));
  const result = analyzePriorities(ir, report);
  assert.equal(result.status, 'partial');
  assert.ok('reason' in result && result.reason === 'limit');
  assert.equal(result.causes.length, count + 1);
  assert.ok(result.causes.every(cause => cause.unlockedChecks === 0 && cause.blockedChecks > 0 && cause.blockedChecks < count));
});

test('несколько мест работы с ресурсом дают одну проверку владельца', () => {
  const {ir, report} = fixture([operation('save'), operation('reserve')], [error('path', 'save')], {
    status:'partial', scope:'local', operations:['reserve'], protocols:[], rules:[], blockedProtocols:[], sections:['resources'],
    blockedOperations:[{id:'save', cause:0}], causes:[{diagnosticIndices:[0], dependencies:[]}],
  });
  report.stage = 'resources';
  ir.rules.push({id:'reserve.resource', owner:'reserve', kind:'acquires', args:['Token'], source:origin},
    {id:'save.first', owner:'save', kind:'call', args:['first', 'reserve'], source:origin},
    {id:'save.second', owner:'save', kind:'call', args:['second', 'reserve'], source:origin});
  const [cause] = analyzePriorities(ir, report).causes;
  assert.equal(cause.unlockedChecks, 1);
  assert.deepEqual(cause.examples, [{section:'resources', target:'save'}]);
});

test('приоритеты исключают недоступные граничные точки и исходы за жёсткими пределами', () => {
  const save = operation('save');
  save.parameters.push({name:'n', type:'uint8', optional:false}, {name:'ok', type:'boolean', optional:false});
  const {ir, report} = fixture([save], [error('primary', 'save')], {
    status:'blocked', scope:'local', operations:[], protocols:[], rules:[], blockedProtocols:[], sections:[],
    blockedOperations:[{id:'save', cause:0}], causes:[{diagnosticIndices:[0], dependencies:[]}],
  });
  ir.rules.push({id:'save.rule', owner:'save', kind:'requires', args:[{gt:[{path:'arg.n'}, -10]}], source:origin});
  for (const limit of [1, 4]) {
    report.limits = {...defaultLimits, 'outcome-work':limit};
    assert.deepEqual(analyzePriorities(ir, report).causes[0].examples, [{section:'complexity', target:'save'}]);
  }

  report.limits = undefined;
  report.stage = 'feasibility';
  save.returns = Array.from({length:100}, (_, i) => 'Outcome' + i);
  assert.equal(analyzePriorities(ir, report).causes[0].unlockedChecks, 96);
  save.parameters.push(...Array.from({length:63}, (_, i) => ({name:'arg' + i, type:'boolean', optional:false})));
  assert.equal(analyzePriorities(ir, report).causes[0].unlockedChecks, 0);
});

test('явный impact различает пропуск известной цели и неизвестное имя при частичном и полном блоке', async t => {
  const root = await mkdtemp(join(tmpdir(), 'contracts-priorities-impact-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  const source = `import "@spec-validation/contracts";
using Spec;
model Badge { note: string; }
namespace P {
  @protocol(State.Ready, string, {terminal: [State.Done]})
  enum State { Ready, Done }
  @transition(State.Ready, State.Done, void)
  @requires(#{path: "arg.missing"})
  op save(item: Badge): void;
}
`;
  for (const healthy of [true, false]) {
    await writeFile(join(root, 'main.tsp'), source + (healthy ? 'op read(): void;\n' : ''));
    const phases: string[] = [];
    const report = await runValidation({root, stage:'all', targets:['Badge', 'Badge[]', 'P.State.Typo', 'P.State.Ready',
      ...(healthy ? ['read'] : [])]}, {phase:name => phases.push(name)});
    assert.deepEqual(phases.filter(phase => phase === 'impact'), ['impact']);
    assert.ok(phases.indexOf('impact') < phases.indexOf('priorities'));
    assert.deepEqual(report.diagnostics.filter(d => d.code === 'impact.unknown').map(d => d.message),
      ['Неизвестная цель анализа — Badge[]', 'Неизвестная цель анализа — P.State.Typo']);
    const {blockedImpactTargets, causes} = report.partialAnalysis!;
    assert.deepEqual(blockedImpactTargets?.map(row => row.id), ['Badge', 'P.State.Ready']);
    assert.equal(causes[blockedImpactTargets![0].cause].unknown, true);
    if (healthy) assert.ok(report.impact && 'results' in report.impact && report.impact.results.some(row => row.target === 'read'));
    assert.ok(report.priorities && 'causes' in report.priorities);
    const path = report.priorities.causes.find(row => row.code === 'condition.path')!;
    assert.deepEqual(path.examples.filter(row => row.section === 'impact'), [{section:'impact', target:'P.State.Ready'}]);
  }
});

test('план учитывает обязательную работу между исходами и перед первой ветвью снимка', async t => {
  const root = await mkdtemp(join(tmpdir(), 'contracts-priorities-work-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  const head = `import "@spec-validation/contracts";
using Spec;
`;
  const condition = '@requires(#{path:"arg.missing"})';
  for (const {source, limit, feasibility} of [
    {source:`${condition} op f(ok:boolean): int32 | string;`, limit:5, feasibility:1},
    {source:`${condition} op f(ok:boolean): int32 | string;`, limit:6, feasibility:1},
    {source:`model S { x: int32; } @snapshot(S) ${condition} op f(ok:boolean): void;`, limit:1, feasibility:0},
    {source:`model S { x: int32; } @snapshot(S) ${condition} op f(ok:boolean): void;`, limit:5, feasibility:1},
  ]) {
    await writeFile(join(root, 'main.tsp'), head + source);
    const report = await runValidation({root, stage:'priorities', limits:{'outcome-work':limit}});
    assert.ok(report.priorities && 'causes' in report.priorities);
    const cause = report.priorities.causes.find(row => row.code === 'condition.path')!;
    assert.equal(cause.examples.filter(row => row.section === 'feasibility').length, feasibility);
    assert.ok(!cause.examples.some(row => row.section === 'changes'));
    assert.equal(cause.unlockedChecks, feasibility + 1);
  }
});

test('схема снимка переиспользуется от более ранней доступной операции', async t => {
  const root = await mkdtemp(join(tmpdir(), 'contracts-priorities-snapshot-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  const declaration = 'model S { x: int32; }';
  const blocked = '@snapshot(S) @requires(#{path:"arg.missing"}) op f(ok:boolean): void;';
  const healthy = '@snapshot(S) op read(): void;';
  for (const earlier of [true, false]) {
    await writeFile(join(root, 'main.tsp'), ['import "@spec-validation/contracts";', 'using Spec;', declaration,
      ...(earlier ? [healthy, blocked] : [blocked, healthy])].join('\n'));
    const report = await runValidation({root, stage:'priorities', limits:{'outcome-work':6}});
    assert.ok(report.priorities && 'causes' in report.priorities);
    const cause = report.priorities.causes.find(row => row.code === 'condition.path')!;
    assert.equal(cause.examples.some(row => row.section === 'changes' && row.target === 'f'), earlier);
  }
});

test('этап priorities использует блокировку сценария без запуска проектных анализов', async t => {
  const root = await mkdtemp(join(tmpdir(), 'contracts-priorities-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  await writeFile(join(root, 'main.tsp'), `import "@spec-validation/contracts";
using Spec;
const broken = #{eq: #[#{add: #[#{path:"arg.n"}, 1, 2]}, 3]};
@requires(broken) op save(n: int32): void;
@requires(broken) op read(n: int32): void;
`);
  await writeFile(join(root, 'save.feature'), `Feature: Save
  Scenario: Save
    When I call save(n=1) as saved
    Then saved is void
`);
  const phases: string[] = [];
  const report = await runValidation({root, stage:'priorities'}, {phase:name => phases.push(name)});
  assert.equal(report.ok, false);
  assert.equal(report.priorities?.status, 'evaluated');
  assert.ok(report.priorities && 'causes' in report.priorities);
  const [cause] = report.priorities.causes;
  assert.deepEqual(cause.diagnosticIndices, [0, 1]);
  assert.deepEqual(cause.affectedOperations, ['read', 'save']);
  assert.ok(cause.examples.some(row => row.section === 'scenarios' && row.target === report.scenarios[0].id));
  assert.ok(!phases.some(name => ['boundaries', 'feasibility', 'changes', 'complexity', 'exploration', 'impact'].includes(name)));
});
