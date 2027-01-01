import { hasReturnReferences } from './trace-references.mjs';
import { transferOrigin } from './trace-origin.mjs';
import type { Call, Entry, Metadata, Site, Unavailable, Values } from './scenario-model.mjs';

// Уникальные имена в сценарии появляются только один раз. Снимок хранит
// границу видимости, а не копию всех предыдущих результатов на каждом шаге.
export function variables(values: Values, metadata: Metadata, unavailable: Unavailable, parent: string | undefined,
    position: number): Record<string, unknown> {
  const size = values.size;
  if (!size && !parent) return Object.create(null);
  const blocked = (key: string) => parent && unavailable(key, parent, position);
  return new Proxy<Record<string, unknown>>(Object.create(null), {
    ownKeys() {
      const keys: string[] = [];
      for (const [key, record] of values) {
        if (record.position >= size) break;
        if (!blocked(key)) keys.push(key);
      }
      return keys;
    },
    getOwnPropertyDescriptor(_, key) {
      if (typeof key !== 'string') return;
      // Неизвестный ответ не доказывает отсутствие поля через absent.
      if (blocked(key)) return { configurable: true, enumerable: false };
      const record = values.get(key);
      if (record && record.position < size) return { configurable: true, enumerable: true };
    },
    get(_, key) {
      if (typeof key !== 'string') return;
      const record = values.get(key);
      if (!record || record.position >= size || blocked(key)) return;
      const { value, type } = record;
      // is и sameOrigin запрашивают метаданные после чтения операнда.
      const path = 'vars.' + key;
      metadata[path] ??= { type, ...transferOrigin(record) };
      return value;
    },
  });
}

function setPath(target: Record<string, unknown>, path: string, value: Entry | Entry[]) {
  const keys = path.split('.');
  for (let i = 0; i < keys.length - 1; i++) {
    // Промежуточные узлы создаёт только setPath. Данные хранятся в листьях.
    target = (target[keys[i]] ??= Object.create(null)) as Record<string, unknown>;
  }
  target[keys[keys.length - 1]] = value;
}

export function registerCall(call: Call) {
  const { parent, context, step, result, type } = call;
  for (const rule of call.rules) if (rule.kind === 'call') {
    call.sites ??= new Map<string, Site>();
    const history: Entry[] = [];
    setPath(context.history, rule.args[0], history);
    call.sites.set(rule.args[0], { rule, history, all: [], outcomes: new Map() });
  }
  if (!parent) return;
  // Привязка к месту вызова уже проверена при подготовке шага.
  const name = step.site!, site = parent.sites!.get(name)!;
  const index = site.all.length;
  context.iteration = { index };
  const record = { arg: context.arg, result, type };
  if (hasReturnReferences(step.expected)) call.entry = record;
  site.history.push(record);
  site.all.push(call);
  if (!site.outcomes.has(type)) site.outcomes.set(type, []);
  site.outcomes.get(type)!.push(call);
  (parent.aliases ??= new Map()).set(step.alias, call);
  (parent.byOperation ??= new Map()).set(call.op.id, call);

  const { steps, metadata } = parent.context;
  setPath(steps, name, record);
  const last = 'steps.' + name + '.', entry = 'history.' + name + '.' + index + '.';
  metadata[last + 'result'] = metadata[entry + 'result'] = context.metadata.result;
  for (const { name } of call.op.parameters) {
    const key = 'arg.' + name;
    if (context.metadata[key]) metadata[last + key] = metadata[entry + key] = context.metadata[key];
    else delete metadata[last + key];
  }
}
