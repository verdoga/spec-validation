import { isDeepStrictEqual as equal } from 'node:util';
import { analyzeCondition, evaluateCondition, validateCondition } from './conditions.mjs';
import { predicate } from './coverage.mjs';
import { integerRange, type TypeIndex } from './trace-types.mjs';
import type { Constraints, Operation, Parameter, ReportRule, Rule, SpecType, TransitionBranch, TransitionOverlap } from './model.mjs';

type Primitive = null | string | boolean | number;
type Types = ReadonlyMap<string, SpecType>;
type Invariants = ReadonlyMap<string, unknown[]>;
type Mismatch = TypeIndex['mismatch'];
type Buckets = Map<string, Map<Primitive, number[]>>;
interface Plan { cost: number; names: Set<string>; numbers: Set<number> }
interface Field { name: string; choices: (Primitive | undefined)[] }
type Witness = { path: string; value: Primitive } | { arg: Record<string, Primitive> };
interface Overlap { a: number; b: number; certain: boolean; witness: Witness }

const combinations = 4096, work = 100000;
const integer = /^(?:u?int(?:8|16|32|64)|integer|safeint)$/;
const literal = /^(?:true|false|null|-?\d+(?:\.\d+)?|"(?:[^"\\]|\\.)*")$/;
const supported = new Set(('and or not implies xor if exists absent isNull eq ne lt le gt ge ' +
  'add sub mul div mod').split(' '));
const primitive = (x: unknown): x is Primitive => x === null ||
  typeof x === 'string' && x.length <= 65536 || typeof x === 'boolean' ||
  typeof x === 'number' && Number.isFinite(x) && (!Number.isInteger(x) || Number.isSafeInteger(x));

// Перебираем только известные входы. Чужой протокол, результат, трасса или
// вычисление с неограниченной стоимостью требуют конкретного наблюдения.
function inspect(expr: unknown, protocol: string, plan: Plan, self = false): boolean {
  plan.cost++;
  if (primitive(expr)) {
    if (typeof expr === 'number' && plan.numbers.size <= work) plan.numbers.add(expr);
    return true;
  }
  if (!expr || typeof expr !== 'object') return false;
  const [op] = Object.keys(expr), value = (expr as Record<string, unknown>)[op];
  if (op === 'path') {
    if (self) return value === 'self';
    if (value === 'old.' + protocol || value === 'state.' + protocol) return true;
    if (typeof value !== 'string' || !/^arg\.[^.]+$/.test(value)) return false;
    plan.names.add(value.slice(4));
    return true;
  }
  if (op === 'inState' || op === 'inStateAtEntry') {
    return typeof value === 'string' && value.slice(0, value.lastIndexOf('.')) === protocol;
  }
  if (op === 'old') return value === protocol;
  if (op === 'literal') return primitive(value) && inspect(value, protocol, plan, self);
  if (!supported.has(op)) return false;
  const child = (x: unknown) => inspect(x, protocol, plan, self);
  return Array.isArray(value) ? value.every(child) : child(value);
}

function integers(type: string, limits: Constraints[], numbers: Set<number>, offer: (value: number) => boolean, cap: number) {
  const [min, max] = integerRange(type) ?? [-Infinity, Infinity];
  let low = Math.max(Number.MIN_SAFE_INTEGER, min), high = Math.min(Number.MAX_SAFE_INTEGER, max);
  for (const spec of limits) {
    if (spec.minValue !== undefined) low = Math.max(low, Math.ceil(spec.minValue));
    if (spec.minValueExclusive !== undefined) low = Math.max(low, Math.floor(spec.minValueExclusive) + 1);
    if (spec.maxValue !== undefined) high = Math.min(high, Math.floor(spec.maxValue));
    if (spec.maxValueExclusive !== undefined) high = Math.min(high, Math.ceil(spec.maxValueExclusive) - 1);
  }
  if (low > high) return;
  if (high - low < Math.max(cap, combinations)) {
    for (let i = 0; i <= high - low; i++) if (!offer(low + i)) break;
    return;
  }
  // Для широких диапазонов достаточно найти конкретный контрпример.
  for (const edge of [low, high, ...numbers]) {
    for (const n of [Math.floor(edge), Math.floor(edge) - 1, Math.floor(edge) + 1]) {
      if (n >= low && n <= high && !offer(n)) return;
    }
  }
}

function domain(param: Parameter, types: Types, numbers: Set<number>, cap: number, mismatch: Mismatch,
    strings: Map<Primitive, number[]> | false | undefined, spend: (cost: number) => boolean) {
  const choices = new Set<Primitive | undefined>(), pending = new Set([param.type]);
  // У объединения выбираем конкретный допустимый вариант. Не разворачиваем
  // общие подграфы повторно при проверке каждого предложенного значения.
  for (const variant of pending) {
    const variants = types.get(variant)?.variants;
    if (variants) {
      for (const child of variants) pending.add(child);
      continue;
    }
    let type = variant;
    const limits: Constraints[] = [param];
    while (types.get(type)?.kind === 'Scalar' && !integer.test(type) && !['boolean', 'string'].includes(type)) {
      const def = types.get(type)!;
      // Длина цепочки скаляров не задаёт глубину данных. Повтор
      // обнаружится не позднее обхода всех типов, работа ограничена.
      if (!def.base || limits.length > types.size || !spend(1)) return;
      limits.push(def);
      type = def.base;
    }
    const def = types.get(type);
    const offer = (value: unknown, concrete = variant) => {
      if (!spend(limits.length - 1)) return false;
      if (primitive(value) && !mismatch(value, concrete, param)) choices.add(value);
      return choices.size <= cap;
    };
    if (type === 'boolean') {
      offer(false);
      offer(true);
    } else if (type === 'string' && strings) {
      for (const value of strings.keys()) if (typeof value === 'string' && !offer(value)) break;
    } else if (literal.test(type)) offer(JSON.parse(type));
    else if (integer.test(type)) integers(type, limits, numbers, offer, cap);
    else if (def?.kind === 'Enum' && def.values) {
      // Значение взято из самого перечисления. Проверяем ограничения
      // параметра без линейного поиска в том же перечислении на каждом шаге.
      for (const value of def.values) if (!offer(value, typeof value === 'number' ? 'numeric' : 'string')) break;
    } else {
      const owner = types.get(type.slice(0, type.lastIndexOf('.')));
      const index = owner?.kind === 'Enum' ? owner.members.indexOf(type) : -1;
      if (index < 0 || !owner?.values) return;
      offer(owner.values[index]);
    }
    if (choices.size > cap) break;
  }
  if (param.optional) choices.add(undefined);
  return [...choices];
}

function equality(expr: unknown): unknown[] | undefined {
  if (expr && typeof expr === 'object' && 'eq' in expr && Array.isArray(expr.eq)) return expr.eq;
}

function pathOf(expr: unknown) {
  if (expr && typeof expr === 'object' && 'path' in expr && typeof expr.path === 'string') return expr.path;
}

// Равенства аргумента примитивам взаимоисключающие при разных значениях.
// Индекс заменяет квадратичное попарное сравнение тысяч охран.
function indexEquality(expr: unknown, index: number, buckets: Buckets) {
  const pair = equality(expr);
  if (!pair) return false;
  let [path, value] = pair;
  if (pathOf(value)) [path, value] = [value, path];
  const field = pathOf(path);
  if (!field?.startsWith('arg.') || !primitive(value)) return false;
  const name = field.slice(4);
  let byValue = buckets.get(name);
  if (!byValue) buckets.set(name, byValue = new Map());
  const found = byValue.get(value);
  if (!found) byValue.set(value, [index]);
  else if (found.length < 2) found.push(index);
  return true;
}

function evidence(arg: Record<string, Primitive>, fields: Field[]): Witness {
  const name = fields[0]?.name;
  return fields.length === 1 && Object.hasOwn(arg, name)
    ? { path: 'arg.' + name, value: arg[name] } : { arg };
}

function reportOverlap(left: Rule, right: Rule, report: ReportRule, witness?: Witness, identical = false) {
  const [from, , outcome] = left.args;
  const branch = (rule: Rule): TransitionBranch => ({ target: rule.args[1], rule: rule.id, source: rule.source });
  const transitionOverlap: TransitionOverlap = {
    operation: left.owner, from, outcome, branches: [branch(left), branch(right)],
    ...(witness ? { status: 'confirmed', reason: 'common-input' } : { status: 'unknown', reason: 'enumeration-unavailable' }),
  };
  const message = 'Ветви для ' + from + ' и ' + outcome;
  report(right, 'transition.overlap', message + (witness ? ' пересекаются при ' + JSON.stringify(witness)
    : ' могут пересекаться, перебор недоступен'), witness && identical ? 'error' : 'warning',
    { otherRule: left.id, transitionOverlap, ...(witness && { witness }) });
}

// Совпадение охран само по себе не даёт входа, на котором они истинны.
function structural(group: Rule[], guards: unknown[], required: unknown[], report: ReportRule) {
  const [from, , outcome] = group[0].args;
  const message = 'Ветви для ' + from + ' и ' + outcome;
  const always = guards.indexOf(true), signatures = new Map<string, number>();
  // Две допустимые охраны вместе могут превысить лимит размера условия.
  // Исключить пару можно только при доказанном противоречии.
  const possible = (a: number, b: number) => !analyzeCondition({ and: [...required, guards[a], guards[b]] })
    .some(d => d.code === 'condition.contradiction');
  let direct = true, path: string | undefined;
  for (const [i, guard] of guards.entries()) {
    const [left, right] = equality(guard) ?? [];
    const field = primitive(right) ? pathOf(left) : primitive(left) ? pathOf(right) : undefined;
    const signature = JSON.stringify(field ? [field, pathOf(left) ? right : left] : guard);
    const first = always >= 0 ? always : signatures.get(signature);
    if (first !== undefined && first !== i && possible(first, i)) {
      reportOverlap(group[Math.min(i, first)], group[Math.max(i, first)], report);
      return;
    }
    signatures.set(signature, i);
    if (!field || path && path !== field) direct = false;
    path = field;
  }
  if (direct) return;
  let remaining = 128;
  for (let i = 0; i < guards.length - 1; i++) {
    for (let j = i + 1; j < guards.length; j++) {
      if (!remaining) {
        report(group[0], 'transition.limit', message + ' проверены частично, предел 128 пар',
          'warning', { operation: group[0].owner, state: from, value: outcome, reason: 'pairs', limit: 128, checked: 128 });
        return;
      }
      remaining--;
      if (possible(i, j)) {
        reportOverlap(group[i], group[j], report);
        return;
      }
    }
  }
}

function checkGroup(group: Rule[], operation: Operation | undefined, types: Types, required: unknown[],
    old: unknown, mismatch: Mismatch, report: ReportRule, invariants: Invariants) {
  if (group.length < 2 || !operation) return;
  const first = group[0], [from, , outcome] = first.args;
  const guards: unknown[] = group.map(r => predicate(r) ?? true);
  const fallback = () => structural(group, guards, required, report);
  const protocol = from.slice(0, from.lastIndexOf('.'));
  const plan = { cost: 0, names: new Set<string>(), numbers: new Set([0]) };
  // Инвариант параметра действует и тогда, когда охраны сам параметр не читают.
  // Проверяем его один раз на значение до построения комбинаций.
  const costs = new Map<string, number>();
  for (const [name, conditions] of invariants) {
    const local = { cost: 0, numbers: plan.numbers, names: plan.names };
    for (const expr of conditions) {
      if (validateCondition(expr, { valueOnly: true }).length) return;
      if (!inspect(expr, protocol, local, true)) return fallback();
    }
    plan.names.add(name);
    costs.set(name, local.cost);
  }
  for (const expr of required) {
    if (validateCondition(expr).length) return;
    if (!inspect(expr, protocol, plan)) return fallback();
  }
  const buckets: Buckets = new Map(), other: number[] = [];
  for (const [i, expr] of guards.entries()) {
    const before = plan.cost;
    if (!inspect(expr, protocol, plan)) return fallback();
    if (indexEquality(expr, i, buckets)) plan.cost = before;
    else other.push(i);
  }
  const params = operation.parameters.filter(p => plan.names.has(p.name));
  if (params.length !== plan.names.size) return;
  const limited = (reason: 'work' | 'combinations', limit: number) => {
    report(first, 'transition.limit',
      'Пропущен перебор охран из ' + from + ' для ' + outcome + ', превышен лимит ' + limit +
      (reason === 'combinations' ? ' комбинаций' : ' шагов'),
      'warning', { operation: first.owner, state: from, value: outcome, reason, limit, checked: 0 });
  };
  // Одно индексированное равенство на значение не требует перебора пар.
  const simple = !required.length && buckets.size === 1 && other.every(i => guards[i] === true);
  const indexed = simple && !other.length;
  const maxCases = indexed ? work : combinations;
  let count = 1, spent = 0;
  const fields: Field[] = [];
  for (const param of params) {
    const cap = Math.floor(maxCases / count);
    let choices = domain(param, types, plan.numbers, cap, mismatch, simple && buckets.get(param.name),
      cost => (spent += cost) <= work);
    if (spent > work) return limited('work', work);
    if (!choices) return fallback();
    if (!choices.length) return;
    if (choices.length > cap) return limited('combinations', maxCases);
    const checks = invariants.get(param.name);
    if (checks) {
      spent += choices.length * costs.get(param.name)!;
      if (spent > work) return limited('work', work);
      choices = choices.filter(value => value === undefined && param.optional ||
        checks.every(expr => evaluateCondition(expr, { self: value }) === true));
      if (!choices.length) return;
    }
    count *= choices.length;
    fields.push({ name: param.name, choices });
  }
  spent += count * (indexed ? 1 : plan.cost + buckets.size + fields.length);
  if (spent > work) return limited('work', work);

  let gap: Witness | undefined, overlap: Overlap | undefined;
  // Один контекст на итерацию. Не материализуем декартово произведение.
  for (let row = 0; row < count; row++) {
    const arg: Record<string, Primitive> = Object.create(null), active: number[] = [];
    let position = row, known = true;
    for (const { name, choices } of fields) {
      const value = choices[position % choices.length];
      position = Math.floor(position / choices.length);
      if (value !== undefined) arg[name] = value;
    }
    const ctx = { arg, old, state: old };
    if (!required.every(c => evaluateCondition(c, ctx) === true)) continue;
    for (const [name, byValue] of buckets) {
      if (!Object.hasOwn(arg, name)) { known = false; break; }
      const hits = byValue.get(arg[name]);
      if (hits) active.push(...hits);
    }
    if (!known) continue;
    for (const i of other) {
      const value = evaluateCondition(guards[i], ctx);
      if (value === null) { known = false; break; }
      if (value) active.push(i);
    }
    if (!known) continue;
    const witness = () => evidence({ ...arg }, fields);
    if (!active.length && !gap) gap = witness();
    if (active.length > 1 && !overlap?.certain) {
      const unconditional = active.find(i => guards[i] === true);
      let a = unconditional ?? active[0], b = a === active[0] ? active[1] : active[0];
      if (a > b) [a, b] = [b, a];
      const certain = guards[a] === true || guards[b] === true || equal(guards[a], guards[b]);
      if (certain || !overlap) overlap = { a, b, certain, witness: witness() };
    }
    if (gap && overlap?.certain) break;
  }
  if (!gap && !overlap) return;
  // Проверка охран строит значения используемых параметров. Для свидетельства
  // нужны также допустимые значения остальных обязательных аргументов.
  const omitted = operation.parameters.filter(param => !param.optional && !plan.names.has(param.name));
  const extra: Record<string, Primitive> = Object.create(null);
  const strings = new Map<Primitive, number[]>([['', []]]);
  for (const param of omitted) {
    const choices = domain(param, types, plan.numbers, 1, mismatch, strings,
      cost => (spent += cost + 1) <= work);
    const value = choices?.[0];
    if (value === undefined || spent > work) break;
    extra[param.name] = value;
  }
  function complete(candidate: Witness): Witness | undefined {
    if (!omitted.length) return candidate;
    if (Object.keys(extra).length < omitted.length) return;
    const arg = 'arg' in candidate ? candidate.arg : { [candidate.path.slice(4)]: candidate.value };
    return { arg: { ...arg, ...extra } };
  }
  if (gap) {
    const witness = complete(gap);
    if (witness) {
      report(first, 'transition.gap', 'Ни одна охрана не действует при ' +
        ('path' in witness ? witness.path + '=' + JSON.stringify(witness.value) : JSON.stringify(witness.arg)) + ', исход ' + outcome,
        'warning', { witness });
    } else {
      report(first, 'transition.gap', 'Возможен пропуск охраны для исхода ' + outcome + ', полный допустимый вход не установлен',
        'warning', { reason: 'incomplete-input', value: gap });
    }
  }
  if (overlap) reportOverlap(group[overlap.a], group[overlap.b], report, complete(overlap.witness), overlap.certain);
  if (spent > work) limited('work', work);
}

export function checkTransitionGroup(rules: Rule[], report: ReportRule, operation: Operation | undefined, types: Types,
    required: unknown[], old: unknown, mismatch: Mismatch, invariants: Invariants = new Map()) {
  const byOutcome = Map.groupBy(rules, (rule): string => rule.args[2]);
  for (const group of byOutcome.values()) {
    checkGroup(group, operation, types, required, old, mismatch, report, invariants);
  }
}
