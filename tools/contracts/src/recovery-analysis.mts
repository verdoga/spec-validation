import type { MultiDirectedGraph } from 'graphology';
import { recoveryPlan, recoverySites, type RecoveryPlan } from './recovery-plan.mjs';
import type { Operation, Parameter, ReportRule, Rule } from './model.mjs';
import type { TypeIndex } from './trace-types.mjs';

export interface RecoveryPlanResult {
  rule: string;
  operation: string;
  status: 'verified' | 'violated' | 'unchecked';
  reason: 'abstract-fault-model' | 'invalid-plan' | 'invalid-dependency' | 'recovery-violation';
  faultPoints?: number;
}

interface Context {
  index: TypeIndex;
  ops: ReadonlyMap<string, Operation>;
  snapshots: ReadonlyMap<string, Rule>;
  call(owner: string, site: string): Rule | undefined;
  invalid: ReadonlySet<string | undefined>;
  behavior: MultiDirectedGraph;
  report: ReportRule;
}

function verifyModel(rule: Rule, plan: RecoveryPlan, report: ReportRule) {
  let valid = true;
  const first = plan.writes[0], second = plan.writes[1];
  const before = ['write ' + first.site, 'fault after ' + first.site + ' before ' + plan.commit];
  const failedRollback = [...before, 'rollback failed ' + plan.rollback];
  function violation(code: string, message: string, trace: string[], state: Record<string, unknown>) {
    valid = false;
    report(rule, code, message + ' (' + trace.join(' → ') + ')', 'error', { value: { trace, ...state } });
  }

  // После любого среза до commit достаточно знать длину записанного префикса.
  // Успешные rollback и recover заменяют весь набор указанным поколением.
  if (plan.rollbackRestores !== 'old') violation('recovery.rollback', 'Откат должен восстановить старый набор',
    [...before, 'rollback ' + plan.rollback + ' -> new'], { expected: 'old', actual: 'new', written: 1 });
  if (plan.recoverBeforeCommit !== 'old') violation('recovery.before-commit', 'До фиксации должен восстановиться старый набор',
    [...failedRollback, 'recover ' + plan.recover + ' -> new'], { expected: 'old', actual: 'new', written: 1 });
  if (plan.recoverAfterCommit !== 'new') violation('recovery.after-commit', 'После фиксации должен восстановиться новый набор',
    [...plan.writes.map(write => 'write ' + write.site), 'commit ' + plan.commit,
      'fault after ' + plan.commit, 'recover ' + plan.recover + ' -> old'],
    { expected: 'new', actual: 'old', written: plan.writes.length });
  if (plan.pendingRead === 'allow') {
    const fields = second ? { [first.field]: 'new', [second.field]: 'old' } : { [first.field]: 'new' };
    const message = second ? 'Чтение при незавершённом восстановлении открывает смешанный набор ' +
      first.field + '=new, ' + second.field + '=old' : 'Чтение разрешено при незавершённом восстановлении';
    violation('recovery.pending-read', message, [...failedRollback, 'read ' + plan.read],
      { committed: false, pending: true, written: 1, fields });
  }
  return valid;
}

function modelGraph(behavior: MultiDirectedGraph, rule: Rule, plan: RecoveryPlan, result: RecoveryPlanResult) {
  const { id, owner, source } = rule;
  const node = (phase: string, attributes: Record<string, unknown> = {}) => {
    const key = id + '#phase:' + phase;
    behavior.addNode(key, { kind: 'RecoveryPhase', phase, owner, source, ...attributes });
    return key;
  };
  const edge = (from: string, kind: string, to: string, details: Record<string, unknown> = {}) =>
    behavior.addDirectedEdgeWithKey(JSON.stringify([from, kind, to, id]), from, to, { kind, rule: id, owner, source, ...details });

  behavior.addNode(id, { kind: 'RecoveryPlan', owner, source, status: result.status, reason: result.reason,
    faultPoints: result.faultPoints });
  edge(owner, 'recoveryPlan', id);
  for (const reference of recoverySites(plan)) {
    const { site, role } = reference;
    edge(id, 'recoverySite', owner + '#' + site, { role,
      ...(role === 'write' && { field: reference.write.field, value: reference.write.value, index: reference.index }) });
  }

  const rollback = node('rollback-required'), pendingOld = node('pending-old'), pendingNew = node('pending-new');
  const committed = node('committed', { generation: 'new' });
  const old = node('stable-old', { generation: 'old' }), next = node('stable-new', { generation: 'new' });
  const stable = { old, new: next };
  let prefix = node('prefix-0', { written: 0 });
  edge(id, 'recoveryStart', prefix);
  edge(prefix, 'recoveryRead', prefix, { site: plan.read, policy: 'allow' });
  for (const [index, { site, field }] of plan.writes.entries()) {
    const following = node('prefix-' + (index + 1), { written: index + 1 });
    edge(prefix, 'recoveryFaultBefore', rollback, { site, written: index, committed: false });
    edge(prefix, 'recoveryWrite', following, { site, field });
    edge(following, 'recoveryFaultAfter', rollback, { site, written: index + 1, committed: false });
    edge(following, 'recoveryRead', following, { site: plan.read, policy: 'blocked' });
    prefix = following;
  }
  edge(prefix, 'recoveryFaultBefore', rollback, { site: plan.commit, written: plan.writes.length, committed: false });
  edge(prefix, 'recoveryCommit', committed, { site: plan.commit });
  edge(committed, 'recoveryFaultAfter', pendingNew, { site: plan.commit, committed: true });
  edge(rollback, 'recoveryRollback', stable[plan.rollbackRestores], { site: plan.rollback });
  edge(rollback, 'recoveryRollbackFailed', pendingOld, { site: plan.rollback });
  edge(rollback, 'recoveryRequired', pendingOld);
  for (const [pending, generation] of [[pendingOld, plan.recoverBeforeCommit], [pendingNew, plan.recoverAfterCommit]] as const) {
    edge(pending, 'recoveryRestore', stable[generation], { site: plan.recover });
    edge(pending, 'recoveryStillPending', pending, { site: plan.recover });
  }
  for (const pending of [rollback, pendingOld, pendingNew]) {
    edge(pending, 'recoveryRead', pending, { site: plan.read, pending: true, policy: plan.pendingRead });
  }
  for (const allowed of [committed, old, next]) {
    edge(allowed, 'recoveryRead', allowed, { site: plan.read, policy: 'allow' });
  }
}

export function checkRecoveryPlans(rules: readonly Rule[], { index, ops, snapshots, call, invalid, behavior, report }: Context) {
  const seen = new Set<string>(), duplicates = new Set<string>();
  for (const { owner } of rules) {
    if (seen.has(owner)) duplicates.add(owner);
    seen.add(owner);
  }
  const signatures = new Map<Operation, { inputs: Map<string, Parameter>; successes: string[]; errors: boolean }>();
  function signature(operation: Operation) {
    let item = signatures.get(operation);
    if (!item) {
      const successes = operation.returns.filter(type => !index.types.get(type)?.error);
      item = { successes, errors: successes.length < operation.returns.length,
        inputs: new Map(operation.parameters.map(parameter => [parameter.name, parameter])) };
      signatures.set(operation, item);
    }
    return item;
  }

  return rules.map(rule => {
    const { owner, id, args } = rule;
    const result: RecoveryPlanResult = { operation: owner, rule: id, status: 'unchecked', reason: 'invalid-plan' };
    const plan = recoveryPlan(args[0]);
    if (duplicates.has(owner)) report(rule, 'recovery.duplicate', 'Допустима одна модель восстановления операции');
    if (typeof plan === 'string' || args.length !== 1) {
      report(rule, 'recovery.options', typeof plan === 'string' ? plan : 'Нужен один объект параметров');
      return result;
    }
    if (duplicates.has(owner) || invalid.has(id)) return result;

    const snapshot = snapshots.get(owner);
    if (!snapshot) {
      report(rule, 'recovery.snapshot', 'Модель восстановления требует @snapshot');
      return result;
    }
    let valid = true, badDependency = invalid.has(snapshot.id);
    const model: string = snapshot.args[0], fields = index.properties(model);
    const usedSites = new Set<string>(), writtenFields = new Set<string>(), dependsOn = new Set([snapshot.id]);
    function problem(code: string, message: string) {
      valid = false;
      report(rule, code, message);
    }
    for (const reference of recoverySites(plan)) {
      const { role, site } = reference, declared = call(owner, site);
      if (usedSites.has(site)) problem('recovery.site', 'Шаг указан в нескольких ролях ' + site);
      usedSites.add(site);
      if (!declared) {
        problem('recovery.site', 'Нет шага @call ' + site);
        continue;
      }
      const [, callee, options] = declared.args;
      const operation = ops.get(callee);
      if (!operation || invalid.has(declared.id)) {
        badDependency = true;
        dependsOn.add(declared.id);
        continue;
      }
      if (options?.forEach !== undefined || options?.sequence !== undefined || (options?.count ?? 1) !== 1) {
        problem('recovery.site', 'Шаг модели должен выполняться один раз ' + site);
      }
      const { inputs, successes, errors } = signature(operation);
      if (!successes.length || (role === 'rollback' || role === 'read' && plan.pendingRead === 'blocked') && !errors) {
        problem('recovery.outcome', 'Для шага не объявлен нужный успешный или ошибочный исход ' + site);
      }
      if (role === 'read' && successes.some(type => !index.accepts(model, type))) {
        problem('recovery.outcome', 'Успешное чтение должно возвращать модель снимка ' + model);
      }
      if (role !== 'write') continue;
      const { field, value } = reference.write;
      const target = fields.get(field), source = inputs.get(value);
      if (writtenFields.has(field)) problem('recovery.field', 'Поле записывается несколько раз ' + field);
      writtenFields.add(field);
      if (!target || target.optional) problem('recovery.field', 'Нужно обязательное поле снимка ' + field);
      if (!source || source.optional) problem('recovery.value', 'Нужен обязательный параметр ' + site + '.' + value);
      if (target && source && !index.accepts(target.type, source.type)) {
        problem('recovery.type', 'Тип ' + site + '.' + value + ' не совместим с типом поля снимка ' + field);
      }
    }
    if (badDependency) {
      result.reason = 'invalid-dependency';
      report(rule, 'recovery.dependency', 'Модель зависит от отклонённых объявлений снимка или шага', 'error',
        { rules: [...dependsOn].filter(id => invalid.has(id)) });
    }
    if (badDependency || !valid) return result;
    const verified = verifyModel(rule, plan, report);
    result.faultPoints = 2 * plan.writes.length + 2;
    result.status = verified ? 'verified' : 'violated';
    result.reason = verified ? 'abstract-fault-model' : 'recovery-violation';
    modelGraph(behavior, rule, plan, result);
    return result;
  });
}
