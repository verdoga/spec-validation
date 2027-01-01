import { receiverKey } from './receiver.mjs';
import { budget, unknown } from './expression-values.mjs';
import { sameSnapshot } from './expression-time.mjs';
import { fixtureType, type FixtureValue } from './fixture-values.mjs';
import type { Rule } from './model.mjs';
import type {
  AddEdge, Call, CallStep, NodeKey, ScenarioGraph, SnapshotStep, StateStep, Step, Stop, Unavailable, Values, VerifyValue,
} from './scenario-model.mjs';
import type { Binding, TypeIndex } from './trace-types.mjs';

// Между последним действием и ожидаемым отказом допускается только
// наблюдение после того же действия. Остальные проверки принадлежат префиксу.
export function violationTarget(steps: readonly Step[]) {
  if (steps.at(-1)?.action !== 'violation') return;
  let i = steps.length - 2;
  while (i >= 0) {
    const step = steps[i];
    if (step.action !== 'timing' && !(step.action === 'snapshot' && !step.initial)) break;
    i--;
  }
  const call = steps[i];
  if (call?.action !== 'call') return;
  while (++i < steps.length - 1) {
    const observation = steps[i];
    if (!('alias' in observation) || observation.alias !== call.alias) return;
  }
  return call;
}

type Observation = SnapshotStep | StateStep;
type Pair = { old?: SnapshotStep; new?: SnapshotStep };
type Previous = { value: FixtureValue; alias: string };
type InstanceKey = (scope: string, rule: Rule) => string;
const complete = (pair?: Pair): pair is Required<Pair> => !!pair?.old && !!pair.new;

// До нормализации ключи и данные имеют тот же формат, что и обычные фикстуры.
// Ссылки разрешаем сразу, пока доступны только предыдущие результаты.
export function snapshotInputs(index: TypeIndex, stop: Stop, checkValue: VerifyValue) {
  const values = new Map<Observation, Binding>(), pairs = new Map<string, Pair>();
  const previous = new Map<string, Map<string | undefined, Previous>>();
  // Ссылки на одну и ту же большую запись не размножают её при каждом наблюдении.
  const normalized = new WeakMap<object, Map<string, FixtureValue>>();

  function reference(input: NonNullable<CallStep['receiver']>, step: Observation | CallStep,
      bindings: Values, unavailable?: Unavailable, parent?: string) {
    if (!Object.hasOwn(input, 'ref')) return;
    if (typeof input.ref !== 'string' || !input.ref || Object.hasOwn(input, 'value')) {
      stop('INVALID_REFERENCE', 'Ожидается одна ссылка на значение', step);
    }
    const [name, ...parts] = input.ref.split('.');
    const binding = bindings.get(name);
    if (!binding || unavailable?.(name, parent)) stop('INVALID_REFERENCE', 'Недоступная ссылка ' + input.ref, step);
    const record = index.project(binding, parts);
    if (record.error !== undefined) stop('INVALID_REFERENCE', record.error, step);
    return record;
  }

  function observe(step: Observation, bindings: Values, names: ReadonlyMap<string, Call>,
      unavailable?: Unavailable, parent?: string) {
    const record = reference(step, step, bindings, unavailable, parent);
    if (record) values.set(step, record);
    if (step.action !== 'snapshot') return;
    if (step.initial === names.has(step.alias)) stop('SNAPSHOT_POSITION', 'Неверное место снимка ' + step.alias, step);
    if (!pairs.has(step.alias)) pairs.set(step.alias, {});
    const pair = pairs.get(step.alias)!, side = step.initial ? 'old' : 'new';
    if (pair[side]) stop('DUPLICATE_SNAPSHOT', 'Повтор снимка ' + step.alias, step);
    pair[side] = step;
  }

  function fixture(step: Observation | CallStep, type: string, path: string, rule?: Rule,
      binding = step.action === 'call' ? undefined : values.get(step),
      input = binding ? binding.value : step.action === 'call' ? step.receiver?.value : step.value): FixtureValue {
    if (binding?.type && !index.accepts(type, binding.type)) {
      stop('TYPE_MISMATCH', path + ' ожидает ' + type + ', передано ' + binding.type, step, rule);
    }
    // У ссылки собственный тип. Повторный разбор как базовой модели
    // теряет имя подтипа или ошибочно отвергает его дополнительные поля.
    if (binding && step.action === 'snapshot') type = binding.type;
    const object = input !== null && typeof input === 'object' ? input : undefined;
    const cache = object && normalized.get(object);
    if (cache?.has(type)) return cache.get(type)!;
    if (input === undefined || !budget().fits(input)) {
      stop('CONDITION_UNKNOWN', 'Нет данных или превышен бюджет ' + path, step, rule);
    }
    const { value, error } = index.normalize(input, type, {}, path);
    if (error !== undefined) stop('TYPE_MISMATCH', error, step, rule);
    if (binding && object) {
      if (cache) cache.set(type, value);
      else normalized.set(object, new Map([[type, value]]));
    }
    return value;
  }

  function receiver(step: CallStep, rules: readonly Rule[], bindings: Values, unavailable?: Unavailable) {
    const rule = rules.find(r => r.kind === 'receiver');
    if (!rule) {
      if (Object.hasOwn(step, 'receiver')) stop('UNRELATED_RECEIVER', 'Получатель операции не объявлен', step);
      return;
    }
    if (rules.some(r => r !== rule && r.kind === 'receiver')) {
      stop('INVALID_RECEIVER', 'Допустим один получатель операции', step, rule);
    }
    if (!step.receiver || typeof step.receiver !== 'object' || Array.isArray(step.receiver)) {
      stop('RECEIVER_REQUIRED', 'Укажите ключ получателя операции', step, rule);
    }
    const type = rule.args[0];
    if (rule.args.length !== 1 || !index.scalar(type)) stop('TYPE_MISMATCH', 'Неизвестный скалярный тип получателя', step, rule);
    const binding = reference(step.receiver, step, bindings, unavailable, step.parent);
    const value = fixture(step, type, 'receiver', rule, binding);
    const key = receiverKey(value);
    if (key === unknown) stop('CONDITION_UNKNOWN', 'Пустой ключ получателя или превышен бюджет', step, rule);
    checkValue(value, type, 'receiver', step);
    return { value, key, type };
  }

  function load(call: Call, key: InstanceKey) {
    const { step, rules, context } = call;
    const pair = pairs.get(step.alias);
    const rule = rules.find(r => r.kind === 'snapshot');
    if (!rule) {
      if (pair) stop('UNRELATED_SNAPSHOT', 'Снимок не объявлен у ' + call.op.id, pair.old ?? pair.new!);
      return;
    }
    if (!complete(pair)) stop('CONDITION_UNKNOWN', 'Нужны снимки до и после ' + step.alias, step, rule);
    const [type, scope]: string[] = rule.args;
    const token = scope ? key(scope, rule) : undefined;
    if (!previous.has(type)) previous.set(type, new Map());
    const instances = previous.get(type)!, last = instances.get(token);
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

  function finish(names: ReadonlyMap<string, Call>) {
    for (const [alias, pair] of pairs) if (!names.has(alias)) {
      stop('UNKNOWN_CALL', 'Не найден вызов ' + alias, pair.old ?? pair.new!);
    }
  }
  return { observe, receiver, fixture, load, finish };
}

export function checkAtomic(call: Call, rule: Rule, index: TypeIndex, stop: Stop) {
  const { snapshot, type } = call;
  if (!snapshot || snapshot.rule.args[0] !== rule.args[0] || !type || !index.types.get(type)?.error) return;
  const same = sameSnapshot(snapshot.old, snapshot.next, budget());
  if (same === unknown) stop('CONDITION_UNKNOWN', 'Превышен бюджет сравнения снимков', call.step, rule);
  if (!same) stop('ATOMIC_CHANGED', 'Изменены данные при атомарном отказе ' + rule.args[0],
    snapshot.pair.new, rule);
}

export function snapshotEdges(call: Call, confirmed: boolean, edge: AddEdge, key: NodeKey, graph: ScenarioGraph) {
  if (!call.snapshot) return;
  const { rule, pair, previous } = call.snapshot, id = key(call.step.alias);
  const attrs = confirmed ? { rule: rule.id } : {};
  for (const side of ['old', 'new'] as const) {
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
