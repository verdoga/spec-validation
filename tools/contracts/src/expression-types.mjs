import { blocked, validPath } from './expression-values.mjs';

export const dynamic = { type: 'dynamic' };
const number = { type: 'number' }, string = { type: 'string' };
const numbers = new Set(['sum', 'average', 'min', 'max', 'fromCodePoints']);
const matrices = new Set(['cartesian', 'perfectMatching', 'acyclic', 'reachable', 'descendants']);
export const array = (element, items) => ({ type: 'array', element, items });
// Поля и позиции, которые задал сам оператор, известны полностью.
// Литералы и словари остаются открытыми для проверки отсутствия ключа.
export const object = fields => ({ type: 'object', fields: new Map(Object.entries(fields)), closed: true });
const tuple = (element, items) => ({ ...array(element, items), closed: !!items });

export function common(types, limit = { left: 2048 }, depth = 0) {
  if ((limit.left -= types.length) < 0 || depth > 64) return dynamic;
  const first = types[0];
  if (!first || types.some(x => x.type !== first.type)) return dynamic;
  if (types.every(x => x === first || first.path && first.path === x.path && first.selector === x.selector)) return first;
  if (types.some(x => x.path || x.sources)) {
    const sources = new Set();
    for (const x of types) for (const source of x.sources ?? [x]) {
      if (sources.size >= 64) return { type: first.type };
      sources.add(source);
    }
    return { type: first.type, sources };
  }
  if (first.type === 'array') {
    const element = common(types.map(x => x.element ?? dynamic), limit, depth + 1);
    if (!types.every(x => x.closed && x.items.length === first.items.length)) return array(element);
    const items = [];
    for (let i = 0; i < first.items.length; i++) {
      if (limit.left < 0) return array(element);
      items.push(common(types.map(x => x.items[i]), limit, depth + 1));
    }
    return tuple(element, items);
  }
  if (first.fields && types.every(x => x.fields)) {
    const fields = new Map(), closed = types.every(x => x.closed);
    const names = new Set(first.fields.keys());
    if (closed) for (const x of types) for (const key of x.fields.keys()) names.add(key);
    for (const name of names) {
      if (limit.left < 0) return dynamic;
      fields.set(name, common(types.map(x => x.fields.get(name) ?? dynamic), limit, depth + 1));
    }
    return { type: 'object', fields, closed };
  }
  return { type: first.type };
}

// Для списка путей и автономных обработчиков сохраняем индекс 0. Анализатору
// схемы отдельно передаём шаблон, где * отличает любой элемент от первого.
export function typeResolver(resolvePath, paths) {
  const cache = new Map();
  const extend = (source, tail, selector = tail) => ({
    path: source.path + '.' + tail, selector: (source.selector ?? source.path) + '.' + selector,
  });
  function project(source, parts = [], fail) {
    let current = source;
    for (let i = 0; i < parts.length; i++) {
      if (current.sources) return common([...current.sources].map(x => project(x, parts.slice(i), fail)));
      if (current.path) {
        current = extend(current, parts.slice(i).join('.'));
        break;
      }
      const name = parts[i], index = /^(0|[1-9]\d*)$/.test(name);
      if (current.closed && current.fields && !current.fields.has(name)) {
        return fail('Неизвестное поле результата ' + name, 'condition.path');
      }
      if (current.closed && current.items && (!index || Number(name) >= current.items.length)) {
        return fail('Недопустимый индекс кортежа ' + name, 'condition.path');
      }
      current = current.fields?.get(name) ?? (index ? current.items?.[name] ?? current.element : undefined) ?? dynamic;
    }
    if (!current.path) return current;
    const { path, selector = path } = current;
    if (!cache.has(selector)) {
      paths.add(path);
      cache.set(selector, { path, selector, type: resolvePath?.(path, undefined, selector) ?? 'dynamic' });
    }
    return cache.get(selector);
  }

  function element(source) {
    if (source.sources) return common([...source.sources].map(element));
    return source.path ? { ...extend(source, '0', '*'), type: 'dynamic' } : source.element ?? dynamic;
  }

  function recordValue(source) {
    if (source.sources) return common([...source.sources].map(recordValue));
    if (source.path && resolvePath?.(source.path, 'record', source.selector) === true) return project(element(source));
    return dynamic;
  }

  function result(op, type, inputs, args, fail) {
    const [source, body, last] = inputs;
    if (source.type === 'array' && (numbers.has(op) || matrices.has(op) || op === 'concat')) {
      const expected = matrices.has(op) ? 'array' : op === 'concat' ? 'string' : 'number';
      const items = source.items ?? [project(element(source))];
      if (items.some(item => item.type !== 'dynamic' && item.type !== expected)) {
        fail('Неверный тип элемента у ' + op + ', ожидался ' + expected);
      }
    }
    switch (op) {
      case 'if': case 'reduce': return common([body, last]);
      case 'at': {
        const index = body.constant;
        return Number.isSafeInteger(index) && index >= 0 ? project(source, [String(index)], fail) : project(element(source));
      }
      case 'get': {
        const key = body.constant;
        if (blocked.has(key)) return fail('Недопустимый ключ ' + key, 'condition.path');
        const fixed = source.closed && typeof key === 'string';
        return fixed || validPath(key) && !key.includes('.') ? project(source, [key], fail) : recordValue(source);
      }
      case 'map': return array(Array.isArray(args[1]) ? tuple(body.element, body.items) : body);
      case 'filter': case 'sortBy': case 'slice': return array(element(source));
      case 'flatMap': return array(element(body));
      case 'groupBy': return array(object({ key: body, items: array(element(source)) }));
      case 'entries': return array(object({ key: string, value: recordValue(source) }));
      case 'keys': return array(string);
      case 'range': case 'positions': case 'codePoints': return array(number);
      case 'replaceMapped': return object({ text: string, spans: array(object({
        sourceStart: number, sourceEnd: number, start: number, end: number, replaced: { type: 'boolean' },
      })) });
      case 'cartesian': return array(tuple(element(element(source)), source.items?.map(element)));
      case 'descendants': return array(element(element(source)));
      default: return { type };
    }
  }
  return { project, element, result };
}
