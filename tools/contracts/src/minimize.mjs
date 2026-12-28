import { analyzeBoundaries } from './boundaries.mjs';
import { metrics } from './coverage.mjs';
import { assessMutations, individualPlans, mutationOutcome } from './mutations.mjs';
import { assessSensitivity, sensitivityOutcome } from './sensitivity.mjs';
import { createSimulator } from './trace.mjs';

// Строка матрицы — реально исполненный сценарий. Названия сценариев могут совпадать.
function obligations(scenarios, boundaries) {
  const rows = new Map(scenarios.map(s => [s.id, new Set()]));
  for (const s of scenarios) {
    const row = rows.get(s.id);
    for (const metric of metrics) for (const id of s.hits[metric]) row.add(metric + ':' + id);
    for (const id of s.emptyIterations ?? []) row.add('empty:' + id);
    if (s.status === 'negative') {
      const { operation, code, rule, protocol, state, rules } = s.rejection;
      row.add('rejection:' + JSON.stringify([operation, code, rule, protocol, state, rules]));
    }
  }
  for (const p of boundaries.points) {
    if (p.available) for (const e of p.evidence) rows.get(e.scenario)?.add('boundary:' + p.id);
  }
  return rows;
}

function observations(rows, report, metric, expected) {
  for (const r of report.results) {
    if (!['detected', 'survived'].includes(r.status)) continue;
    const key = metric + ':' + r.status + ':' + (r.id ?? r.rule);
    if (expected && !expected.has(key)) continue;
    // Обычный прогон останавливается на первом обнаружившем сценарии.
    const witnesses = r.status === 'detected' ? r.scenarios.slice(-1) : r.scenarios;
    for (const s of witnesses) {
      if (s.outcome && s.outcome !== r.status) continue;
      rows.get(s.id)?.add(key);
    }
  }
}

function matrix(rows) {
  const choices = new Map();
  for (const [id, row] of rows) for (const key of row) {
    if (!choices.has(key)) choices.set(key, []);
    choices.get(key).push(id);
  }
  return choices;
}

// Дерево максимумов. В листе — позиция строки в исходном порядке,
// при равенстве оценок всегда выбираем левую. Закрытое требование меняет
// оценки только своих свидетелей, причём за весь поиск ровно один раз.
function greedyCover(rows, choices, forced, open) {
  const ids = [...rows.keys()], position = new Map(ids.map((id, i) => [id, i]));
  const size = 2 ** Math.ceil(Math.log2(ids.length));
  const gain = new Uint32Array(size);
  for (const key of open) for (const id of choices.get(key)) gain[position.get(id)]++;
  const tree = new Uint32Array(size * 2);
  // Дополнительные листья всегда имеют собственную нулевую оценку.
  for (let i = 0; i < size; i++) tree[size + i] = i;
  const update = i => {
    const a = tree[2 * i], b = tree[2 * i + 1];
    tree[i] = gain[a] >= gain[b] ? a : b;
  };
  for (let i = size - 1; i > 0; i--) update(i);
  const selected = new Set(forced);
  while (open.size) {
    const best = ids[tree[1]];
    selected.add(best);
    for (const key of rows.get(best)) {
      if (!open.delete(key)) continue;
      for (const id of choices.get(key)) {
        const index = position.get(id);
        gain[index]--;
        for (let i = Math.floor((size + index) / 2); i; i = Math.floor(i / 2)) update(i);
      }
    }
  }
  const counts = new Map();
  for (const id of selected) for (const key of rows.get(id)) counts.set(key, (counts.get(key) ?? 0) + 1);
  for (const id of [...selected].reverse()) {
    if (forced.has(id)) continue;
    const keys = rows.get(id);
    if ([...keys].some(key => counts.get(key) === 1)) continue;
    selected.delete(id);
    for (const key of keys) counts.set(key, counts.get(key) - 1);
  }
  return selected;
}

function solve(rows, choices, strong) {
  // Все единственные свидетели необходимы, затем выбираем максимальный выигрыш.
  const forced = new Set(), initial = new Set(choices.keys());
  for (const ids of choices.values()) if (ids.length === 1) forced.add(ids[0]);
  function cover(open, id) { for (const key of rows.get(id)) open.delete(key); }
  for (const id of forced) cover(initial, id);
  if (!initial.size) return { selected: forced, optimal: true };
  const greedy = greedyCover(rows, choices, forced, new Set(initial));
  const gain = (id, open) => {
    let n = 0;
    for (const key of rows.get(id)) if (open.has(key)) n++;
    return n;
  };
  if (rows.size > (strong ? 50 : 24) || choices.size > (strong ? 5000 : 1500)) {
    return { selected: greedy, optimal: false, reason: 'greedy-size' };
  }
  // Точный поиск с отсечением по нижней границе и по числу пройденных узлов.
  let best = greedy, remaining = strong ? 100000 : 10000;
  function search(selected, open) {
    if (!open.size) {
      if (selected.size < best.size) best = new Set(selected);
      return;
    }
    if (selected.size + 1 >= best.size || --remaining < 0) return;
    const max = Math.max(...[...rows.keys()].map(id => gain(id, open)));
    if (selected.size + Math.ceil(open.size / max) >= best.size) return;
    let pivot;
    for (const key of open) if (!pivot || choices.get(key).length < pivot.length) pivot = choices.get(key);
    for (const id of pivot) {
      const next = new Set(open);
      cover(next, id);
      search(new Set(selected).add(id), next);
      if (remaining < 0) return;
    }
  }
  search(forced, initial);
  return remaining < 0 ? { selected: best, optimal: false, reason: 'search-limit' }
    : { selected: best, optimal: true };
}

export function minimizeScenarios(ir, scenarios = [], { boundaries, mutations, sensitivity, strong = false } = {}) {
  const ids = scenarios.map(s => s.id);
  const keepAll = (reason, count = 0) => ({
    status: ids.length ? 'partial' : 'not-evaluated', total: ids.length, kept: ids, removed: [],
    obligations: count, verified: false, optimal: false, reason, diagnostics: [],
  });
  if (!ids.length) return keepAll('no-scenarios');
  if (new Set(ids).size < ids.length) return keepAll('duplicate-id');
  if (scenarios.some(s => !['passed', 'negative'].includes(s.status))) return keepAll('invalid-scenarios');
  const simulator = createSimulator(ir);
  const baseline = scenarios.map(s => simulator.run(s).scenario);
  if (baseline.some((s, i) => s.status !== scenarios[i].status)) return keepAll('invalid-baseline');
  boundaries ??= analyzeBoundaries(ir, baseline, { strong });
  const limits = strong ? { budget: Number.MAX_SAFE_INTEGER } : {};
  mutations ??= assessMutations(ir, baseline, limits);
  sensitivity ??= assessSensitivity(ir, baseline, limits);
  if (boundaries.reason === 'limit') return keepAll('boundary-limit');
  if (mutations.truncated || sensitivity.truncated) {
    return keepAll(mutations.truncated ? 'mutation-budget' : 'sensitivity-budget');
  }
  const settings = { budget: mutations.budget, kinds: Object.keys(mutations.byKind) };
  const options = { budget: sensitivity.budget };
  const rows = obligations(baseline, boundaries);
  observations(rows, mutations, 'mutation');
  observations(rows, sensitivity, 'sensitivity');
  const required = matrix(rows);

  // Восстанавливаем остальных свидетелей ранних остановок. Дополнительные повторы
  // для матрицы ограничены отдельно. При исчерпании остаются подтверждённые строки.
  let budget = strong ? 50000 : 5000;
  let complete = true;
  if (baseline.length > 1 && (mutations.detected || sensitivity.detected)) {
    const individual = individualPlans(ir, baseline, settings.kinds);
    replay: for (const s of baseline) {
      const plans = individual.get(s);
      if (!plans) continue;
      for (const metric of ['mutation', 'sensitivity']) for (const plan of plans[metric]) {
        if (!budget) { complete = false; break replay; }
        budget--;
        const result = simulator.run(s, undefined, undefined, plan);
        const state = metric === 'sensitivity';
        const status = state ? sensitivityOutcome(result) : mutationOutcome(plan, s, result);
        const id = state ? plan.rule.id : plan.kind + ':' + plan.rule.id;
        const key = metric + ':' + status + ':' + id;
        if (required.has(key)) rows.get(s.id).add(key);
      }
    }
  }
  const solution = solve(rows, matrix(rows), strong);
  const chosen = baseline.filter(s => solution.selected.has(s.id));
  const replay = chosen.map(s => simulator.run(s).scenario);
  if (replay.some((s, i) => s.status !== chosen[i].status)) return keepAll('replay-failed', required.size);
  const reduced = obligations(replay, analyzeBoundaries(ir, replay, { strong }));
  const checked = assessMutations(ir, replay, settings), states = assessSensitivity(ir, replay, options);
  observations(reduced, checked, 'mutation');
  observations(reduced, states, 'sensitivity');
  const confirmed = matrix(reduced);
  if (checked.truncated || states.truncated || [...required.keys()].some(key => !confirmed.has(key))) {
    return keepAll('verification-failed', required.size);
  }
  const reason = complete ? solution.reason : 'evidence-limit';
  // При повторной проверке поиск снова останавливается на первом обнаружении.
  // Уникальность определяем по полному набору индивидуальных наблюдений.
  const witnesses = matrix(new Map([...rows].filter(([id]) => solution.selected.has(id))));
  return { status: reason ? 'partial' : 'evaluated', ...(reason && { reason }),
    total: ids.length, kept: chosen.map(s => s.id), removed: ids.filter(id => !solution.selected.has(id)),
    optimal: complete && solution.optimal, verified: true, obligations: required.size,
    essential: complete ? chosen.map(s => ({ scenario: s.id,
      unique: [...rows.get(s.id)].filter(key => witnesses.get(key).length === 1) })) : [],
    diagnostics: [] };
}
