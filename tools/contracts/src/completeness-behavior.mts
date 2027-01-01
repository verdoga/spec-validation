import { details, metric, section, type CompletenessGap } from './completeness-model.mjs';
import { applicable } from './formalization.mjs';
import type { Diagnostic, Rule, Spec } from './model.mjs';
import type { ResourceReport } from './resources.mjs';
import type { TransitionOutcome } from './transition-outcomes.mjs';

type Details = ReturnType<typeof details>;

// В отчёте нет списка успешно проверенных статических путей по правилам.
// Единица учёта — само правило в контексте вызова, без умножения на
// найденные пути, замечания и повторы в сценариях.
function resourceMetric(ir: Spec, report: ResourceReport | undefined, output: Details, traces: boolean) {
  if (!report) return metric(0, 0, 'skip:resources');
  if (report.status === 'not-evaluated') return metric(0, 0, report.reason);
  const called = new Set<string>(), rules = new Map<string, Rule>();
  for (const rule of ir.rules) {
    if (rule.kind === 'call') called.add(rule.args[1]);
    if (rule.kind === 'acquires' || rule.kind === 'releases') rules.set(rule.id, rule);
  }
  const contexts = new Set<string>(), missing = new Set<string>(), confirmed = new Set<string>();
  for (const rule of rules.values()) if (called.has(rule.owner)) contexts.add(rule.id);
  if (traces) for (const event of report.events) {
    contexts.add(event.rule);
    confirmed.add(event.rule);
  }
  let partial = traces && report.eventsPartial ? 'incomplete-events' : undefined;
  for (const finding of report.findings) {
    const { code, rule, reason, scenario, source, message, resource, operation, alias, outcome } = finding;
    if (!traces && scenario !== undefined) continue;
    if (code === 'resource.limit') partial = 'limit';
    if (code !== 'resource.unknown') {
      if (rule && code !== 'resource.limit') confirmed.add(rule);
      continue;
    }
    if (reason === 'invalid' || reason === 'unknown') {
      partial ??= 'incomplete-events';
      continue;
    }
    // При неизвестной охране основной адрес ведёт к @call. В rules
    // перечислены все затронутые операции с ресурсом, включая парные.
    let identified = false;
    for (const id of [rule, ...(finding.rules ?? [])]) {
      const effect = id && rules.get(id);
      if (!effect || effect.args[0] !== resource) continue;
      identified = true;
      if (missing.has(effect.id)) continue;
      contexts.add(effect.id);
      missing.add(effect.id);
      output.add({ graph: 'behavior', check: 'resources', owner: effect.owner,
        reason: 'resource-unknown', rule: effect.id, resource, source: source ?? effect.source, message,
        operation, scenario, alias, outcome, ...(rule !== effect.id && { blocker: rule }) });
    }
    if (!identified) partial ??= 'incomplete-events';
  }
  let unchecked = 0;
  if (partial === 'limit') {
    for (const id of contexts) if (!missing.has(id) && !confirmed.has(id)) unchecked++;
  }
  return metric(contexts.size, contexts.size - missing.size - unchecked, 'no-resource-context', partial, unchecked);
}

interface Branch { rule: Rule; outcomes: Set<string>; findings: Map<string, TransitionOutcome> }

export function behaviorCompleteness(ir: Spec, diagnostics: readonly Diagnostic[], resources: ResourceReport | undefined,
    traces: boolean, gaps: CompletenessGap[], transitionOutcomes: readonly TransitionOutcome[]) {
  const output = details(gaps), evidence = new Set<string>(), annotated = new Map<string, Rule>();
  const conflicts = new Set<string>(), invalid = new Map<string, Diagnostic>(), blocked = new Map<string, Diagnostic>();
  for (const d of diagnostics) {
    if (!d.rule || d.severity !== 'error') continue;
    if (d.code === 'condition.contradiction') conflicts.add(d.rule);
    else if (d.code.startsWith('condition.') || d.code.startsWith('flow.') || d.code.startsWith('outcome.') ||
        d.code === 'call.callee' || d.code === 'protocol.scope' || d.code === 'snapshot.scope' || d.code.startsWith('receiver.')) {
      if (!invalid.has(d.rule)) invalid.set(d.rule, d);
    }
  }
  const types = new Map(ir.types.map(type => [type.id, type]));
  const states = new Map<string, Rule>(), declared = new Set<string>();
  const signatures = new Map(ir.operations.map(op => [op.id, new Set(op.returns)]));
  const branches = new Map<string, Map<string, Branch>>();
  function branch(owner: string, state: string, rule: Rule) {
    if (!branches.has(owner)) branches.set(owner, new Map());
    const groups = branches.get(owner)!;
    if (!groups.has(state)) groups.set(state, { rule, outcomes: new Set(), findings: new Map() });
    return groups.get(state)!;
  }
  for (const rule of ir.rules) {
    if (rule.kind !== 'protocol') continue;
    for (const state of types.get(rule.owner)?.members ?? []) states.set(state, rule);
    const terminal = rule.args[2]?.terminal;
    if (Array.isArray(terminal)) for (const state of terminal) if (states.get(state) === rule) declared.add(state);
  }
  for (const rule of ir.rules) {
    const { id, kind, owner, args } = rule;
    const signature = signatures.get(owner);
    if (!signature || rule.subject) continue;
    if (!annotated.has(owner)) annotated.set(owner, rule);
    const problem = invalid.get(id);
    if (problem) {
      if (!blocked.has(owner)) blocked.set(owner, problem);
      continue;
    }
    // Противоречие или ложное обязательство уже дают определённый ответ.
    if (!evidence.has(owner) && (conflicts.has(id) || kind === 'acquires' ||
        kind === 'releases' || applicable(rule, true))) evidence.add(owner);
    if (kind !== 'transition') continue;
    const [from, to, outcome] = args;
    if (!states.has(from) || states.get(from) !== states.get(to) || !signature.has(outcome)) continue;
    declared.add(from);
    branch(owner, from, rule).outcomes.add(outcome);
  }
  if (transitionOutcomes.length) {
    const rules = new Map(ir.rules.map(rule => [rule.id, rule]));
    for (const row of transitionOutcomes) {
      const rule = rules.get(row.rule);
      if (row.applicable && rule) branch(row.operation, row.state, rule).findings.set(row.outcome, row);
    }
  }
  for (const op of ir.operations) if (!evidence.has(op.id)) {
    const first = annotated.get(op.id), problem = blocked.get(op.id);
    output.add({ graph: 'behavior', check: 'operations', owner: op.id,
      source: problem?.source ?? first?.source ?? op.source, rule: problem?.rule ?? first?.id,
      reason: problem?.code ?? (first ? 'no-checkable-rule' : 'no-rule'),
      message: problem?.message ?? 'Нельзя проверить поведение ' + op.id + '. Нет содержательного обязательства' });
  }
  for (const [state, rule] of states) if (!declared.has(state)) {
    output.add({ graph: 'behavior', check: 'states', owner: rule.owner, state, rule: rule.id, source: rule.source,
      reason: 'no-exit', message: 'Не задан выход из ' + state + ' или завершение через terminal' });
  }
  let total = 0, checked = 0;
  for (const [owner, groups] of branches) {
    const signature = signatures.get(owner)!;
    for (const [state, branch] of groups) {
      let expected = signature.size, present = branch.outcomes.size;
      for (const [name, finding] of branch.findings) {
        const before = branch.outcomes.has(name);
        if (finding.status === 'forbidden') expected--;
        if (before && !finding.transition) present--;
        if (!before && finding.transition) present++;
      }
      total += expected;
      checked += present;
      if (output.limited || expected === present) continue;
      for (const outcome of signature) {
        const finding = branch.findings.get(outcome);
        if (finding ? finding.status === 'forbidden' || finding.transition : branch.outcomes.has(outcome)) continue;
        output.add({ graph: 'behavior', check: 'outcomes', owner, state, outcome, rule: branch.rule.id,
          reason: 'no-transition', source: branch.rule.source,
          message: 'Нет перехода из ' + state + ' для ' + owner + ' с исходом ' + outcome });
        if (output.limited) break;
      }
    }
  }
  const categories = { operations: metric(signatures.size, evidence.size), states: metric(states.size, declared.size),
    outcomes: metric(total, checked), resources: resourceMetric(ir, resources, output, traces) };
  return section(categories, Object.values(categories), 'empty', output.limited);
}
