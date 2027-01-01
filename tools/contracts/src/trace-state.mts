import { budget, unknown } from './expression-values.mjs';
import { protocolOf } from './termination.mjs';
import { snapshotInputs } from './trace-snapshots.mjs';
import type { FixtureValue } from './fixture-values.mjs';
import type { Rule, Spec } from './model.mjs';
import type { Call, StateStep, Step, Stop, VerifyValue } from './scenario-model.mjs';
import type { TypeIndex } from './trace-types.mjs';

type Protocol = { name: string; initial: string } & (
  | { multiple: true; scope: string }
  | { multiple: false; scope?: string }
);
type ProtocolTree = Map<string, ProtocolTree | Protocol>;
type Instance = { number: number; history: { position: number; member: string }[] };
type Instances = Map<Protocol, Map<string | undefined, Instance>>;
type View = Record<string, unknown>;

// У каждого экземпляра свой список изменений. Момент чтения — количество
// уже завершённых вызовов. Отложенные условия видят то же состояние.
function at(instances: Instances, protocol: Protocol, token?: string, position = Infinity) {
  const history = instances.get(protocol)?.get(token)?.history;
  if (!history || history[0].position > position) return protocol.initial;
  const latest = history[history.length - 1];
  if (latest.position <= position) return latest.member;
  let left = 0, right = history.length;
  while (left + 1 < right) {
    const middle = Math.floor((left + right) / 2);
    if (history[middle].position <= position) left = middle;
    else right = middle;
  }
  return history[left].member;
}

const emptyView: View = Object.freeze(Object.defineProperty(Object.create(null), 'data', { value: undefined }));

// Каталог путей строится один раз. Снимок хранит только позицию в истории,
// ключи конкретного вызова и его данные. Поиск не копирует соседние ветви.
function view(tree: ProtocolTree, instances: Instances, keys: Call['keys'], position: number,
    data?: FixtureValue, root = true): View {
  if (!tree.size) return data === undefined ? emptyView : Object.assign(Object.create(null), { data });
  const hasData = root && data !== undefined;
  return new Proxy<View>(Object.create(null), {
    ownKeys: () => hasData && !tree.has('data') ? [...tree.keys(), 'data'] : [...tree.keys()],
    getOwnPropertyDescriptor(_, name) {
      if (typeof name !== 'string') return;
      if (tree.has(name) || hasData && name === 'data') return { configurable: true, enumerable: true };
      // Отсутствие наблюдения на соседнем шаге времени не означает
      // одновременного отсутствия проверяемого поля в обоих снимках.
      if (root && name === 'data') return { configurable: true, enumerable: false };
    },
    get(_, name) {
      if (typeof name !== 'string') return;
      if (hasData && name === 'data') return data;
      const child = tree.get(name);
      if (child instanceof Map) return view(child, instances, keys, position, undefined, false);
      if (!child) return;
      const token = child.multiple ? keys?.get(child.scope) : undefined;
      if (child.multiple && token === undefined) return;
      return at(instances, child, token, position).slice(child.name.length + 1);
    },
  });
}

export function protocolIndex(ir: Pick<Spec, 'rules'>) {
  const protocols = new Map<string, Protocol>(), tree: ProtocolTree = new Map(), scopes = new Set<string>();
  for (const r of ir.rules) {
    if (r.kind === 'snapshot' && r.args[1]) scopes.add(r.args[1]);
    if (r.kind !== 'protocol') continue;
    const [initial, scope, options] = r.args;
    const multiple = options?.instances === true;
    if (multiple) scopes.add(scope);
    const protocol: Protocol = { name: r.owner, initial, scope, multiple };
    protocols.set(r.owner, protocol);
    const parts = r.owner.split('.'), field = parts.pop()!;
    let node = tree;
    for (const part of parts) {
      // Внутренние узлы пути соответствуют пространствам имён, в листьях находятся протоколы.
      if (!node.has(part)) node.set(part, new Map());
      node = node.get(part) as ProtocolTree;
    }
    node.set(field, protocol);
  }
  return { protocols, tree, scopes };
}

export function traceState(ir: Spec, index: TypeIndex, stop: Stop, checkValue: VerifyValue, catalog = protocolIndex(ir)) {
  const { protocols, tree, scopes } = catalog;
  const inputs = snapshotInputs(index, stop, checkValue);
  // Состояния создаются только у затронутых протоколов конкретного прогона.
  const instances: Instances = new Map(), tokens = new Map<Protocol, string>();

  function instanceKeys(call: Call) {
    if (scopes.size) {
      call.keys = new Map();
      for (const field of call.op.parameters) {
        if (!scopes.has(field.type) || field.type === call.receiver?.type) continue;
        const token = budget().key(call.context.arg[field.name]);
        call.keys.set(field.type, call.keys.has(field.type) || token === unknown ? undefined : token);
      }
      if (call.receiver) call.keys.set(call.receiver.type, call.receiver.key);
    }
  }

  function begin(call: Call) {
    const { context: ctx, step } = call;
    const required = (scope: string, rule: Rule) => {
      const token = call.keys?.get(scope);
      if (token === undefined) stop('CONDITION_UNKNOWN', 'Нет однозначного значения ключа ' + scope, step, rule);
      return token;
    };
    for (const [name, group] of call.transitions ?? []) {
      const protocol = protocols.get(name);
      if (protocol?.multiple) required(protocol.scope, group.first);
    }
    inputs.load(call, required);
    ctx.old = ctx.state = view(tree, instances, call.keys, ctx.index, call.snapshot?.old);
  }

  function end(call: Call) {
    const ctx = call.context;
    ctx.new = view(tree, instances, call.keys, ctx.index + 1, call.snapshot?.next);
  }

  function current(call: Call, name: string, rule?: Rule) {
    const protocol = protocols.get(name);
    if (!protocol) stop('UNKNOWN_PROTOCOL', 'Протокол не зарегистрирован ' + name, call.step);
    const { scope } = protocol;
    if (protocol.multiple) {
      const token = call.keys?.get(protocol.scope);
      if (token === undefined) stop('CONDITION_UNKNOWN', 'Нет однозначного значения ключа ' + protocol.scope, call.step, rule);
      return at(instances, protocol, token);
    }
    if (scope) {
      const fields = call.op.parameters.filter(p => p.type === scope && Object.hasOwn(call.context.arg, p.name));
      if (fields.length > 1) stop('CONDITION_UNKNOWN', 'Неоднозначный ключ ' + scope, call.step);
      if (fields.length === 1) {
        const key = fields[0].name, value = call.context.arg[key];
        const token = value === undefined ? 'ref:' + call.context.metadata['arg.' + key].origin
          : 'value:' + JSON.stringify(value);
        if (tokens.has(protocol) && tokens.get(protocol) !== token) {
          stop('SCOPE_MISMATCH', 'Смена экземпляра протокола ' + name, call.step);
        }
        tokens.set(protocol, token);
      }
    }
    return at(instances, protocol);
  }

  function advance(call: Call, name: string, member: string) {
    const protocol = protocols.get(name)!;
    const token = protocol.multiple ? call.keys?.get(protocol.scope) : undefined;
    if (!instances.has(protocol)) instances.set(protocol, new Map());
    const group = instances.get(protocol)!;
    if (!group.has(token)) group.set(token, { number: group.size, history: [] });
    const instance = group.get(token)!;
    instance.history.push({ position: call.context.index + 1, member });
    if (protocol.multiple) (call.instances ??= new Map()).set(name, instance.number);
  }

  function assertState(step: StateStep, call?: Call): boolean {
    const name = protocolOf(step.state), protocol = protocols.get(name);
    if (!protocol) stop('UNKNOWN_PROTOCOL', 'Неизвестный протокол ' + name, step);
    if (!step.initial && !call?.protocols.has(name)) {
      stop('UNRELATED_STATE', 'Последний вызов не управляет ' + name, step);
    }
    const keyed = !!step.ref || Object.hasOwn(step, 'value');
    if (protocol.multiple !== keyed) {
      stop('STATE_SCOPE', protocol.multiple ? 'Укажите ключ ' + name : 'Ключ не предусмотрен для ' + name, step);
    }
    let token: string | undefined;
    if (protocol.multiple) {
      const key = budget().key(inputs.fixture(step, protocol.scope, 'scope'));
      if (key === unknown) stop('CONDITION_UNKNOWN', 'Неизвестный ключ ' + name, step);
      token = key;
    }
    const actual = at(instances, protocol, token);
    if (actual !== step.state) stop('STATE_MISMATCH', 'Ожидалось ' + step.state + ', получено ' + actual, step);
    return !step.initial && (!protocol.multiple || token === call?.keys?.get(protocol.scope));
  }

  function finish(names: ReadonlyMap<string, Call>, calls: readonly Call[], steps: readonly Step[]) {
    for (const call of calls) instanceKeys(call);
    inputs.finish(names, calls, steps);
  }

  return { begin, end, current, advance, assertState, observe: inputs.observe, receiver: inputs.receiver,
    finish, lastSnapshot: inputs.lastSnapshot };
}
