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

export function witnesses(protocols, rules) {
  const shortest = new Map();
  function record(code, name, state, rule, steps, details) {
    const key = [code, name, state, rule.id].join('/');
    if (shortest.has(key) && shortest.get(key).steps.length <= steps.length) return;
    shortest.set(key, { code, protocol: name, state, initial: protocols.get(name).initial,
      rule: rule.id, source: rule.source, length: steps.length, steps, ...details });
  }

  function trap(name, state, path) {
    const { report, rule } = protocols.get(name);
    if (!report.withoutExit.includes(state)) return;
    const reason = report.deadEnds.includes(state) ? 'dead-end'
      : report.closedCycles.some(group => group.includes(state)) ? 'closed-cycle' : 'no-terminal-path';
    record('termination.no-exit', name, state, rule, path.steps,
      { reason, ...(path.scenario && { scenario: path.scenario }) });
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
      if (/"(?:next|always|eventually|until|within|before|after)":/.test(JSON.stringify(expr))) return;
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
    record(code, name, state, rule, [...node.path, step], {
      reason: first.code, alternatives: conflicts, outcomes: op.returns,
      ...(node.scenario && { scenario: node.scenario }),
    });
  }

  function finish() {
    const results = [...shortest.values()].sort((a, b) => a.length - b.length);
    const diagnostics = results.map(({ code, rule, source, state, steps }, i) => ({
      severity: 'warning', code, rule, source, counterexample: i,
      message: descriptions[code] + ' — ' + state + ' (' + steps.length + ' шагов)',
    }));
    return { results, diagnostics };
  }
  return { trap, failure, finish };
}
