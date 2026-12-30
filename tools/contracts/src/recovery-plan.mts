type Generation = 'old' | 'new';

interface Write {
  site: string;
  field: string;
  value: string;
}

const roles = ['commit', 'rollback', 'recover', 'read'] as const;
type Role = typeof roles[number];

export interface RecoveryPlan extends Record<Role, string> {
  writes: Write[];
  rollbackRestores: Generation;
  recoverBeforeCommit: Generation;
  recoverAfterCommit: Generation;
  pendingRead: 'blocked' | 'allow';
}

const object = (item: unknown): item is Record<string, unknown> =>
  item !== null && typeof item === 'object' && !Array.isArray(item);
const name = (item: unknown): item is string => typeof item === 'string' && item.trim() === item && item.length > 0;
const generation = (item: unknown): item is Generation => item === 'old' || item === 'new';
const options = new Set(['writes', ...roles, 'rollbackRestores', 'recoverBeforeCommit', 'recoverAfterCommit', 'pendingRead']);

function write(item: unknown): item is Write {
  return object(item) && Object.keys(item).length === 3 && ['site', 'field', 'value'].every(key =>
    Object.hasOwn(item, key) && name(item[key]));
}

function writesList(items: unknown): items is Write[] {
  if (!Array.isArray(items) || !items.length) return false;
  for (let index = 0; index < items.length; index++) {
    if (!Object.hasOwn(items, index) || !write(items[index])) return false;
  }
  return true;
}

export function recoveryPlan(item: unknown): RecoveryPlan | string {
  if (!object(item)) return 'Нужен объект параметров модели восстановления';
  for (const key of Object.keys(item)) if (!options.has(key)) return 'Неизвестный параметр ' + key;
  for (const key of options) if (!Object.hasOwn(item, key)) return 'Не задан параметр ' + key;
  const { writes, commit, rollback, recover, read, rollbackRestores, recoverBeforeCommit, recoverAfterCommit, pendingRead } = item;
  if (!writesList(writes)) {
    return 'В writes нужен непустой массив записей с именами site, field и value';
  }
  if (!name(commit) || !name(rollback) || !name(recover) || !name(read)) {
    return 'В commit, rollback, recover и read нужны полные имена шагов @call';
  }
  if (!generation(rollbackRestores) || !generation(recoverBeforeCommit) || !generation(recoverAfterCommit)) {
    return 'Для каждого результата отката и восстановления укажите old или new';
  }
  if (pendingRead !== 'blocked' && pendingRead !== 'allow') return 'Для pendingRead укажите blocked или allow';
  return { writes, commit, rollback, recover, read, rollbackRestores, recoverBeforeCommit, recoverAfterCommit, pendingRead };
}

export function recoverySites(plan: RecoveryPlan) {
  return [...plan.writes.map((write, index) => ({ site: write.site, role: 'write' as const, write, index })),
    ...roles.map(role => ({ site: plan[role], role }))];
}
