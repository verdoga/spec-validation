import { isDeepStrictEqual as equal } from 'node:util';
import { analyzeCondition, evaluateCondition, validateCondition } from './conditions.mjs';
import { predicate } from './coverage.mjs';
import { integerRange } from './trace-types.mjs';

const combinations = 4096, work = 100000;
const integer = /^(?:u?int(?:8|16|32|64)|integer|safeint)$/;
const literal = /^(?:true|false|null|-?\d+(?:\.\d+)?|"(?:[^"\\]|\\.)*")$/;
const supported = new Set(('and or not implies xor if exists absent isNull eq ne lt le gt ge ' +
  'add sub mul div mod').split(' '));
const primitive = x => x === null || typeof x === 'string' && x.length <= 65536 || typeof x === 'boolean' ||
  Number.isFinite(x) && (!Number.isInteger(x) || Number.isSafeInteger(x));

// Перебираем только известные входы. Чужой протокол, результат, трасса или
// вычисление с неограниченной стоимостью требуют конкретного наблюдения.
function inspect(expr, protocol, plan, self = false) {
  plan.cost++;
  if (primitive(expr)) {
    if (typeof expr === 'number' && plan.numbers.size <= work) plan.numbers.add(expr);
    return true;
  }
  if (!expr || typeof expr !== 'object') return false;
  const [op] = Object.keys(expr), value = expr[op];
  if (op === 'path') {
    if (self) return value === 'self';
    if (value === 'old.' + protocol || value === 'state.' + protocol) return true;
    if (!/^arg\.[^.]+$/.test(value)) return false;
    plan.names.add(value.slice(4));
    return true;
  }
  if (op === 'inState') return value.slice(0, value.lastIndexOf('.')) === protocol;
  if (op === 'old') return value === protocol;
  if (op === 'literal') return primitive(value) && inspect(value, protocol, plan, self);
  if (!supported.has(op)) return false;
  const child = x => inspect(x, protocol, plan, self);
  return Array.isArray(value) ? value.every(child) : child(value);
}

function integers(type, limits, numbers, offer, cap) {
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

function domain(param, types, numbers, cap, mismatch, strings, spend) {
  const choices = new Set(), pending = new Set([param.type]);
  // У объединения выбираем конкретный допустимый вариант. Не разворачиваем
  // общие подграфы повторно при проверке каждого предложенного значения.
  for (const variant of pending) {
    if (types.get(variant)?.variants) {
      for (const child of types.get(variant).variants) pending.add(child);
      continue;
    }
    let type = variant;
    const limits = [param];
    while (types.get(type)?.kind === 'Scalar' && !integer.test(type) && !['boolean', 'string'].includes(type)) {
      const def = types.get(type);
      // Длина цепочки скаляров не задаёт глубину данных. Повтор
      // обнаружится не позднее обхода всех типов, работа ограничена.
      if (!def.base || limits.length > types.size || !spend(1)) return;
      limits.push(def);
      type = def.base;
    }
    const def = types.get(type);
    const offer = (value, concrete = variant) => {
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
      if (index < 0 || !owner.values) return;
      offer(owner.values[index]);
    }
    if (choices.size > cap) break;
  }
  if (param.optional) choices.add(undefined);
  return [...choices];
}

// Равенства аргумента примитивам взаимоисключающие при разных значениях.
// Индекс заменяет квадратичное попарное сравнение тысяч охран.
function indexEquality(expr, index, buckets) {
  if (!expr?.eq) return false;
  let [path, value] = expr.eq;
  if (value?.path) [path, value] = [value, path];
  if (!path?.path?.startsWith('arg.') || !primitive(value)) return false;
  const name = path.path.slice(4);
  if (!buckets.has(name)) buckets.set(name, new Map());
  const byValue = buckets.get(name);
  if (!byValue.has(value)) byValue.set(value, []);
  const found = byValue.get(value);
  if (found.length < 2) found.push(index);
  return true;
}

function evidence(arg, fields) {
  const name = fields[0]?.name;
  return fields.length === 1 && Object.hasOwn(arg, name)
    ? { path: 'arg.' + name, value: arg[name] } : { arg };
}

// Если входы нельзя перебрать, всё ещё видны безусловные и повторные
// охраны. Остальные пересечения — только предположение без свидетельства.
function structural(group, guards, required, report, limited = false) {
  const [from, , outcome] = group[0].args;
  const message = 'Ветви для ' + from + ' и ' + outcome;
  const always = guards.indexOf(true), signatures = new Map();
  // Две допустимые охраны вместе могут превысить лимит размера условия.
  // Исключить пару можно только при доказанном противоречии.
  const possible = (a, b) => !analyzeCondition({ and: [...required, guards[a], guards[b]] })
    .some(d => d.code === 'condition.contradiction');
  let direct = true, path;
  for (const [i, guard] of guards.entries()) {
    const [left, right] = guard?.eq ?? [];
    const field = primitive(right) ? left?.path : primitive(left) ? right?.path : undefined;
    const signature = JSON.stringify(field ? [field, left?.path ? right : left] : guard);
    const first = always >= 0 ? always : signatures.get(signature);
    if (first !== undefined && first !== i && possible(first, i)) {
      report(group[Math.max(i, first)], 'transition.overlap',
        message + ' имеют совпадающую или безусловную охрану', 'error',
        { otherRule: group[Math.min(i, first)].id });
      return;
    }
    signatures.set(signature, i);
    if (!field || path && path !== field) direct = false;
    path = field;
  }
  if (limited || direct) return;
  let remaining = 128;
  for (let i = 0; i < guards.length - 1; i++) {
    for (let j = i + 1; j < guards.length; j++) {
      if (!remaining) {
        report(group[0], 'transition.limit', message + ' проверены частично, предел 128 пар',
          'warning', { reason: 'pairs', limit: 128, checked: 128 });
        return;
      }
      remaining--;
      if (possible(i, j)) {
        report(group[j], 'transition.overlap', message + ' могут пересекаться, перебор недоступен',
          'warning', { otherRule: group[i].id });
        return;
      }
    }
  }
}

function checkGroup(group, operation, types, required, old, mismatch, report, invariants) {
  if (group.length < 2 || !operation) return;
  const first = group[0], [from, , outcome] = first.args;
  const guards = group.map(r => predicate(r) ?? true);
  const fallback = () => structural(group, guards, required, report);
  const protocol = from.slice(0, from.lastIndexOf('.'));
  const plan = { cost: 0, names: new Set(), numbers: new Set([0]) };
  // Инвариант параметра действует и тогда, когда охраны сам параметр не читают.
  // Проверяем его один раз на значение до построения комбинаций.
  const costs = new Map();
  for (const [name, conditions] of invariants) {
    const local = { cost: 0, numbers: plan.numbers };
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
  const buckets = new Map(), other = [];
  for (const [i, expr] of guards.entries()) {
    const before = plan.cost;
    if (!inspect(expr, protocol, plan)) return fallback();
    if (indexEquality(expr, i, buckets)) plan.cost = before;
    else other.push(i);
  }
  const params = operation.parameters.filter(p => plan.names.has(p.name));
  if (params.length !== plan.names.size) return;
  const limited = (reason, limit) => {
    structural(group, guards, required, report, true);
    report(first, 'transition.limit',
      'Пропущен перебор охран из ' + from + ' для ' + outcome + ', превышен лимит ' + limit +
      (reason === 'combinations' ? ' комбинаций' : ' шагов'),
      'warning', { reason, limit, checked: 0 });
  };
  // Одно индексированное равенство на значение не требует перебора пар.
  const simple = !required.length && buckets.size === 1 && other.every(i => guards[i] === true);
  const indexed = simple && !other.length;
  const maxCases = indexed ? work : combinations;
  let count = 1, spent = 0;
  const fields = [];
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
      spent += choices.length * costs.get(param.name);
      if (spent > work) return limited('work', work);
      choices = choices.filter(value => value === undefined && param.optional ||
        checks.every(expr => evaluateCondition(expr, { self: value }) === true));
      if (!choices.length) return;
    }
    count *= choices.length;
    fields.push({ name: param.name, choices });
  }
  if (spent + count * (indexed ? 1 : plan.cost + buckets.size + fields.length) > work) return limited('work', work);

  let gap, overlap;
  // Один контекст на итерацию. Не материализуем декартово произведение.
  for (let row = 0; row < count; row++) {
    const arg = Object.create(null), active = [];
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
  if (gap) report(first, 'transition.gap', 'Ни одна охрана не действует при ' +
    (gap.path ? gap.path + '=' + JSON.stringify(gap.value) : JSON.stringify(gap.arg)) + ', исход ' + outcome,
    'warning', { witness: gap });
  if (overlap) {
    const { a, b, certain, witness } = overlap;
    report(group[b], 'transition.overlap', 'Ветви для ' + from + ' и ' + outcome + ' пересекаются при ' +
      JSON.stringify(witness), certain ? 'error' : 'warning', { witness, otherRule: group[a].id });
  }
}

export function checkTransitionGroup(rules, report, operation, types, required, old, mismatch, invariants = new Map()) {
  const byOutcome = new Map();
  for (const rule of rules) {
    const outcome = rule.args[2];
    if (!byOutcome.has(outcome)) byOutcome.set(outcome, []);
    byOutcome.get(outcome).push(rule);
  }
  const uncovered = operation?.returns.filter(name => !byOutcome.has(name)) ?? [];
  if (uncovered.length) report(rules[0], 'transition.missing',
    'Нет явного перехода из ' + rules[0].args[0] + ' для ' + uncovered.join(', '), 'warning');
  for (const group of byOutcome.values()) {
    checkGroup(group, operation, types, required, old, mismatch, report, invariants);
  }
}
