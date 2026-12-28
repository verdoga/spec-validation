import { budget, unknown } from './expression-values.mjs';
import { protocolOf } from './termination.mjs';
import { snapshotInputs } from './trace-snapshots.mjs';

// У каждого экземпляра свой список изменений. Момент чтения — количество
// уже завершённых вызовов. Отложенные условия видят то же состояние.
function at(instances, protocol, token, position = Infinity) {
  const history = instances.get(protocol)?.get(token)?.history;
  if (!history || history[0].position > position) return protocol.initial;
  if (history.at(-1).position <= position) return history.at(-1).member;
  let left = 0, right = history.length;
  while (left + 1 < right) {
    const middle = Math.floor((left + right) / 2);
    if (history[middle].position <= position) left = middle;
    else right = middle;
  }
  return history[left].member;
}

const emptyView = Object.freeze(Object.defineProperty(Object.create(null), 'data', { value: undefined }));

// Каталог путей строится один раз. Снимок хранит только позицию в истории,
// ключи конкретного вызова и его данные. Поиск не копирует соседние ветви.
function view(tree, instances, keys, position, data, root = true) {
  if (!tree.size) return data === undefined ? emptyView : Object.assign(Object.create(null), { data });
  const hasData = root && data !== undefined;
  return new Proxy(Object.create(null), {
    ownKeys: () => hasData && !tree.has('data') ? [...tree.keys(), 'data'] : [...tree.keys()],
    getOwnPropertyDescriptor(_, name) {
      if (tree.has(name) || hasData && name === 'data') return { configurable: true, enumerable: true };
      // Отсутствие наблюдения на соседнем шаге времени не означает
      // одновременного отсутствия проверяемого поля в обоих снимках.
      if (root && name === 'data') return { configurable: true, enumerable: false };
    },
    get(_, name) {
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

export function protocolIndex(ir) {
  const protocols = new Map(), tree = new Map(), scopes = new Set();
  for (const r of ir.rules) {
    if (r.kind === 'snapshot' && r.args[1]) scopes.add(r.args[1]);
    if (r.kind !== 'protocol') continue;
    const [initial, scope, options] = r.args;
    const multiple = options?.instances === true;
    if (multiple) scopes.add(scope);
    const protocol = { name: r.owner, initial, scope, multiple };
    protocols.set(r.owner, protocol);
    const parts = r.owner.split('.'), field = parts.pop();
    let node = tree;
    for (const part of parts) {
      if (!node.has(part)) node.set(part, new Map());
      node = node.get(part);
    }
    node.set(field, protocol);
  }
  return { protocols, tree, scopes };
}

export function traceState(ir, index, stop, checkValue, catalog = protocolIndex(ir)) {
  const { protocols, tree, scopes } = catalog;
  const inputs = snapshotInputs(index, stop, checkValue);
  // Состояния создаются только у затронутых протоколов конкретного прогона.
  const instances = new Map(), tokens = new Map();

  function begin(call) {
    const { context: ctx, step } = call;
    if (scopes.size) {
      call.keys = new Map();
      for (const field of call.op.parameters) {
        if (!scopes.has(field.type)) continue;
        const token = budget().key(ctx.arg[field.name]);
        call.keys.set(field.type, call.keys.has(field.type) || token === unknown ? undefined : token);
      }
    }
    const required = (scope, rule) => {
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

  function end(call) {
    const ctx = call.context;
    ctx.new = view(tree, instances, call.keys, ctx.index + 1, call.snapshot?.next);
  }

  function current(call, name) {
    const protocol = protocols.get(name);
    if (!protocol) stop('UNKNOWN_PROTOCOL', 'Протокол не зарегистрирован ' + name, call.step);
    const { scope } = protocol;
    if (protocol.multiple) return at(instances, protocol, call.keys.get(scope));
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

  function advance(call, name, member) {
    const protocol = protocols.get(name), { multiple, scope } = protocol;
    const token = multiple ? call.keys.get(scope) : undefined;
    if (!instances.has(protocol)) instances.set(protocol, new Map());
    const group = instances.get(protocol);
    if (!group.has(token)) group.set(token, { number: group.size, history: [] });
    const instance = group.get(token);
    instance.history.push({ position: call.context.index + 1, member });
    if (multiple) (call.instances ??= new Map()).set(name, instance.number);
  }

  function assertState(step, call) {
    const name = protocolOf(step.state), protocol = protocols.get(name);
    if (!protocol) stop('UNKNOWN_PROTOCOL', 'Неизвестный протокол ' + name, step);
    if (!step.initial && !call?.protocols.has(name)) {
      stop('UNRELATED_STATE', 'Последний вызов не управляет ' + name, step);
    }
    const keyed = !!step.ref || Object.hasOwn(step, 'value');
    if (protocol.multiple !== keyed) {
      stop('STATE_SCOPE', protocol.multiple ? 'Укажите ключ ' + name : 'Ключ не предусмотрен для ' + name, step);
    }
    let token;
    if (keyed) {
      token = budget().key(inputs.fixture(step, protocol.scope, 'scope'));
      if (token === unknown) stop('CONDITION_UNKNOWN', 'Неизвестный ключ ' + name, step);
    }
    const actual = at(instances, protocol, token);
    if (actual !== step.state) stop('STATE_MISMATCH', 'Ожидалось ' + step.state + ', получено ' + actual, step);
    return !step.initial && (!keyed || token === call.keys.get(protocol.scope));
  }

  return { begin, end, current, advance, assertState, observe: inputs.observe, finish: inputs.finish };
}
