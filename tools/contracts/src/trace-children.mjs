// Уникальные имена в сценарии появляются только один раз. Снимок хранит
// границу видимости, а не копию всех предыдущих результатов на каждом шаге.
export function variables(values, metadata, unavailable, parent, position) {
  const size = values.size;
  if (!size && !parent) return Object.create(null);
  const blocked = key => parent && unavailable(key, parent, position);
  const visible = key => values.get(key)?.position < size && !blocked(key);
  return new Proxy(Object.create(null), {
    ownKeys() {
      const keys = [];
      for (const [key, record] of values) {
        if (record.position >= size) break;
        if (!blocked(key)) keys.push(key);
      }
      return keys;
    },
    getOwnPropertyDescriptor(_, key) {
      // Неизвестный ответ не доказывает отсутствие поля через absent.
      if (blocked(key)) return { configurable: true, enumerable: false };
      if (values.get(key)?.position < size) return { configurable: true, enumerable: true };
    },
    get(_, key) {
      if (!visible(key)) return;
      const { value, type, origin } = values.get(key);
      // is и sameOrigin запрашивают метаданные после чтения операнда.
      metadata['vars.' + key] ??= { type, origin };
      return value;
    },
  });
}

function setPath(target, path, value) {
  const keys = path.split('.');
  for (let i = 0; i < keys.length - 1; i++) target = target[keys[i]] ??= Object.create(null);
  target[keys.at(-1)] = value;
}

export function registerCall(call) {
  const { parent, context, step, result, type } = call;
  for (const rule of call.rules) if (rule.kind === 'call') {
    call.sites ??= new Map();
    const history = [];
    setPath(context.history, rule.args[0], history);
    call.sites.set(rule.args[0], { rule, history, all: [], outcomes: new Map() });
  }
  if (!parent) return;
  const site = parent.sites.get(step.site);
  const index = site.all.length;
  context.iteration = { index };
  const record = { arg: context.arg, result, type };
  if (step.expected?.ref) call.entry = record;
  site.history.push(record);
  site.all.push(call);
  if (!site.outcomes.has(type)) site.outcomes.set(type, []);
  site.outcomes.get(type).push(call);
  (parent.aliases ??= new Map()).set(step.alias, call);
  (parent.byOperation ??= new Map()).set(call.op.id, call);

  const { steps, metadata } = parent.context;
  setPath(steps, step.site, record);
  const last = 'steps.' + step.site + '.', entry = 'history.' + step.site + '.' + index + '.';
  metadata[last + 'result'] = metadata[entry + 'result'] = context.metadata.result;
  for (const { name } of call.op.parameters) {
    const key = 'arg.' + name;
    if (context.metadata[key]) metadata[last + key] = metadata[entry + key] = context.metadata[key];
    else delete metadata[last + key];
  }
}
