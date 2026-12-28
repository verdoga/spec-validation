import { conditionPaths, evaluateCondition } from './conditions.mjs';
import { predicate } from './coverage.mjs';

const descriptions = {
  'termination.no-exit': 'Из достижимого состояния нет пути к объявленному окончанию',
  'exploration.gap': 'Для допустимого входа ни одна альтернативная охрана не разрешает переход',
  'exploration.overlap': 'Для одного вызова подходят несколько переходов',
  'exploration.invariant': 'Вызов с выполненными предпосылками нарушает инвариант',
};

export function snapshot(states) {
  const result = Object.create(null);
  for (const [name, value] of Object.entries(states)) {
    const path = name.split('.');
    let node = result;
    for (const part of path.slice(0, -1)) node = node[part] ??= Object.create(null);
    node[path.at(-1)] = value.slice(name.length + 1);
  }
  return result;
}

// Один новый узел на вызов. В массив разворачиваем только читаемое
// свидетельство, даже если на длинной трассе каждый шаг ведёт в тупик.
export function extend(path, step) {
  return { length: path.length + 1, previous: path, step };
}

function steps(path) {
  const values = new Array(path.length);
  for (; path.length; path = path.previous) values[path.length - 1] = path.step;
  return values;
}

export function pathRecord(row, path, details) {
  if (path.length <= 64) return { ...row, steps: steps(path), ...details };
  return { ...row, get steps() { return steps(path); }, ...details };
}

export function witnesses(protocols, rules) {
  const shortest = new Map(), traps = new Map();
  for (const [name, { report }] of protocols) {
    if (!report.withoutExit.length) continue;
    const reasons = new Map();
    for (const state of report.withoutExit) reasons.set(state, 'no-terminal-path');
    for (const state of report.deadEnds) reasons.set(state, 'dead-end');
    for (const group of report.closedCycles) for (const state of group) reasons.set(state, 'closed-cycle');
    traps.set(name, reasons);
  }
  function record(code, name, state, rule, path, details) {
    const key = [code, name, state, rule.id].join('/');
    if (shortest.has(key) && shortest.get(key).length <= path.length) return;
    shortest.set(key, pathRecord({ code, protocol: name, state, initial: protocols.get(name).initial,
      rule: rule.id, source: rule.source, length: path.length }, path, details));
  }

  function trap(name, state, { path, scenario }) {
    const reason = traps.get(name)?.get(state);
    if (!reason) return;
    const { rule } = protocols.get(name);
    record('termination.no-exit', name, state, rule, path, { reason, ...(scenario && { scenario }) });
  }

  // Не объявляем неподходящий выбранный результат нарушением. Нужен один
  // и тот же отказ для всех исследованных вариантов данного входа.
  function failure(node, group, arg, failures) {
    const { op, owned } = group;
    const first = failures[0]?.diagnostic;
    if (!first || !failures.every(f => f.diagnostic?.code === first.code &&
        f.diagnostic.rule === first.rule && f.diagnostic.protocol === first.protocol &&
        f.diagnostic.source === f.origin)) return;
    const invariant = first.code === 'INVARIANT_FAILED';
    const gap = first.code === 'TRANSITION_FORBIDDEN';
    if (!invariant && !gap && first.code !== 'TRANSITION_AMBIGUOUS') return;
    if (owned.some(r => !['transition', 'requires', 'invariant', 'ensures'].includes(r.kind))) return;
    const name = first.protocol ?? group.protocols[0];
    const state = node.states[name];
    if (!state || (!invariant && failures.some(f => f.diagnostic.rules?.length < 2))) return;
    const rule = rules.get(first.rule ?? first.rules?.[0]);
    if (!rule) return;

    const old = snapshot(node.states);
    for (const r of owned) {
      const expr = predicate(r);
      if (expr === undefined) continue;
      if (/"(?:next|always|eventually|until|(?:within|before|after)(?:Each)?)":/.test(JSON.stringify(expr))) return;
      const paths = conditionPaths(expr);
      if (paths.some(p => /^(?:time|vars|steps|index|event)(?:\.|$)/.test(p))) return;
      if (paths.some(p => /^result(?:\.|$)/.test(p)) &&
          !op.returns.every(t => /^(?:true|false|null|".*"|-?\d+(?:\.\d+)?)$/.test(t))) return;
      if (r.kind === 'requires' || (r.kind === 'ensures' && !invariant)) {
        // Отложенная проверка зависит от будущего или от неизвестной цели.
        // Подтверждение в таком контексте требует дополнительного наблюдения.
        if (r.kind === 'ensures' && paths.some(p => /^(state|new)\./.test(p))) return;
        if (failures.some(f => evaluateCondition(expr,
          { arg, result: f.outcome.value, old, state: old }) !== true)) return;
      }
    }
    const selected = first.rules?.map(id => rules.get(id)) ?? [];
    if (gap && selected.some(r => !r || r.args[0] !== state || predicate(r) === undefined)) return;
    const code = invariant ? 'exploration.invariant' : gap ? 'exploration.gap' : 'exploration.overlap';
    const step = { operation: op.id, source: op.source, arguments: arg, outcome: failures[0].outcome.type,
      result: failures[0].outcome.value, failed: first.code, state };
    const conflicts = selected.map(r => ({ rule: r.id, source: r.source, target: r.args[1] }));
    record(code, name, state, rule, extend(node.path, step), {
      reason: first.code, alternatives: conflicts, outcomes: op.returns,
      ...(node.scenario && { scenario: node.scenario }),
    });
  }

  function finish() {
    const results = [...shortest.values()].sort((a, b) => a.length - b.length);
    const diagnostics = results.map(({ code, rule, source, state, length }, i) => ({
      severity: 'warning', code, rule, source, counterexample: i,
      message: descriptions[code] + ' — ' + state + ' (' + length + ' шагов)',
    }));
    return { results, diagnostics };
  }
  return { trap, failure, finish };
}
