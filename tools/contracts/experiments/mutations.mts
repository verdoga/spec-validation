// Сценарии и правила изменяются только в памяти. Запуск возможен из любого каталога.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  analyzeSpec, assessMutations, assessSensitivity, compileSpec, parseFeature, simulate,
  type Diagnostic, type ParsedScenario, type Spec,
} from '@spec-validation/contracts';
import { byMetric, measure, metrics } from '../src/coverage.mjs';
import { publicationOrders } from './order.mjs';

function expectClean({ diagnostics }: { diagnostics: readonly Diagnostic[] }) {
  if (diagnostics.length) throw Error(JSON.stringify(diagnostics));
}

async function load(name: string, files: readonly string[]) {
  const root = fileURLToPath(new URL('../examples/' + name + '/', import.meta.url));
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  expectClean(ir);
  expectClean(analyzeSpec(ir));
  const scenarios: ParsedScenario[] = [];
  for (const file of files) {
    const parsed = parseFeature(await readFile(join(root, file), 'utf8'), file);
    expectClean(parsed);
    scenarios.push(...parsed.scenarios);
  }
  return { ir, scenarios };
}

function assess(ir: Spec, scenarios: readonly ParsedScenario[]) {
  const runs = scenarios.map(s => simulate(ir, s));
  for (const run of runs) expectClean(run);
  const accepted = runs.map(run => run.scenario);
  const coverage = measure(ir, accepted, {}, []);
  if (coverage.status !== 'evaluated') throw Error('Нет трасс для оценки покрытия');
  return {
    scenarios: accepted.length,
    coverage: byMetric(m => coverage[m].percent),
    sensitivity: assessSensitivity(ir, accepted).percent,
    mutations: assessMutations(ir, accepted),
  };
}

function releaseSteps(release: ParsedScenario) {
  function step(alias: string) {
    const call = release.steps.find(s => s.action === 'call' && s.alias === alias);
    if (call?.action !== 'call') throw Error('В примере отсутствует вызов ' + alias);
    return call;
  }
  function result(alias: string) {
    const expected = step(alias).expected;
    const row = release.steps.find(s => s === expected);
    if (row?.action !== 'result') throw Error('В примере отсутствует ответ ' + alias);
    return row;
  }
  function remove(item: ParsedScenario['steps'][number] | undefined) {
    if (!item) throw Error('В примере отсутствует ожидаемый шаг');
    release.steps.splice(release.steps.indexOf(item), 1);
  }
  return { release, step, result, remove };
}

type Edit = (rows: ReturnType<typeof releaseSteps>) => void;

async function bulletin() {
  const { ir, scenarios } = await load('bulletin', ['preview.feature', 'release.feature']);
  const preview = scenarios.filter(s => s.source.file === 'preview.feature');
  const releaseIndex = scenarios.findIndex(s => s.steps.some(step =>
    step.action === 'call' && step.op === 'Bulletin.release'));
  if (releaseIndex < 0) throw Error('В примере отсутствует выпуск статьи');
  const variant = (edit: Edit) => {
    const copy = structuredClone(scenarios);
    edit(releaseSteps(copy[releaseIndex]));
    return copy;
  };
  const noState = variant(({ release, remove }) => remove(release.steps.find(s => s.action === 'state')));
  const earlyNotice = variant(({ release, step, remove }) => {
    const notice = step('notice');
    remove(notice);
    release.steps.splice(release.steps.indexOf(step('second')), 0, notice);
  });
  const lateDraft = variant(({ release, step, result, remove }) => {
    const draft = step('draft'), answer = result('draft');
    remove(draft);
    remove(answer);
    release.steps.splice(release.steps.indexOf(step('first')), 0, draft, answer);
  });
  // Эти нарушения изначально неверны. Проверяем их отдельно от оценивания мутантов.
  const control = (edit: Edit) => variant(edit).flatMap(s => simulate(ir, s).diagnostics);
  return {
    full: assess(ir, scenarios),
    noState: assess(ir, noState),
    earlyNotice: assess(ir, earlyNotice),
    lateDraft: assess(ir, lateDraft),
    previewOnly: assess(ir, preview),
    orders: publicationOrders(ir, scenarios[releaseIndex]),
    controls: {
      wrongSource: control(({ step }) => {
        const version = step('article').parameters.find(p => p.name === 'version');
        if (!version) throw Error('В примере отсутствует параметр version');
        version.ref = 'draft';
      }),
      missingNotice: control(({ step, remove }) => remove(step('notice'))),
      missingCopy: control(({ step, remove }) => remove(step('second'))),
      wrongState: control(({ release }) => {
        const state = release.steps.find(s => s.action === 'state');
        if (!state) throw Error('В примере отсутствует проверка состояния');
        state.state = 'Bulletin.Phase.Staged';
      }),
      invalidRevision: control(({ result }) => {
        const version = result('checked').value;
        if (!version || typeof version !== 'object' || !('revision' in version)) {
          throw Error('В примере отсутствует номер версии');
        }
        version.revision = 0;
      }),
      beforeBoth: control(({ release, step, remove }) => {
        const notice = step('notice');
        remove(notice);
        release.steps.splice(release.steps.indexOf(step('first')), 0, notice);
      }),
    },
  };
}

// Две предметные подмены для одного конкретного порога. В общий балл они не входят.
async function parcel() {
  const { ir, scenarios } = await load('dispatch', ['dispatch.feature', 'rejection.feature']);
  const boundary = ir.rules.find(r => r.owner === 'Parcel.prepare' && r.kind === 'ensures'
    && r.args[0].eq?.[0]?.le?.[1] === 10);
  if (!boundary) throw Error('В примере нет ограничения веса 10 кг');
  const probe = (subset: readonly ParsedScenario[], operator: 'lt' | 'le', limit: number) => {
    const changed = structuredClone(boundary);
    changed.args[0].eq[0] = { [operator]: [{ path: 'arg.weight' }, limit] };
    const model = { ...ir, rules: ir.rules.map(r => r === boundary ? changed : r) };
    expectClean(analyzeSpec(model));
    return subset.flatMap(s => simulate(model, s).diagnostics);
  };
  const measureSubset = (subset: readonly ParsedScenario[]) => ({
    ...assess(ir, subset), lt10: probe(subset, 'lt', 10), le11: probe(subset, 'le', 11),
  });
  const omit = (weight: number) => scenarios.filter(s => !s.steps.some(step =>
    step.action === 'call' && step.op === 'Parcel.dispatch'
    && step.parameters.some(p => p.name === 'weight' && p.value === weight)));
  return {
    full: measureSubset(scenarios),
    without10: measureSubset(omit(10)),
    without1: measureSubset(omit(1)),
  };
}

export async function experiments() {
  return { bulletin: await bulletin(), parcel: await parcel() };
}

type Trial = ReturnType<typeof assess> & { lt10?: Diagnostic[]; le11?: Diagnostic[] };

function printTrials(name: string, cases: Record<string, Trial>) {
  for (const [key, row] of Object.entries(cases)) {
    const m = row.mutations;
    const covered = Object.values(row.coverage).filter(score => score === 100).length;
    console.log(name, key, 'трасс', row.scenarios, 'метрик со 100%', covered + '/' + metrics.length,
      'обнаружено', m.detected + '/' + m.total, 'выжило', m.survived,
      'без проверки', m.untested, 'исключено', m.skipped);
    for (const item of m.results.filter(item => item.status === 'survived')) {
      console.log('  Пропуск', item.kind, item.rule);
    }
    for (const op of ['lt10', 'le11'] as const) if (row[op]) {
      console.log(' ', op, row[op].map(e => e.scenario + ' ' + e.code).join(', ') || 'пропуск');
    }
  }
}

if (import.meta.main) {
  const result = await experiments();
  if (process.argv.includes('--json')) console.log(JSON.stringify(result));
  else {
    const { orders, controls, ...cases } = result.bulletin;
    printTrials('bulletin', cases);
    for (const [order, pair] of Object.entries(orders)) {
      console.log('bulletin', order, pair.original, '→', pair.stricter);
    }
    for (const [id, errors] of Object.entries(controls)) {
      console.log('bulletin', id, errors.map(e => e.code).join(', ') || 'нарушение пропущено');
    }
    printTrials('parcel', result.parcel);
  }
}
