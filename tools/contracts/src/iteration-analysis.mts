import { inspect } from './expression-check.mjs';
import { acceptsOutcome } from './call-outcomes.mjs';
import { projectionKey, restrictVariants } from './expression-types.mjs';
import { collectionExpr, repeating, sitePath } from './iterations.mjs';
import { iterationPresence } from './iteration-presence.mjs';

import type { ExpressionFailure, ExpressionInfo, ExpressionOptions, PathGuard, SkipPath } from './expression-model.mjs';
import type { Operation, ReportRule, Rule } from './model.mjs';
import type { TypeIndex } from './trace-types.mjs';

type Input = { origin: string; path?: string; name?: never; operation?: never; results?: never };
type Output = { name: string; operation: string; results: Set<string>; origin?: never; path?: never };
type Origin = Input | Output;
interface Context extends Pick<TypeIndex, 'types' | 'properties' | 'accepts' | 'mismatch' | 'memberValue'> {
  ops: ReadonlyMap<string, Operation>;
  lookup(site: string): Rule | undefined;
  snapshot?: Rule;
  base(type: string): string;
  report: ReportRule;
  link(origin: Origin, target: {site: string; path: unknown; element?: string; parameter: string}): void;
  skipPath?: SkipPath;
}

interface Schema { type: string; ids?: string[] }
type Parents = Map<string, string[]>;
interface Position { unions: Parents; fields?: Parents; fallback?: true; excluded?: true }
const descendants = new WeakMap<TypeIndex['types'], { children: Parents; fields: Map<string, Map<string, boolean>> }>();

function remember(index: Parents, key: string, value: string) {
  const entries = index.get(key);
  if (entries) entries.push(value);
  else index.set(key, [value]);
}

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object';
const index = (s: string) => /^(0|[1-9]\d*)$/.test(s) && Number(s) < 0xffffffff;

// Для условия достаточно знать семейство типа. Здесь нужен также точный
// тип элемента, чтобы не спутать две модели или два именованных скаляра.
export function checkIteration(rule: Rule, context: Context) {
  const { ops, lookup, snapshot, types, properties, base, accepts, mismatch, memberValue, report, link, skipPath } = context;
  const [site, operation, { forEach, parameter, count, after, on }] = rule.args;
  const target = ops.get(operation);
  if (count !== undefined) report(rule, 'call.count', 'Нельзя совместить count и forEach');
  const input = target?.parameters.find(p => operation + '::parameters.' + p.name === parameter);
  if (!input) report(rule, 'call.parameter', 'В forEach нужен параметр вызываемой операции');
  const origins = new Map<string, Origin>(), cache = new Map<string, Schema | undefined>();
  const presenceCache = new Map<string, Schema | undefined>();
  const optionalCache = new Map<string, Schema | undefined>();
  const optionalPresenceCache = new Map<string, Schema | undefined>();
  const projection = { types, properties, base, accepts, memberValue };
  let bad: string | undefined, work = 100000;

  function descendantField(id: string, field: string) {
    let index = descendants.get(types);
    if (!index) {
      index = { children: new Map(), fields: new Map() };
      for (const type of types.values()) if (type.base) remember(index.children, type.base, type.id);
      descendants.set(types, index);
    }
    if (!index.children.has(id)) return false;
    let fields = index.fields.get(id);
    if (!fields) index.fields.set(id, fields = new Map());
    const known = fields.get(field);
    if (known !== undefined) return known;
    const pending = new Set(index.children.get(id));
    for (const child of pending) {
      if (--work < 0) return true;
      const model = types.get(child);
      if (model?.kind === 'Model' && !model.anonymous && !model.template && properties(child).has(field)) {
        fields.set(field, true);
        return true;
      }
      for (const next of index.children.get(child) ?? []) pending.add(next);
    }
    fields.set(field, false);
    return false;
  }

  // Отсутствие исключает вариант, только если весь путь обязателен.
  // Если вложенное объединение допускает пропуск, вариант остаётся.
  function requiredPath(id: string, { parts, start }: NonNullable<PathGuard['absent']>) {
    let current = [id];
    for (let i = start; i < parts.length; i++) {
      const part = parts[i], next = new Set<string>();
      for (const id of current) {
        if (--work < 0) return false;
        const type = types.get(id);
        if (type?.kind === 'Tuple' && index(part) && Number(part) < type.elements.length) {
          next.add(type.elements[Number(part)]);
          continue;
        }
        const field = properties(id).get(part);
        if (!field || field.optional) return false;
        next.add(field.type);
      }
      if (i === parts.length - 1) return true;
      const variants = alternatives(next);
      if (!variants) return false;
      current = variants;
    }
    return false;
  }

  // Раскрываем объединения один раз на позицию пути, включая последнюю.
  // У общей ветви и у обратной ссылки повторного обхода не будет.
  function alternatives(ids: Iterable<string>, guards?: PathGuard[], position?: Position) {
    const pending = new Set(ids), leaves: string[] = [], fallback: string[] = [];
    const other = guards?.some(g => g.discriminator || g.absent)
      ? guards.filter(g => !g.discriminator && !g.absent) : undefined;
    for (const id of pending) {
      if (--work < 0) return;
      const type = types.get(id);
      if (type?.kind === 'Union') {
        if (!type.variants.length || (work -= type.variants.length) < 0) return;
        for (const variant of type.variants) {
          pending.add(variant);
          if (position) remember(position.unions, variant, id);
        }
      } else {
        const allowed = !guards?.length || restrictVariants(pending, id, type, undefined, guards, projection);
        if (allowed) leaves.push(id);
        else if (other && restrictVariants(pending, id, type, undefined, other, projection)) fallback.push(id);
      }
    }
    // При единственном варианте отсутствие не изменит схему даже в
    // исключённой ветви. Не проверяем заново весь остаток пути.
    if (leaves.length) {
      if (leaves.length === 1 && !fallback.length) return leaves;
      const absences = guards?.flatMap(guard => guard.absent ? [guard.absent] : []);
      if (!absences?.length) return leaves;
      const remaining: string[] = [];
      for (const id of leaves) {
        if (absences.some(absence => requiredPath(id, absence))) fallback.push(id);
        else remaining.push(id);
      }
      if (remaining.length) {
        if (position && remaining.length < leaves.length) position.excluded = true;
        return remaining;
      }
    }
    // Если охрана исключила все варианты, всё равно проверяем адрес и
    // схему в ветви по исходным типам на этой позиции пути.
    if (fallback.length) {
      if (position) position.fallback = true;
      return fallback;
    }
  }

  // Возвращаемся от допустимых типов значения к исходам шага. Общий
  // суффикс пути проверяется один раз независимо от числа исходов.
  function resultOrigins(ids: string[], positions: Position[]) {
    let reachable = new Set(ids);
    for (let i = positions.length - 1; i >= 0; i--) {
      const { unions, fields, fallback } = positions[i];
      if (fallback) return;
      for (const id of reachable) for (const parent of unions.get(id) ?? []) {
        if (--work < 0) return;
        reachable.add(parent);
      }
      if (fields) {
        const previous = new Set<string>();
        for (const id of reachable) for (const parent of fields.get(id) ?? []) {
          if (--work < 0) return;
          previous.add(parent);
        }
        reachable = previous;
      }
    }
    return reachable;
  }

  // Только равенство дискриминатора текущей записи и литерала доказывает
  // конкретный исход. after/on само по себе не фильтрует историю.
  function refineFilter(item: ExpressionInfo, variable: string, predicate: unknown, fail: ExpressionFailure) {
    if (!item.selector?.startsWith('history.') || !record(predicate) || !Array.isArray(predicate.eq)) return item;
    const match = sitePath(item.selector, lookup);
    if (match?.parts.length !== 1 || match.parts[0] !== '*') return item;
    const [left, right]: unknown[] = predicate.eq, type = variable + '.type';
    const value = record(left) && left.path === type ? right : record(right) && right.path === type ? left : undefined;
    if (value === undefined || value && typeof value === 'object' && !Object.hasOwn(value, 'literal')) return item;
    const outcome = record(value) ? value.literal ?? value : value;
    const op = ops.get(lookup(match.site)!.args[1]);
    if (!op) return item;
    if (typeof outcome !== 'string' || !op.returns.includes(outcome) ||
        item.outcome !== undefined && item.outcome !== outcome) {
      return fail('У шага ' + match.site + ' в filter нет такого исхода ' + JSON.stringify(outcome));
    }
    return { ...item, outcome };
  }

  function resolve(path: string, selector: string, outcome?: string, presence = false, required = true,
      guards?: PathGuard[]): Schema | undefined {
    const [root, first, ...tail] = selector.split('.');
    const presentAt = (tail: number) => presence || guards?.some(guard => guard.present && guard.tail === tail);
    let ids: string[], parts: string[], results: Set<string> | undefined;
    if (root === 'arg') {
      const field = ops.get(rule.owner)?.parameters.find(p => p.name === first);
      if (!field || field.optional && !presentAt(tail.length)) return;
      const origin = rule.owner + '::parameters.' + first;
      if (required) origins.set(origin, { origin });
      ids = [field.type];
      parts = tail;
    } else if (root === 'old' && first === 'data' && snapshot) {
      const origin = rule.owner + '::' + path;
      if (required) origins.set(origin, { origin, path });
      ids = [snapshot.args[0]];
      parts = tail;
    } else {
      const match = sitePath(selector, lookup);
      if (!match) return;
      const name = match.site, source = lookup(name)!;
      const op = ops.get(source.args[1]);
      if (!op) return;
      const history = root === 'history';
      if (!history && repeating(source.args[2])) return;
      const origin = '#' + name;
      let output = required ? origins.get(origin) : undefined;
      if (required && !output) {
        output = { name, operation: op.id, results: new Set() };
        origins.set(origin, output);
      }
      parts = match.parts;
      if (history) {
        if (!parts.length) return { type: 'array' };
        const position = parts.shift()!;
        if (position !== '*' && !index(position)) return;
        if (!parts.length) return { type: 'object' };
      }
      const member = parts.shift();
      if (member === 'arg' && history) {
        const name = parts.shift(), field = op.parameters.find(p => p.name === name);
        if (!field || field.optional && !presentAt(parts.length)) return;
        ids = [field.type];
      } else if (member === 'type' && history) ids = ['string'];
      else if (member === 'result') {
        const selected = history ? outcome : after === name ? on : undefined;
        ids = typeof selected === 'boolean' ? op.returns.filter(id => acceptsOutcome(selected, id))
          : selected === undefined ? op.returns : [selected];
        results = output?.results;
      } else return;
    }
    const at = (tail: number) => guards?.filter(guard => guard.tail === tail);
    const track = results && ids.length > 1 && (presence || guards?.some(guard => guard.present || guard.absent));
    const positions: Position[] | undefined = track ? [{ unions: new Map() }] : undefined;
    let current = alternatives(ids, at(parts.length), positions?.[0]), omitted = false;
    for (const [i, part] of parts.entries()) {
      if (!current) return;
      const rest = parts.length - i - 1, present = presentAt(rest), numeric = index(part);
      const next = new Set<string>();
      const position: Position | undefined = positions &&
        { unions: new Map<string, string[]>(), fields: new Map<string, string[]>() };
      const add = (type: string, parent: string) => {
        next.add(type);
        if (position?.fields) remember(position.fields, type, parent);
      };
      for (const id of current) {
        const t = types.get(id);
        if ((part === '*' || numeric) && t?.kind === 'Array') add(t.element, id);
        else if (part === '*' && t?.kind === 'Tuple') {
          if ((work -= t.elements.length) < 0) return;
          for (const element of t.elements) add(element, id);
        } else if (numeric && t?.kind === 'Tuple' && Number(part) < t.elements.length) add(t.elements[Number(part)], id);
        else {
          const field = properties(id).get(part);
          if (field) {
            if (field.optional && !present) return;
            add(field.type, id);
          } else {
            // У открытых типов поле может существовать без объявления.
            // Модель может получить поле от подтипа, выбранного через $type.
            if (!present || t?.kind === 'Record' || /^(?:TypeSpec\.)?unknown$/.test(id) ||
                part === 'length' && (t?.kind === 'Array' || t?.kind === 'Tuple') ||
                t?.kind === 'Model' && descendantField(id, part)) return;
            omitted = true;
          }
        }
      }
      if (position) positions?.push(position);
      current = alternatives(next, at(rest), position);
    }
    if (!current) return;
    // Проверка пути создаёт зависимость от шага. Источниками значения
    // считаются только исходы, в которых этот путь может существовать.
    if (results && positions && (omitted || positions.some(position => position.excluded))) {
      const matched = resultOrigins(current, positions);
      for (const id of ids) if (matched?.has(id)) results.add(id);
    } else if (results) for (const id of ids) results.add(id);
    const kinds = new Set(current.map(base));
    return { type: kinds.size === 1 ? base(current[0]) : 'dynamic', ids: current };
  }
  function schema(path: string, selector = path, outcome?: string, presence = false, required = true,
      guards?: PathGuard[]) {
    const key = projectionKey(selector, outcome);
    const entries = presence ? (required ? presenceCache : optionalPresenceCache) : (required ? cache : optionalCache);
    if (!guards?.length && !entries.has(key)) entries.set(key, resolve(path, selector, outcome, presence, required));
    const result = guards?.length ? resolve(path, selector, outcome, presence, required, guards) : entries.get(key);
    if (!result && required) bad ??= path;
    return result;
  }

  const options: ExpressionOptions = {
    discriminatorPaths: true,
    refineFilter,
    // Результат ещё не доступен в forEach. Проверяем его даже без родителя.
    skipPath: skipPath && ((path, selector) => selector.startsWith('arg.') && skipPath(path, selector)),
    resolvePath(path, mode, selector, outcome, guards) {
      if (mode === 'record') return false;
      const result = schema(path, selector, outcome, false, mode === undefined, guards);
      if (mode === 'kinds') return result?.ids ? [...new Set(result.ids.map(base))] : result ? [result.type] : [];
      return result?.type;
    },
    resolvePresence: (path, _, selector, outcome, guards) => schema(path, selector, outcome, true, true, guards)?.type,
    ...iterationPresence(ops, rule, typeof after === 'string' ? lookup(after) : undefined),
    validState: () => false, validEvent: () => false,
  };
  const { info, diagnostics } = inspect(collectionExpr(forEach), options);
  const collection = (message: string) => report(rule, 'call.collection', 'В forEach ' + message);
  const limits = diagnostics.filter(d => d.conditionLimit);
  for (const { code, path, message, conditionLimit } of limits) {
    report(rule, code, 'В forEach — ' + message, 'error', { path, conditionLimit });
  }
  if (work < 0) return collection('превышен лимит проверки типов');
  if (bad) return collection('недоступен путь ' + bad);
  if (limits.length) return;
  if (diagnostics.length) return collection(diagnostics[0].message);
  if (info.unchecked) return;
  if (info.type !== 'array') return collection('нужен обязательный массив');
  if (!input) return;

  // Вычисляемые элементы могут быть кортежами (cartesian), результатами
  // проекции либо литералами. Общее подвыражение не разворачиваем без меры.
  function compatible(value: ExpressionInfo | undefined, expected: string, depth = 0): boolean {
    if (!value || depth > 64 || --work < 0) return false;
    value = value.sourceShape ?? value;
    const matches = (item: ExpressionInfo | undefined, type = expected) => compatible(item, type, depth + 1);
    if (value.sources) return [...value.sources].every(x => matches(x));
    if (value.unchecked) return true;
    if (value.path) {
      // В недостижимой ветви проверяем тип объявленного необязательного
      // поля по схеме на случай, когда поле присутствует.
      const presence = !!value.inactivePath && value.kinds?.length === 0;
      const source = schema(value.path, value.selector, value.outcome, presence, !value.inactivePath, value.guards);
      return source ? !!source.ids?.every(id => accepts(expected, id)) : presence;
    }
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

  const source = info.sourceShape ?? info;
  const arrays = source.sources ? [...source.sources] : [source];
  const elements = new Set<string>();
  let valid = true;
  for (const array of arrays) {
    if (array.path) {
      const ids = schema(array.path, array.selector, array.outcome, false, !array.inactivePath, array.guards)?.ids;
      if (!ids?.length) return collection('нужен путь к массиву');
      for (const id of ids) {
        const type = types.get(id);
        if (type?.kind !== 'Array') return collection('нужен путь к массиву');
        elements.add(type.element);
      }
    } else {
      valid &&= (array.items ?? [array.element]).every(x => compatible(x, input.type));
    }
  }
  if (elements.size) valid &&= !!alternatives(elements)?.every(id => !!id && accepts(input.type, id));
  if (work < 0) return collection('превышен лимит проверки типов');
  if (bad) return collection('недоступен путь ' + bad);
  if (!valid) report(rule, 'call.element', 'Элемент forEach несовместим с ' + input.type);
  const element = elements.size === 1 ? [...elements][0] : undefined;
  for (const origin of origins.values()) link(origin, { site, path: forEach, element, parameter });
}
