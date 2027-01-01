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
type Previous = { value: FixtureValue; alias: string; side: 'old' | 'new' };
type History = { size: number; nested?: boolean; latest?: number[]; open: Scheduled[]; last?: Previous };
type Scheduled = { call: Call; history: History; start: number; end: number; through: number };
type InstanceKey = (scope: string, rule: Rule) => string;
const complete = (pair?: Pair): pair is Required<Pair> => !!pair?.old && !!pair.new;

// Нумеруем вызовы обходом дерева, отдельно для каждой модели и ключа.
// Вызовы с другими ключами и без снимков сохраняют родство своих потомков.
function scheduleSnapshots(calls: readonly Call[], names: ReadonlyMap<string, Call>, steps: readonly Step[],
    pairs: ReadonlyMap<string, Pair>) {
  const histories = new Map<string, Map<string | undefined, History>>();
  const schedule = new Map<Call, Scheduled>();
  const children: Call[][] = calls.map(() => []);
  const stack: Call[] = [];
  for (const call of calls) {
    if (call.parent) children[call.parent.context.index].push(call);
    else stack.push(call);
    const rule = call.rules.find(r => r.kind === 'snapshot');
    if (!rule || !complete(pairs.get(call.step.alias))) continue;
    const [type, scope] = rule.args, token = scope ? call.keys?.get(scope) : undefined;
    if (scope && token === undefined) continue;
    if (!histories.has(type)) histories.set(type, new Map());
    const instances = histories.get(type)!;
    if (!instances.has(token)) instances.set(token, { size: 0, open: [] });
    schedule.set(call, { call, history: instances.get(token)!, start: -1, end: -1, through: call.context.index });
  }
  const entered = new Set<Call>();
  while (stack.length) {
    const call = stack.at(-1)!, row = schedule.get(call);
    if (entered.has(call)) {
      if (row) {
        row.end = row.history.size;
        if (row.end > row.start + 1) row.history.nested = true;
      }
      stack.pop();
    } else {
      entered.add(call);
      if (row) row.start = row.history.size++;
      for (const child of children[call.context.index]) stack.push(child);
    }
  }
  // Дерево отрезков хранит максимальный номер уже начатого вызова
  // по номерам обхода. При AFTER спрашиваем только о потомках его владельца.
  let position = 0;
  for (const step of steps) {
    if (step.action === 'call') {
      const row = schedule.get(calls[position++]);
      if (!row?.history.nested) continue;
      const { history, start, call } = row;
      const latest = history.latest ??= new Array<number>(2 * history.size).fill(-1);
      for (let at = history.size + start; at > 0; at = Math.floor(at / 2)) {
        latest[at] = call.context.index;
      }
    } else if (step.action === 'snapshot' && !step.initial) {
      const row = schedule.get(names.get(step.alias)!);
      const latest = row?.history.latest;
      if (!row || !latest) continue;
      const size = row.history.size;
      let left = size + row.start + 1, right = size + row.end;
      while (left < right) {
        if (left % 2 === 1) row.through = Math.max(row.through, latest[left++]);
        if (right % 2 === 1) row.through = Math.max(row.through, latest[--right]);
        left = Math.floor(left / 2);
        right = Math.floor(right / 2);
      }
    }
  }
  return schedule;
}

// До нормализации ключи и данные имеют тот же формат, что и обычные фикстуры.
// Ссылки разрешаем сразу, пока доступны только предыдущие результаты.
export function snapshotInputs(index: TypeIndex, stop: Stop, checkValue: VerifyValue) {
  const values = new Map<Observation, Binding>(), pairs = new Map<string, Pair>();
  let schedule: ReturnType<typeof scheduleSnapshots>;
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
    const { value, error } = index.atSource(step.source, () => index.normalize(input, type, {}, path));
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
    const [type, scope] = rule.args;
    if (scope) key(scope, rule);
    const entry = schedule.get(call)!;
    const { history } = entry;
    let enclosing = history.open.at(-1);
    while (enclosing && enclosing.through < context.index) {
      const finished = history.open.pop()!.call;
      history.last = { value: finished.snapshot!.next, alias: finished.step.alias, side: 'new' };
      enclosing = history.open.at(-1);
    }
    if (enclosing && (entry.start <= enclosing.start || enclosing.end <= entry.start || entry.through > enclosing.through)) {
      stop('SNAPSHOT_POSITION', 'Пересекается порядок снимков ' + enclosing.call.step.alias + ' и ' + step.alias,
        pair.old, rule);
    }
    const last = history.last;
    const old = fixture(pair.old, type, 'old.data', rule), next = fixture(pair.new, type, 'new.data', rule);
    const beforeType = fixtureType(old) ?? type, afterType = fixtureType(next) ?? type;
    checkValue(old, beforeType, 'old.data', pair.old);
    checkValue(next, afterType, 'new.data', pair.new);
    if (last) {
      const same = sameSnapshot(last.value, old, budget());
      if (same === unknown) stop('CONDITION_UNKNOWN', 'Превышен бюджет сравнения снимков', pair.old, rule);
      if (!same) {
        const side = last.side === 'old' ? 'до ' : 'после ';
        stop('SNAPSHOT_MISMATCH', 'Снимок до ' + step.alias + ' отличается от снимка ' + side + last.alias, pair.old, rule);
      }
    }
    context.metadata['old.data'] = { type: beforeType };
    context.metadata['new.data'] = { type: afterType };
    call.snapshot = { old, next, rule, pair, ...(last && { previous: { alias: last.alias, side: last.side } }) };
    history.open.push(entry);
    history.last = { value: old, alias: step.alias, side: 'old' };
  }

  function finish(names: ReadonlyMap<string, Call>, calls: readonly Call[], steps: readonly Step[]) {
    for (const [alias, pair] of pairs) if (!names.has(alias)) {
      stop('UNKNOWN_CALL', 'Не найден вызов ' + alias, pair.old ?? pair.new!);
    }
    schedule = scheduleSnapshots(calls, names, steps, pairs);
  }

  // После всех вызовов первым в стеке остаётся последний корневой
  // снимок этой истории. Его итог следует за итогами вложенных снимков.
  const lastSnapshot = (call: Call) => schedule.get(call)?.history.open[0]?.call;
  return { observe, receiver, fixture, load, finish, lastSnapshot };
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
  if (previous) edge(key(previous.alias) + ':' + previous.side, 'continues', id + ':old', attrs);
}
