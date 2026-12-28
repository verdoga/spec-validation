import { budget, unknown } from './expression-values.mjs';
import { sameSnapshot } from './expression-time.mjs';
import { fixtureType } from './fixture-values.mjs';

// Между последним действием и ожидаемым отказом допускается только
// наблюдение после того же действия. Остальные проверки принадлежат префиксу.
export function violationTarget(steps) {
  if (steps.at(-1)?.action !== 'violation') return;
  let i = steps.length - 2;
  while (steps[i]?.action === 'timing' || steps[i]?.action === 'snapshot' && !steps[i].initial) i--;
  const call = steps[i];
  if (call?.action !== 'call') return;
  while (++i < steps.length - 1) if (steps[i].alias !== call.alias) return;
  return call;
}

// До нормализации ключи и данные имеют тот же формат, что и обычные фикстуры.
// Ссылки разрешаем сразу, пока доступны только предыдущие результаты.
export function snapshotInputs(index, stop, checkValue) {
  const values = new Map(), pairs = new Map(), previous = new Map();
  // Ссылки на одну и ту же большую запись не размножают её при каждом наблюдении.
  const normalized = new WeakMap();

  function observe(step, bindings, names, unavailable, parent) {
    if (step.ref && Object.hasOwn(step, 'value')) stop('INVALID_REFERENCE', 'Указаны ссылка и данные', step);
    if (step.ref) {
      const [name, ...parts] = step.ref.split('.');
      if (!bindings.has(name) || unavailable?.(name, parent)) {
        stop('INVALID_REFERENCE', 'Недоступная ссылка ' + step.ref, step);
      }
      const record = index.project(bindings.get(name), parts);
      if (record.error) stop('INVALID_REFERENCE', record.error, step);
      values.set(step, record);
    }
    if (step.action !== 'snapshot') return;
    if (step.initial === names.has(step.alias)) stop('SNAPSHOT_POSITION', 'Неверное место снимка ' + step.alias, step);
    if (!pairs.has(step.alias)) pairs.set(step.alias, {});
    const pair = pairs.get(step.alias), side = step.initial ? 'old' : 'new';
    if (pair[side]) stop('DUPLICATE_SNAPSHOT', 'Повтор снимка ' + step.alias, step);
    pair[side] = step;
  }

  function fixture(step, type, path, rule) {
    const input = values.get(step) ?? step;
    if (input.type && !index.accepts(type, input.type)) {
      stop('TYPE_MISMATCH', path + ' ожидает ' + type + ', передано ' + input.type, step, rule);
    }
    // У ссылки собственный тип. Повторный разбор как базовой модели
    // теряет имя подтипа или ошибочно отвергает его дополнительные поля.
    if (step.ref && step.action === 'snapshot') type = input.type;
    const cache = normalized.get(input.value);
    if (cache?.has(type)) return cache.get(type);
    if (input.value === undefined || !budget().fits(input.value)) {
      stop('CONDITION_UNKNOWN', 'Нет данных или превышен бюджет ' + path, step, rule);
    }
    const { value, error } = index.normalize(input.value, type, {}, path);
    if (error) stop('TYPE_MISMATCH', error, step, rule);
    if (step.ref && input.value && typeof input.value === 'object') {
      if (!cache) normalized.set(input.value, new Map());
      normalized.get(input.value).set(type, value);
    }
    return value;
  }

  function load(call, key) {
    const { step, rules, context } = call;
    const pair = pairs.get(step.alias);
    const rule = rules.find(r => r.kind === 'snapshot');
    if (!rule) {
      if (pair) stop('UNRELATED_SNAPSHOT', 'Снимок не объявлен у ' + call.op.id, pair.old ?? pair.new);
      return;
    }
    if (!pair?.old || !pair.new) {
      stop('CONDITION_UNKNOWN', 'Нужны снимки до и после ' + step.alias, step, rule);
    }
    const [type, scope] = rule.args;
    const token = scope ? key(scope, rule) : undefined;
    if (!previous.has(type)) previous.set(type, new Map());
    const instances = previous.get(type), last = instances.get(token);
    const old = fixture(pair.old, type, 'old.data', rule), next = fixture(pair.new, type, 'new.data', rule);
    const beforeType = fixtureType(old) ?? type, afterType = fixtureType(next) ?? type;
    checkValue(old, beforeType, 'old.data', pair.old);
    checkValue(next, afterType, 'new.data', pair.new);
    if (last) {
      const same = sameSnapshot(last.value, old, budget());
      if (same === unknown) stop('CONDITION_UNKNOWN', 'Превышен бюджет сравнения снимков', pair.old, rule);
      if (!same) stop('SNAPSHOT_MISMATCH', 'Снимок до ' + step.alias + ' отличается от снимка после ' +
        last.alias, pair.old, rule);
    }
    context.metadata['old.data'] = { type: beforeType };
    context.metadata['new.data'] = { type: afterType };
    call.snapshot = { old, next, rule, pair, previous: last?.alias };
    instances.set(token, { value: next, alias: step.alias });
  }

  function finish(names) {
    for (const [alias, pair] of pairs) if (!names.has(alias)) {
      stop('UNKNOWN_CALL', 'Не найден вызов ' + alias, pair.old ?? pair.new);
    }
  }
  return { observe, fixture, load, finish };
}

export function checkAtomic(call, rule, index, stop) {
  if (call.snapshot?.rule.args[0] !== rule.args[0] || !index.types.get(call.type)?.error) return;
  const same = sameSnapshot(call.snapshot.old, call.snapshot.next, budget());
  if (same === unknown) stop('CONDITION_UNKNOWN', 'Превышен бюджет сравнения снимков', call.step, rule);
  if (!same) stop('ATOMIC_CHANGED', 'Изменены данные при атомарном отказе ' + rule.args[0],
    call.snapshot.pair.new, rule);
}

export function snapshotEdges(call, confirmed, edge, key, graph) {
  if (!call.snapshot) return;
  const { rule, pair, previous } = call.snapshot, id = key(call.step.alias);
  const attrs = confirmed ? { rule: rule.id } : {};
  for (const side of ['old', 'new']) {
    const step = pair[side], node = id + ':' + side;
    graph.addNode(node, { kind: 'snapshot', type: rule.args[0], source: step.source });
    if (step.ref) {
      const [ref, ...field] = step.ref.split('.');
      edge(key(ref), 'snapshotSource', node, { field: field.join('.') });
    }
  }
  edge(id + ':old', 'beforeData', id, attrs);
  edge(id, 'afterData', id + ':new', attrs);
  if (previous) edge(key(previous) + ':new', 'continues', id + ':old', attrs);
}
