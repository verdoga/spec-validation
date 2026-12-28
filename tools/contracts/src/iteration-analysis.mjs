import { inspect } from './expression-check.mjs';
import { collectionExpr, repeating, sitePath } from './iterations.mjs';

const index = s => /^(0|[1-9]\d*)$/.test(s) && Number(s) < 0xffffffff;

// Для условия достаточно знать семейство типа. Здесь нужен также точный
// тип элемента, чтобы не спутать две модели или два именованных скаляра.
export function checkIteration(rule, { ops, lookup, types, properties, base, accepts, mismatch, report, link }) {
  const [site, operation, { forEach, parameter, count, after, on }] = rule.args;
  const target = ops.get(operation);
  if (count !== undefined) report(rule, 'call.count', 'Нельзя совместить count и forEach');
  const input = target?.parameters.find(p => operation + '::parameters.' + p.name === parameter);
  if (!input) report(rule, 'call.parameter', 'В forEach нужен параметр вызываемой операции');
  const origins = new Map(), cache = new Map();
  let bad, work = 100000;
  function resolve(path) {
    const [root, first, ...tail] = path.split('.');
    let ids, parts;
    if (root === 'arg') {
      const field = ops.get(rule.owner)?.parameters.find(p => p.name === first);
      if (!field || field.optional) return;
      const origin = rule.owner + '::parameters.' + first;
      origins.set(origin, { origin });
      ids = [field.type];
      parts = tail;
    } else {
      const match = sitePath(path, lookup);
      if (!match) return;
      const name = match.site, source = lookup(name);
      const op = ops.get(source.args[1]);
      if (!op) return;
      const history = root === 'history';
      if (!history && repeating(source.args[2])) return;
      ids = !history && after === name && on !== undefined ? [on] : op.returns;
      origins.set('#' + name, { name, operation: op.id, results: ids });
      parts = match.parts;
      if (history) {
        if (!parts.length) return { type: 'array' };
        const position = parts.shift();
        if (position !== '*' && !index(position)) return;
        if (!parts.length) return { type: 'object' };
      }
      const member = parts.shift();
      if (member === 'arg' && history) {
        const name = parts.shift(), field = op.parameters.find(p => p.name === name);
        if (!field || field.optional) return;
        ids = [field.type];
      } else if (member === 'type' && history) ids = ['string'];
      else if (member !== 'result') return;
    }
    for (const part of parts) {
      const next = new Set();
      for (const id of ids) {
        if (--work < 0) return;
        const t = types.get(id);
        if ((part === '*' || index(part)) && t?.kind === 'Array') next.add(t.element);
        else if (part === '*' && t?.kind === 'Tuple') {
          if ((work -= t.elements.length) < 0) return;
          for (const element of t.elements) next.add(element);
        } else if (index(part) && t?.kind === 'Tuple' && Number(part) < t.elements.length) next.add(t.elements[part]);
        else {
          const field = properties(id).get(part);
          if (!field || field.optional) return;
          next.add(field.type);
        }
      }
      ids = [...next];
    }
    const kinds = new Set(ids.map(base));
    return { type: kinds.size === 1 ? base(ids[0]) : 'dynamic', ids };
  }
  function schema(path, selector = path) {
    if (!cache.has(selector)) cache.set(selector, resolve(selector));
    const result = cache.get(selector);
    if (!result) bad ??= path;
    return result;
  }

  const { info, diagnostics } = inspect(collectionExpr(forEach), {
    resolvePath: (path, mode, selector) => mode === 'record' ? false : schema(path, selector)?.type,
    validState: () => false, validEvent: () => false,
  });
  const collection = message => report(rule, 'call.collection', 'В forEach ' + message);
  if (bad) return collection('недоступен путь ' + bad);
  if (diagnostics.length) return collection(diagnostics[0].message);
  if (info.type !== 'array') return collection('нужен обязательный массив');
  if (!input) return;

  // Вычисляемые элементы могут быть кортежами (cartesian), результатами
  // проекции либо литералами. Общее подвыражение не разворачиваем без меры.
  function compatible(value, expected, depth = 0) {
    if (!value || depth > 64 || --work < 0) return false;
    const matches = (item, type = expected) => compatible(item, type, depth + 1);
    if (value.sources) return [...value.sources].every(x => matches(x));
    if (value.path) return schema(value.path, value.selector)?.ids?.every(id => accepts(expected, id));
    if (expected === 'unknown') return true;
    if (value.constant !== undefined) return !mismatch(value.constant, expected);
    const def = types.get(expected);
    if (value.type === 'array') {
      if (def?.kind === 'Tuple') return value.items?.length === def.elements.length &&
        value.items.every((item, i) => matches(item, def.elements[i]));
      return def?.kind === 'Array' && (value.items ?? [value.element]).every(x => matches(x, def.element));
    }
    if (value.fields) {
      if (def?.kind !== 'Model') return false;
      const fields = properties(expected);
      for (const key of value.fields.keys()) if (!fields.has(key)) return false;
      for (const [name, field] of fields) {
        if (field.optional && !value.fields.has(name)) continue;
        if (!matches(value.fields.get(name), field.type)) return false;
      }
      return true;
    }
    return value.type !== 'dynamic' && value.type === base(expected);
  }

  const arrays = info.sources ? [...info.sources] : [info];
  let element, valid = true;
  for (const array of arrays) {
    if (array.path) {
      const ids = schema(array.path, array.selector)?.ids;
      if (!ids?.length || ids.some(id => types.get(id)?.kind !== 'Array')) {
        return collection('нужен путь к массиву');
      }
      for (const id of ids) {
        element = types.get(id).element;
        valid &&= !!element && accepts(input.type, element);
      }
    } else {
      valid &&= (array.items ?? [array.element]).every(x => compatible(x, input.type));
    }
  }
  if (bad) return collection('недоступен путь ' + bad);
  if (!valid) report(rule, 'call.element', 'Элемент forEach несовместим с ' + input.type);
  for (const origin of origins.values()) link(origin, { site, path: forEach, element, parameter });
}
