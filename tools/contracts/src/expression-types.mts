import { blocked, own, validPath } from './expression-values.mjs';
import type {
  ElementGuard, EqualityTest, ExpressionFailure, ExpressionInfo, ExpressionOptions, MembershipTest, PathGuard, PathMode,
  PresenceFact, PresencePath, ResolvePath, TypeBranches,
} from './expression-model.mjs';
import type { SpecType } from './model.mjs';
import type { TypeIndex } from './trace-types.mjs';

export type Fact = EqualityTest & { equal: boolean };
type Projection = Pick<TypeIndex, 'types' | 'properties' | 'accepts'> & Partial<Pick<TypeIndex, 'memberValue'>> &
  { base(type: string): string };

export const dynamic: ExpressionInfo = { type: 'dynamic' };
const number = { type: 'number' }, string = { type: 'string' };
const numbers = new Set(['sum', 'average', 'min', 'max', 'fromCodePoints']);
const matrices = new Set(['cartesian', 'perfectMatching', 'acyclic', 'reachable', 'descendants']);
export const array = (element: ExpressionInfo | undefined, items?: ExpressionInfo[]): ExpressionInfo =>
  ({ type: 'array', element, items });
// У is для этих имён проверяется само значение. Доменные имена зависят
// от метаданных конкретной фикстуры и её подтипа.
const families = new Set(['array', 'object', 'number', 'string', 'boolean', 'null']);
const stringLiteral = /^"(?:[^"\\]|\\.)*"$/;
const branchGuard = (guard: PathGuard) => guard.discriminator || guard.present || guard.absent;

// current — множество вариантов на одной позиции пути. Дополняем его
// только подтипами из объединённых источников. Сходства полей недостаточно.
export function restrictVariants(current: Set<string>, id: string, t: SpecType | undefined,
    mode: PathMode, restricted: PathGuard[], { base, properties, accepts, types, memberValue }: Projection) {
  const kind = base(id);
  for (const guard of restricted) {
    if (guard.kinds && kind !== 'dynamic' && !guard.kinds.includes(kind)) return false;
    if (guard.field) {
      const field = properties(id).get(guard.field);
      if (!field && mode === 'probe' && guard.equal && t?.kind === 'Model') return false;
      if (field && !field.optional) {
        if (guard.discriminator) {
          const member = memberValue?.(field.type);
          const value = typeof member === 'string' ? JSON.stringify(member) : stringLiteral.test(field.type) ? field.type : undefined;
          if (value !== undefined) {
            const match = guard.values ? guard.values.has(value) : value === JSON.stringify(guard.value);
            if (match !== guard.equal) return false;
          }
        } else if (field.type.startsWith('"') && (field.type === JSON.stringify(guard.value)) !== guard.equal) return false;
      }
    }
    if (guard.models && t?.kind === 'Model') for (const child of guard.models) {
      const model = types.get(child);
      if (model?.kind === 'Model' && !model.anonymous && !model.template && accepts(id, child)) current.add(child);
    }
  }
  return true;
}

// При обращении к одному элементу последовательности selector содержит *.
// Не переносим факт на другой квантор над той же последовательностью.
export function equality(args: unknown[], inputs: ExpressionInfo[],
    vars: ReadonlyMap<string, ExpressionInfo>): EqualityTest | undefined {
  for (const i of [0, 1]) {
    const target = args[i], value = inputs[1 - i].constant;
    if (!own(target, 'path') || typeof target.path !== 'string' || typeof value !== 'string') continue;
    const { path } = target;
    const { selector, binding, presencePath, unchecked } = inputs[i];
    if (unchecked) continue;
    if (selector) return { selector, binding, value, access: presencePath };
    const [name, field, extra] = path.split('.');
    const variable = vars.get(name);
    if (field && !extra && variable?.joined) return { variable, field, value };
  }
}

// Селектор сохраняет адрес объекта после let. Привязка отличает два
// обхода, у которых адрес элемента в схеме один и тот же.
function discriminatorGuards(selector: string, binding: object | undefined, facts: Fact[], access?: PresencePath) {
  const guards: PathGuard[] = [];
  for (const fact of facts) {
    const shape = access && fact.access ? access : { selector, binding };
    const target = access && fact.access ? fact.access : fact;
    if (target.binding !== shape.binding || !target.selector) continue;
    const end = target.selector.lastIndexOf('.');
    if (end < 0) continue;
    const owner = target.selector.slice(0, end);
    if (shape.selector !== owner && !shape.selector.startsWith(owner + '.')) continue;
    const tail = shape.selector === owner ? 0 : shape.selector.slice(owner.length + 1).split('.').length;
    guards.push({ tail, field: target.selector.slice(end + 1), equal: fact.equal, value: fact.value, discriminator: true });
  }
  return guards;
}

function presenceGuards({ selector, binding, schemaDepth = 0 }: PresencePath, facts: readonly PresenceFact[]) {
  const guards: PathGuard[] = [];
  const parts = selector.split('.');
  const related = facts.filter(fact => fact.binding === binding);
  let prefix = parts[0];
  // Наличие значения доказывает наличие его родителей. Для соседнего
  // поля применимо только доказательство на общем префиксе.
  for (let i = 1; i < parts.length; i++) {
    prefix += '.' + parts[i];
    if (related.some(fact => !fact.absent && (fact.selector === prefix || fact.selector.startsWith(prefix + '.')))) {
      guards.push({ tail: parts.length - 1 - i, present: true });
    }
  }
  for (const fact of related) {
    if (!fact.absent) continue;
    const missing = fact.selector.split('.');
    const first = Math.max(0, parts.length - 1 - schemaDepth, missing.length - 1 - (fact.schemaDepth ?? 0));
    // Только общий объект в схеме. Поля созданного выражением объекта
    // или позиции созданного кортежа могут брать значения из разных мест.
    for (let i = 0; i < parts.length && i < missing.length - 1 && parts[i] === missing[i]; i++) {
      if (i >= first) guards.push({ tail: parts.length - 1 - i, absent: { parts: missing, start: i + 1 } });
    }
  }
  return guards;
}

export function refineElement(source: ExpressionInfo, item: ExpressionInfo, name: string,
    equalities: readonly EqualityTest[], presence: readonly PresencePath[], membership?: MembershipTest): ExpressionInfo {
  const root = name + '.';
  const refinements: ElementGuard[] = [];
  function discriminator(access: PresencePath | undefined, values: Pick<PathGuard, 'value' | 'values'>) {
    if (access?.binding !== item || !access.selector.startsWith(root)) return;
    const end = access.selector.lastIndexOf('.');
    const guard = { field: access.selector.slice(end + 1), equal: true, ...values, discriminator: true };
    refinements.push({ path: access.selector.slice(root.length, end), guard });
  }
  for (const { access, value } of equalities) discriminator(access, { value });
  if (membership) discriminator(membership.access, { values: membership.values });
  for (const fact of presence) {
    if (fact.binding !== item || !fact.selector.startsWith(root)) continue;
    const parts = fact.selector.slice(root.length).split('.');
    for (let i = 1; i <= parts.length; i++) {
      refinements.push({ path: parts.slice(0, i).join('.'), guard: { present: true } });
    }
  }
  function apply(value: ExpressionInfo, facts?: ElementGuard[]): ExpressionInfo {
    if (!facts?.length) return value;
    if (value.sources) return { ...value, sources: new Set([...value.sources].map(source => apply(source, facts))) };
    if (!value.path) {
      if (!value.items) return value;
      const byIndex = new Map<number, ElementGuard[]>();
      for (const { path, guard } of facts) {
        const separator = path.indexOf('.');
        const part = separator < 0 ? path : path.slice(0, separator);
        const index = Number(part);
        if (!Number.isSafeInteger(index) || index < 0 || index >= value.items.length || String(index) !== part) continue;
        if (!byIndex.has(index)) byIndex.set(index, []);
        byIndex.get(index)!.push({ path: separator < 0 ? '' : path.slice(separator + 1), guard });
      }
      // Общий тип элемента по-прежнему включает все позиции кортежа.
      return byIndex.size ? { ...value, items: value.items.map((item, index) => apply(item, byIndex.get(index))) } : value;
    }
    const guards: PathGuard[] = [], elementGuards: ElementGuard[] = [];
    for (const fact of facts) {
      if (fact.path) elementGuards.push(fact);
      else guards.push({ ...fact.guard, tail: 0 });
    }
    return { ...value, guards: [...value.guards ?? [], ...guards], elementGuards: [...value.elementGuards ?? [], ...elementGuards] };
  }
  return apply(source, refinements);
}

// let или функция могут вернуть кортеж по условию. Если при чтении
// выбор ветви уже известен, восстанавливаем путь поля выбранного кортежа.
export function selectValue(info: ExpressionInfo | undefined, facts?: Fact[]): ExpressionInfo | undefined {
  while (info?.choice && facts) {
    const { test, yes, no } = info.choice;
    const fact = facts.findLast(f => {
      const left = f.access && test.access ? f.access : f;
      const right = f.access && test.access ? test.access : test;
      return left.selector === right.selector && left.binding === right.binding && (f.equal || f.value === test.value);
    });
    if (!fact) break;
    info = fact.equal && fact.value === test.value ? yes : no;
  }
  return info;
}

export function typeBranches([target, name]: unknown[], [source]: ExpressionInfo[], facts?: Fact[],
    resolvePath?: ResolvePath): TypeBranches | undefined {
  const kind = own(name, 'literal') ? name.literal : name;
  if (!own(target, 'path') || typeof target.path !== 'string' || typeof kind !== 'string' || !families.has(kind)) return;
  let kinds = source.kinds ?? [source.type];
  // Другой обязательный член того же объекта может быть дискриминантом.
  // Проверяем его до is, сохраняя все ещё возможные типы.
  if (source.selector && source.path && source.kinds && facts && resolvePath && !source.unchecked) {
    const owner = source.selector.slice(0, source.selector.lastIndexOf('.') + 1);
    const tests = facts.filter((f): f is Fact & { selector: string } => f.binding === source.binding && !!f.selector?.startsWith(owner) &&
      f.selector !== source.selector && !f.selector.slice(owner.length).includes('.'));
    if (tests.length) {
      const guards = tests.map(f => ({ tail: 1, field: f.selector.slice(owner.length), equal: f.equal, value: f.value }));
      const narrowed = resolvePath(source.path, 'kinds', source.selector, source.outcome,
        [...source.guards ?? [], ...guards], source.event);
      if (Array.isArray(narrowed)) {
        const remaining = narrowed.filter(t => kinds.includes(t));
        if (remaining.length) kinds = remaining;
      }
    }
  }
  const match = kinds.includes(kind) || kinds.includes('dynamic') && !source.excluded?.includes(kind);
  return { path: target.path, yes: match ? [kind] : [], no: kinds.filter(type => type !== kind),
    excluded: [...source.excluded ?? [], kind] };
}

function resolved(value: ReturnType<ResolvePath>): ExpressionInfo {
  if (Array.isArray(value)) return { type: 'dynamic', kinds: value };
  // Логический результат возвращается исключительно в режиме record.
  return { type: (value as string | undefined) ?? 'dynamic' };
}

function conditionalType(left: ExpressionInfo, right: ExpressionInfo, preserveArraySources = false): ExpressionInfo {
  if (!preserveArraySources || left.type !== 'array' || right.type !== 'array') return common([left, right]);
  if (left === right || left.path || right.path || left.sources || right.sources) return common([left, right]);
  // Каждая ветвь имеет собственную схему элементов. Пустая ветвь
  // не добавляет элементов и не влияет на их совместимость.
  if (left.items?.length === 0) return right;
  if (right.items?.length === 0) return left;
  return sourceUnion([left, right], 'array');
}

export function branchResult({ yes, no }: TypeBranches, [, left, right]: ExpressionInfo[],
    preserveArraySources = false): ExpressionInfo {
  if (!yes.length || !no.length) return yes.length ? left : right;
  const value = conditionalType(left, right, preserveArraySources);
  if (value.sources && value.type === 'array') return { ...value, joined: true };
  if (value.type !== 'dynamic') return value;
  const kinds = [...new Set([left, right].flatMap(x => x.checked ?? [x.type]))];
  return { ...value, checked: kinds };
}

/** Известные источники нужны для проверки схемы, тип значения даёт выбранная ветвь. */
export function selectedType(summary: ExpressionInfo, selected: ExpressionInfo): ExpressionInfo {
  if (!summary.sources) {
    return summary !== selected && summary.type === 'array' && selected.type === 'array'
      ? { ...selected, sourceShape: summary } : selected;
  }
  const { type, kinds, checked, excluded, noArray } = selected;
  return { ...summary, type, kinds, checked, excluded, noArray };
}

function sourceUnion(values: ExpressionInfo[], type: string): ExpressionInfo {
  const sources = new Set<ExpressionInfo>();
  for (const value of values) for (const source of value.sources ?? [value]) {
    if (sources.size >= 64) return { type };
    sources.add(source);
  }
  return { type, sources };
}

function projectedType(values: ExpressionInfo[], preserveSources = false) {
  const summarize = (values: ExpressionInfo[]) => {
    const summary = common(values);
    // Семейство может стать dynamic, хотя для каждого источника известен
    // точный путь или форма значения. Проверка forEach использует их все.
    return preserveSources && !summary.path && !summary.sources && values.length > 1 && !values.every(value => value === summary)
      ? sourceUnion(values, summary.type) : summary;
  };
  const summary = summarize(values);
  const active = values.filter(value => !value.inactivePath);
  if (active.length === values.length) return summary;
  return active.length ? selectedType(summary, summarize(active)) : { ...summary, inactivePath: true };
}

const keepInactive = (source: ExpressionInfo, value: ExpressionInfo) => source.inactivePath && !value.inactivePath
  ? { ...value, inactivePath: true } : value;

// Поля и позиции, которые задал сам оператор, известны полностью.
// Литералы и словари остаются открытыми для проверки отсутствия ключа.
export const object = (fields: Record<string, ExpressionInfo>): ExpressionInfo =>
  ({ type: 'object', fields: new Map(Object.entries(fields)), closed: true });
const tuple = (element: ExpressionInfo | undefined, items?: ExpressionInfo[]): ExpressionInfo =>
  ({ ...array(element, items), closed: !!items });

export function common(types: ExpressionInfo[], limit = { left: 2048 }, depth = 0): ExpressionInfo {
  if ((limit.left -= types.length) < 0 || depth > 64) return dynamic;
  if (types.some(x => x.inactivePath && x.kinds?.length === 0)) {
    const known = types.filter(x => !x.inactivePath || x.kinds?.length !== 0);
    if (known.length) types = known;
  }
  const first = types[0];
  if (!first || types.some(x => x.type !== first.type)) return dynamic;
  if (types.every(x => x === first || first.path && first.path === x.path &&
    first.selector === x.selector && first.outcome === x.outcome && first.event === x.event &&
    first.binding === x.binding && first.inactivePath === x.inactivePath &&
    first.elementGuards === x.elementGuards &&
    first.presencePath?.selector === x.presencePath?.selector && first.presencePath?.binding === x.presencePath?.binding &&
    first.presencePath?.schemaDepth === x.presencePath?.schemaDepth &&
    (first.guards === x.guards || !first.guards?.some(branchGuard) && !x.guards?.some(branchGuard)))) return first;
  if (types.some(x => x.path || x.sources)) return sourceUnion(types, first.type);
  if (first.type === 'array') {
    const element = common(types.map(x => x.element ?? dynamic), limit, depth + 1);
    const length = first.items?.length;
    if (length === undefined || !types.every(x => x.closed && x.items?.length === length)) return array(element);
    const items: ExpressionInfo[] = [];
    for (let i = 0; i < length; i++) {
      if (limit.left < 0) return array(element);
      items.push(common(types.map(x => x.items![i]), limit, depth + 1));
    }
    return tuple(element, items);
  }
  if (first.fields && types.every(x => x.fields)) {
    const fields = new Map<string, ExpressionInfo>(), closed = types.every(x => x.closed);
    const names = new Set(first.fields.keys());
    if (closed) for (const x of types) for (const key of x.fields!.keys()) names.add(key);
    for (const name of names) {
      if (limit.left < 0) return dynamic;
      fields.set(name, common(types.map(x => x.fields!.get(name) ?? dynamic), limit, depth + 1));
    }
    return { type: 'object', fields, closed };
  }
  return { type: first.type };
}

// Один и тот же путь в полной и отфильтрованной истории имеет разные типы.
// Двоеточие в сегменты пути не входит.
export const projectionKey = (selector: string, outcome?: string) =>
  outcome === undefined ? selector : selector + ':' + outcome;

// Для списка путей и автономных обработчиков сохраняем индекс 0. Анализатору
// схемы отдельно передаём шаблон, где * отличает любой элемент от первого.
export function typeResolver(resolvePath: ResolvePath | undefined, collectPath: ((path: string) => void) | undefined,
    { skipPath, variantPath, discriminatorPaths }: Pick<ExpressionOptions, 'skipPath' | 'variantPath' | 'discriminatorPaths'>,
    mode?: 'kinds', expressionPath?: () => string, observeSkip?: () => void) {
  // Одинаковый путь в разных операциях может иметь разные типы.
  const caches = new Map<string | undefined, Map<string, ExpressionInfo>>();
  const inactiveCaches = new Map<string | undefined, Map<string, ExpressionInfo>>();
  function skip(path: string, selector: string) {
    if (!skipPath) return false;
    observeSkip?.();
    return skipPath(path, selector);
  }
  function read(path: string, optional: boolean, selector: string, outcome?: string, guards?: PathGuard[], event?: string) {
    const value = resolvePath?.(path, optional ? 'kinds' : undefined, selector, outcome, guards, event, expressionPath?.());
    return resolved(optional && Array.isArray(value) && value.length === 1 ? value[0] : value);
  }
  // Уточнения относятся к префиксам исходного пути даже после let,
  // вызова функции или добавления неявного индекса элемента.
  function pathGuards(source: ExpressionInfo, tail: number) {
    let guards = source.guards?.filter(g => g.kinds || branchGuard(g)).map(g => ({ ...g, tail: g.tail! + tail }));
    if (source.checked) (guards ??= []).push({ tail, kinds: source.checked });
    return guards;
  }
  function extend(source: ExpressionInfo, tail: string, count: number, selector = tail): ExpressionInfo {
    let guards = pathGuards(source, count);
    let elementGuards: ElementGuard[] | undefined;
    for (const refinement of source.elementGuards ?? []) {
      const path = refinement.path;
      if (selector === path || selector.startsWith(path + '.')) {
        const distance = selector === path ? 0 : selector.slice(path.length + 1).split('.').length;
        (guards ??= []).push({ ...refinement.guard, tail: distance });
      } else if (path.startsWith(selector + '.')) {
        (elementGuards ??= []).push({ ...refinement, path: path.slice(selector.length + 1) });
      }
    }
    return {
      type: 'dynamic', path: source.path + '.' + tail, selector: (source.selector ?? source.path) + '.' + selector,
      event: source.event, outcome: source.outcome, guards, elementGuards,
      inactivePath: source.inactivePath, ...(source.unchecked && { unchecked: true }),
    };
  }
  function project(source: ExpressionInfo, parts: string[] = [], fail?: ExpressionFailure,
      guards?: PathGuard[], facts?: Fact[], presence?: readonly PresenceFact[], access?: PresencePath): ExpressionInfo {
    // Селектор схемы может объединять разные позиции под одним '*'.
    // Для доказательства наличия сохраняем адрес обращения к значению.
    if (!access && source.presencePath) {
      access = { ...source.presencePath, selector: [source.presencePath.selector, ...parts].join('.') };
    }
    let schemaDepth = 0;
    if (access && source.path === access.selector) schemaDepth = access.selector.split('.').length - 1;
    else if (access && source.presencePath && access.binding === source.presencePath.binding &&
        access.selector === [source.presencePath.selector, ...parts].join('.')) {
      schemaDepth = source.presencePath.schemaDepth ?? 0;
    }
    const atAccess = (info: ExpressionInfo) => access ? { ...info, presencePath: { ...access, schemaDepth } } : info;
    let current = source;
    for (let i = 0; i < parts.length; i++) {
      if (current.sources) {
        let sources = [...current.sources];
        // Две ветви if могут вернуть списки базовой модели и её подтипа.
        // Для полей элемента сверяем только типы из этих источников.
        if (current.joined && variantPath) {
          const models = new Set<string>();
          const test = guards?.find(g => g.joined);
          const applicable: ExpressionInfo[] = [];
          for (const item of sources) {
            if (!item.path || item.unchecked || item.inactivePath) continue;
            const ids = resolvePath?.(item.path, 'probe', item.selector, item.outcome,
              test ? [...item.guards ?? [], { field: test.field, value: test.value, equal: true, tail: 0 }] : item.guards, item.event);
            if (test && Array.isArray(ids) && ids.length) applicable.push(item);
            if (Array.isArray(ids)) for (const id of ids) models.add(id);
          }
          if (applicable.length) sources = applicable;
          if (models.size > 1) guards = [...guards ?? [], { tail: parts.length - i, models }];
        }
        const tail = parts.slice(i);
        const projected = sources.map(source => {
          const input = keepInactive(current, source);
          const failure = input.inactivePath && !mode ? () => dynamic : fail;
          return keepInactive(input, project(input, tail, failure, guards, facts, presence, access));
        });
        return projectedType(projected, discriminatorPaths);
      }
      if (current.path) {
        schemaDepth += parts.length - i;
        current = extend(current, parts.slice(i).join('.'), parts.length - i);
        break;
      }
      const name = parts[i], index = /^(0|[1-9]\d*)$/.test(name);
      if (current.closed && current.fields && !current.fields.has(name)) {
        return fail!('Неизвестное поле результата ' + name, 'condition.path');
      }
      if (current.closed && current.items && (!index || Number(name) >= current.items.length)) {
        return fail!('Недопустимый индекс кортежа ' + name, 'condition.path');
      }
      current = current.fields?.get(name) ?? (index ? current.items?.[Number(name)] ?? current.element : undefined) ?? dynamic;
    }
    if (!current.path) return atAccess(keepInactive(source, current));
    const { path, selector = path, outcome, event } = current;
    const inactivePath = !!mode || !!current.inactivePath;
    const binding = current.binding ?? source.binding ?? (source.selector?.includes('.*') ? source : undefined);
    // Кеш схемы общий, но непроверенные вхождения показываем по отдельности.
    if (!inactivePath && event === undefined && skip(path, selector)) {
      collectPath?.(path);
      return { path, selector, outcome, type: 'dynamic', unchecked: true };
    }
    // У ссылки на само значение, в том числе в let и параметре функции,
    // уже есть уточнённый тип. Общая схема пути шире него.
    if (current.checked) return atAccess(inactivePath ? { ...current, inactivePath } : current);
    if (!inactivePath) collectPath?.(path);
    // Ограничения конкретной ветви не должны попадать в общий кеш пути.
    if (current.guards?.length) guards = guards?.length ? [...guards, ...current.guards] : current.guards;
    if (facts?.length) {
      const inferred = discriminatorGuards(selector, binding, facts, access);
      if (inferred.length) guards = [...guards ?? [], ...inferred];
    }
    if (access && presence?.length) {
      const inferred = presenceGuards({ ...access, schemaDepth }, presence);
      if (inferred.length) guards = [...guards ?? [], ...inferred];
    }
    if (guards?.length) {
      return atAccess({ path, selector, outcome, event, guards, binding, inactivePath, elementGuards: current.elementGuards,
        ...read(path, inactivePath, selector, outcome, guards, event) });
    }
    const byEvent = inactivePath ? inactiveCaches : caches;
    let cache = byEvent.get(event);
    if (!cache) byEvent.set(event, cache = new Map());
    const key = projectionKey(selector, outcome);
    let value = cache.get(key);
    if (!value) {
      value = { path, selector, outcome, event, inactivePath, ...read(path, inactivePath, selector, outcome, undefined, event) };
      cache.set(key, value);
    }
    return atAccess(binding || current.elementGuards ? { ...value, binding, elementGuards: current.elementGuards } : value);
  }

  const wildcard = (source: ExpressionInfo) => extend(source, '0', 1, '*');

  // Если is проверяет результат выбора, применяем его к каждому
  // возможному источнику коллекции, не возвращая исключённые варианты.
  function collectionSources(source: ExpressionInfo) {
    const values = [...source.sources!];
    if (!source.checked || source.type === 'dynamic') return values;
    return values.filter(x => (x.kinds ?? [x.type]).some(t => t === source.type || t === 'dynamic'))
      .map(x => ({ ...x, checked: source.checked }));
  }

  function element(source: ExpressionInfo): ExpressionInfo {
    // Если в исключённой ветви is схема не допускает массив, у обхода нет пути к элементу.
    // Явные индексы и поля по-прежнему проверяются через project.
    if (source.noArray) return dynamic;
    if (source.sources) {
      const sources = collectionSources(source);
      const nonempty = discriminatorPaths ? sources.filter(value => value.items?.length !== 0) : sources;
      const item = projectedType(nonempty.map(element), discriminatorPaths);
      return keepInactive(source, source.joined && item.sources ? { ...item, joined: true } : item);
    }
    return source.path ? wildcard(source) : keepInactive(source, source.element ?? dynamic);
  }

  function recordValue(source: ExpressionInfo): ExpressionInfo {
    if (source.sources) return keepInactive(source, projectedType(collectionSources(source).map(recordValue)));
    if (source.path && !source.unchecked &&
        resolvePath?.(source.path, 'record', source.selector, source.outcome, pathGuards(source, 0), source.event) === true) {
      return project(wildcard(source));
    }
    return keepInactive(source, dynamic);
  }

  function result(op: string, type: string, inputs: ExpressionInfo[], args: unknown[],
      fail: ExpressionFailure, presence?: readonly PresenceFact[]): ExpressionInfo {
    const [source, body, last] = inputs;
    if (source.type === 'array' && (numbers.has(op) || matrices.has(op) || op === 'concat')) {
      const expected = matrices.has(op) ? 'array' : op === 'concat' ? 'string' : 'number';
      const items = source.items ?? [project(element(source))];
      if (items.some(item => item.type !== 'dynamic' && item.type !== expected)) {
        fail('Неверный тип элемента у ' + op + ', ожидался ' + expected);
      }
    }
    switch (op) {
      case 'if': return conditionalType(body, last, discriminatorPaths);
      case 'reduce': return common([body, last]);
      case 'at': {
        const index = body.constant;
        return typeof index === 'number' && Number.isSafeInteger(index) && index >= 0
          ? project(source, [String(index)], fail, undefined, undefined, presence) : project(element(source));
      }
      case 'get': {
        const key = body.constant;
        if (typeof key === 'string' && blocked.has(key)) return fail('Недопустимый ключ ' + key, 'condition.path');
        const fixed = source.closed && typeof key === 'string';
        return fixed || validPath(key) && !key.includes('.')
          ? project(source, [key], fail, undefined, undefined, presence) : recordValue(source);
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
