import { unknown } from './expression-values.mjs';
import { recoveryPlan, recoverySites } from './recovery-plan.mjs';
import { sameElement } from './trace-iterations.mjs';
import type { Rule } from './model.mjs';
import type { Call, Step, Stop } from './scenario-model.mjs';
import type { TypeIndex } from './trace-types.mjs';

type Phase = 'writing' | 'rollback-required' | 'pending-old' | 'committed' | 'pending-new' | 'restored-old' | 'restored-new';
type Observation = Parameters<Stop>[2];
type Completion = { alias: string; end: number; pending: boolean };
type Timeline = { positions: Map<Step, number>; results: Map<string, number> };

function fieldValue(object: unknown, field: string) {
  if (object !== null && typeof object === 'object' && Object.hasOwn(object, field)) {
    return (object as Record<string, unknown>)[field];
  }
}

export function recoveryTrace(steps: readonly Step[], index: TypeIndex, stop: Stop) {
  let timeline: Timeline | undefined;
  const models = new Map<string, Map<string | undefined, Completion>>();

  function check(call: Call, rule: Rule) {
    if (!timeline) {
      timeline = { positions: new Map(), results: new Map() };
      for (const [position, step] of steps.entries()) {
        timeline.positions.set(step, position);
        if (step.action === 'result') timeline.results.set(step.alias, position);
      }
    }
    checkRecoveryTrace(call, rule, index, stop, timeline, models);
  }
  return check;
}

function checkRecoveryTrace(call: Call, rule: Rule, index: TypeIndex, stop: Stop, { positions, results }: Timeline,
    models: Map<string, Map<string | undefined, Completion>>) {
  const plan = recoveryPlan(rule.args[0]);
  if (typeof plan === 'string') stop('RECOVERY_PLAN', plan, call.step, rule);
  const { snapshot } = call;
  if (!snapshot) stop('CONDITION_UNKNOWN', 'Для модели восстановления нужны снимки', call.step, rule);
  const [model, scope]: string[] = snapshot.rule.args;
  const instance = scope === undefined ? undefined : call.keys?.get(scope);
  if (!models.has(model)) models.set(model, new Map());
  const instances = models.get(model)!;
  const prior = instances.get(instance), start = positions.get(call.step)!;
  if (prior && prior.end >= start) {
    stop('RECOVERY_ORDER', 'Предыдущая публикация того же экземпляра ещё не завершилась — ' + prior.alias, call.step, rule);
  }
  if (prior?.pending) {
    stop('RECOVERY_REQUIRED', 'После предыдущей публикации требуется восстановление того же экземпляра — ' + prior.alias,
      call.step, rule);
  }
  const { writes } = plan, { old } = snapshot;
  const outcomeAt = results.get(call.step.alias), snapshotAt = positions.get(snapshot.pair.new)!;
  if (outcomeAt !== undefined && snapshotAt < outcomeAt) {
    stop('RECOVERY_ORDER', 'Итоговый снимок получен до результата публикации', snapshot.pair.new, rule);
  }
  const sites = new Map(recoverySites(plan).map(reference => [reference.site, reference]));
  const values: unknown[] = [];
  const seen = new Set<string>();
  let phase: Phase = 'writing', previous: Call | undefined;

  function check(data: unknown, count: number, at: Observation, code: string) {
    for (const [position, { field }] of writes.entries()) {
      const actual = fieldValue(data, field);
      const expected = position < count ? values[position] : fieldValue(old, field);
      const same = actual === undefined || expected === undefined ? unknown : sameElement(actual, expected);
      if (same === unknown) stop('CONDITION_UNKNOWN', 'Не удалось сравнить значение поля ' + field, at, rule);
      if (!same) stop(code, 'Поле ' + field + ' отличается от значения ' +
        (position < count ? 'нового' : 'старого') + ' набора', at, rule);
    }
  }

  function failed(item: Call) {
    if (!item.type) stop('CONDITION_UNKNOWN', 'Нет исхода вызова ' + item.step.alias, item.step, rule);
    return index.types.get(item.type)?.error === true;
  }

  for (const child of call.aliases?.values() ?? []) {
    const reference = sites.get(child.step.site!);
    if (!reference) continue;
    const { role, site } = reference;
    const order = (message: string) => stop('RECOVERY_ORDER', message + ' — ' + site, child.step, rule);
    if (seen.has(site)) order('Шаг модели уже выполнялся');
    seen.add(site);
    if (previous && (previous.returnAt ?? previous.confirmedAt ?? previous.context.index + 1) > child.context.index) {
      order('Исход предыдущего шага модели ещё не наблюдался');
    }
    previous = child;
    const returned = results.get(child.step.alias) ?? positions.get(child.step)!;
    if (outcomeAt !== undefined && outcomeAt < returned) {
      stop('RECOVERY_ORDER', 'Результат публикации получен до исхода ' + site, call.step.expected ?? call.step, rule);
    }
    if (snapshotAt < returned) {
      stop('RECOVERY_ORDER', 'Итоговый снимок получен до исхода ' + site, snapshot.pair.new, rule);
    }
    const error = failed(child);
    switch (role) {
      case 'write':
        if (phase !== 'writing' || reference.index !== values.length) order('Шаг записи выполнен вне очереди');
        if (error) phase = 'rollback-required';
        else values.push(child.context.arg[reference.write.value]);
        break;
      case 'commit':
        if (phase !== 'writing' || values.length !== plan.writes.length) order('Фиксация требует завершения всех записей');
        phase = error ? 'rollback-required' : 'committed';
        break;
      case 'rollback':
        if (phase !== 'rollback-required') order('Откат требует сбоя до фиксации');
        phase = error ? 'pending-old' : 'restored-old';
        break;
      case 'recover':
        if (phase === 'committed') phase = 'pending-new';
        else if (phase === 'rollback-required') phase = 'pending-old';
        if (phase !== 'pending-old' && phase !== 'pending-new') order('Восстановление требует прерванной публикации');
        if (!error) phase = phase === 'pending-new' ? 'restored-new' : 'restored-old';
        break;
      case 'read':
        if (error) break;
        if (phase === 'rollback-required' || phase === 'pending-old' || phase === 'pending-new' ||
            phase === 'writing' && values.length !== 0) {
          stop('RECOVERY_PENDING_READ', 'Обычное чтение прошло до фиксации или завершения восстановления',
            child.step.expected ?? child.step, rule);
        }
        check(child.result, phase === 'committed' || phase === 'restored-new' ? values.length : 0,
          child.step.expected ?? child.step, 'RECOVERY_READ');
        break;
    }
  }

  const error = failed(call);
  if (!error && phase !== 'committed' && phase !== 'restored-new') {
    stop('RECOVERY_OUTCOME', 'Успешный результат публикации требует подтверждённой фиксации и готовности нового набора',
      call.step, rule);
  }
  check(snapshot.next, phase === 'restored-old' ? 0 : values.length, snapshot.pair.new, 'RECOVERY_SNAPSHOT');
  instances.set(instance, { alias: call.step.alias, end: snapshotAt,
    pending: error && phase !== 'restored-old' && phase !== 'restored-new' });
}
