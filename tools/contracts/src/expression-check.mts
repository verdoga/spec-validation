import {
  and, bool, budget, issue, limitIssue, negate, or, own, primitive, read, record, roots, unknown, validName,
  validPath, valueType, type Budget, type Truth,
} from './expression-values.mjs';
import { conditionMeasurement, currentLimits } from './compute-limits.mjs';
import {
  allowed, bindingNames, checkSignature, historyOps, operands, operation, orderOps, stateOps, temporalOps,
} from './expression-operators.mjs';
import {
  array, branchResult, common, dynamic, equality, selectedType, selectValue, typeBranches, typeResolver,
} from './expression-types.mjs';

import type {
  ExpressionInfo, ExpressionOptions, Inspection, PathGuard, TypeBranches, Visitor,
} from './expression-model.mjs';
import type { Fact } from './expression-types.mjs';

interface Guard {
  path: string;
  variable?: ExpressionInfo;
  kinds: string[];
  excluded?: string[];
}

interface LocalFunction {
  params: string[];
  active: boolean;
  recursive?: boolean;
  changed?: boolean;
  inputs?: ExpressionInfo[];
  returns: ExpressionInfo;
  apply(inputs: ExpressionInfo[], repeat: boolean, caller?: Scope): ExpressionInfo;
}

interface Scope {
  vars: Map<string, ExpressionInfo>;
  functions: Map<string, LocalFunction>;
  position?: object;
  event?: string;
  guards?: Guard[];
  facts?: Fact[];
  unreachable?: Guard[];
  inactive?: boolean;
}

type Fixed = NonNullable<ExpressionInfo['fixed']>;
const known = (info?: ExpressionInfo) => info?.fixed?.certain ? info.fixed.value : undefined;
const withFixed = (info: ExpressionInfo, fixed?: Fixed) => info.fixed === fixed ? info : { ...info, fixed };
// Тело функции раскрывается на глубине её объявления, поэтому синтаксический
// предел отдельно ограничен глубиной вызовов проверяющего обхода.
export const activeDepthLimit = 256;
export const functionParameterLimit = 64;

function fixedResult(op: string, inputs: ExpressionInfo[], logical: Truth, meter: Budget): Fixed | undefined {
  const [left, right] = inputs;
  const a = left?.fixed, b = right?.fixed;
  switch (op) {
    case 'eq': case 'ne': {
      if (!a || !b) return;
      const same = meter.equal(a.value, b.value);
      if (same !== unknown) return { value: op === 'eq' ? same : !same, certain: a.certain && b.certain };
      return;
    }
    case 'not': {
      const value = negate(a?.value);
      if (a && value !== unknown) return { value, certain: a.certain };
      return;
    }
    case 'xor':
      if (a && b && bool(a.value) !== unknown && bool(b.value) !== unknown) {
        return { value: a.value !== b.value, certain: a.certain && b.certain };
      }
      return;
    case 'implies': {
      const definite = or(negate(known(left)), known(right));
      if (definite !== unknown) return { value: definite, certain: true };
      const value = or(negate(a?.value), b?.value);
      if (value !== unknown) return { value, certain: false };
      return;
    }
    case 'and': case 'or': {
      if (logical !== unknown) return { value: logical, certain: true };
      const all = op === 'and', combine = all ? and : or;
      const value = inputs.reduce<Truth>((answer, input) => combine(answer, input.fixed?.value), all);
      if (value !== unknown) return { value, certain: false };
      return;
    }
    case 'if': {
      if (!a || typeof a.value !== 'boolean') return;
      const selected = inputs[a.value ? 1 : 2].fixed;
      if (selected) return { ...selected, certain: a.certain && selected.certain };
    }
  }
}

export function inspect(expr: unknown, options: ExpressionOptions = {}, predicate = false, visitor?: Visitor,
    fixedTruths?: WeakMap<object, boolean | null>): Inspection {
  const diagnostics: Inspection['diagnostics'] = [], paths = new Set<string>();
  let observedPaths = paths;
  let activePath = '$';
  const collectPath = (path: string) => observedPaths.add(path);
  const live = typeResolver(options.resolvePath, collectPath, options, undefined, () => activePath);
  const inactive = typeResolver(options.resolvePath, undefined, options, 'kinds', () => activePath);
  const meter = budget();
  // Проверка наличия и чтение значения могут по-разному разрешать один
  // и тот же путь. У каждой проекции свой кеш, список путей общий.
  const presence = options.resolvePresence
    ? typeResolver(options.resolvePresence, collectPath, options, undefined, () => activePath).project : live.project;
  const { 'condition-nodes': nodeThreshold, 'condition-work': workThreshold,
    'condition-depth': depthThreshold } = currentLimits();
  const measure = conditionMeasurement();
  let nodes = nodeThreshold, work = workThreshold;
  let activeDepth = -1, deepest = 0;
  // При сборе границ интересны только достижимые специализации тела
  // функции. Синтаксис и типы проверяются и при первом общем обходе.
  let suppressed = 0;
  function check(x: unknown, path: string, depth: number, scope: Scope, literal = false, expanded = false,
      readPresence = false): ExpressionInfo {
    // Предел узлов или шагов уже указан на первом непроверенном фрагменте.
    if (nodes <= 0 || work <= 0) return dynamic;
    const parent = activePath;
    activePath = path;
    visitor?.atPath?.(path);
    activeDepth++;
    if (measure && depth > deepest) deepest = depth;
    try {
      const info = inspectNode(x, path, depth, scope, literal, expanded, readPresence);
      if (!visitor?.atPath && fixedTruths && !literal && record(x)) {
        const value = info.fixed?.value, previous = fixedTruths.get(x);
        // Один объект дерева может встретиться в разных областях видимости.
        fixedTruths.set(x, typeof value === 'boolean' && (previous === undefined || previous === value) ? value : null);
      }
      return info;
    } finally {
      activeDepth--;
      activePath = parent;
      visitor?.atPath?.(parent);
    }
  }
  function inspectNode(x: unknown, path: string, depth: number, scope: Scope, literal: boolean, expanded: boolean,
      readPresence: boolean): ExpressionInfo {
    const before = diagnostics.length;
    const { project, element, result } = scope.inactive ? inactive : live;
    const readPath = readPresence && !scope.inactive ? presence : project;
    const pathFacts = options.discriminatorPaths ? scope.facts : undefined;
    const fail = (message: string, code = 'condition.shape') => {
      diagnostics.push(issue(code, path, message));
      return dynamic;
    };
    const limit = !expanded && --nodes <= 0 ? limitIssue('nodes', nodeThreshold, nodeThreshold - nodes, path)
      : --work <= 0 ? limitIssue('work', workThreshold, workThreshold - work, path)
      : depth > depthThreshold ? limitIssue('depth', depthThreshold, depth, path)
      : activeDepth > activeDepthLimit ? limitIssue('depth', activeDepthLimit, activeDepth, path) : undefined;
    if (limit) {
      if (measure && limit.conditionLimit.kind === 'depth') deepest = Math.max(deepest, limit.conditionLimit.observed);
      diagnostics.push(limit);
      return dynamic;
    }
    if (primitive(x)) {
      if (typeof x === 'number' && !Number.isFinite(x)) fail('Ожидалось конечное число');
      return { type: valueType(x), constant: x, fixed: meter.fits(x) ? { value: x, certain: true } : undefined };
    }
    const child = (v: unknown, suffix: string, binding = scope, raw = literal) =>
      check(v, path + suffix, depth + 1, binding, raw, expanded);
    if (Array.isArray(x)) {
      const items: ExpressionInfo[] = [];
      for (let i = 0; i < x.length && nodes > 0 && work > 0; i++) items.push(child(x[i], '[' + i + ']'));
      const value = items.map(known);
      const fixed = items.length === x.length && meter.fits(value) ? { value, certain: true } : undefined;
      return withFixed(array(common(items), items), fixed);
    }
    if (!record(x)) return fail('Ожидалось выражение JSON');
    const keys = Object.keys(x);
    if (literal) {
      const fields = new Map<string, ExpressionInfo>();
      for (const key of keys) {
        if (nodes <= 0 || work <= 0) break;
        fields.set(key, child(x[key], '.' + key));
      }
      return { type: 'object', fields, fixed: meter.fits(x) ? { value: x, certain: true } : undefined };
    }
    if (keys.length !== 1) return fail('Ожидался один оператор');
    const [op] = keys, value = x[op];
    const source = (path: string) => ({ type: 'dynamic', path, binding: scope.position, event: scope.event });
    const arity = () => fail('Неверное количество операндов ' + op, 'condition.arity');
    const invalid = () => fail('Недопустимый путь или имя у ' + op, 'condition.path');
    if (op === 'literal') return child(value, '.literal', scope, true);
    if (options.valueOnly && (stateOps.has(op) || historyOps.has(op) || temporalOps.has(op) ||
        orderOps.has(op))) {
      return fail('Оператор ' + op + ' недоступен в инварианте значения', 'condition.path');
    }
    if (op === 'path') {
      if (!validPath(value)) return invalid();
      const [root, ...parts] = value.split('.');
      const variable = scope.vars.get(root);
      if (!variable && !roots.has(root)) return invalid();
      let guards: PathGuard[] | undefined = scope.guards?.filter(g => g.variable === variable && value.startsWith(g.path + '.'))
        .map(g => ({ tail: value.slice(g.path.length + 1).split('.').length, kinds: g.kinds }));
      const selected = selectValue(variable, scope.facts);
      if (selected?.joined && scope.facts) {
        const test = scope.facts.findLast(f => f.variable === selected && f.equal);
        if (test) guards = [...guards ?? [], { joined: true, field: test.field, value: test.value }];
      }
      const projected = selected ? readPath(selected, parts, fail, guards, pathFacts)
        : readPath(source(value), [], fail, guards, pathFacts);
      // Факты от предыдущего операнда and уточняют тип, но этот операнд
      // мог вычислиться в unknown. Доказательство берём из самого let.
      let fixed = variable?.fixed;
      if (fixed && parts.length) {
        const nested = read(fixed.value, parts.join('.'), false);
        fixed = meter.fits(nested) ? { ...fixed, value: nested } : undefined;
      }
      const current = withFixed(projected, fixed);
      const info = visitor && selected && !suppressed ? visitor.bind(current, selected, parts) : current;
      // Даже в недостижимой ветви проверяем адрес по исходной схеме.
      // У независимой локальной константы тип не зависит от этой схемы.
      if (scope.unreachable && (info.path || info.sources ||
          scope.unreachable.some(g => g.variable === variable && g.path === value))) {
        const noArray = info.noArray || !(info.kinds ?? [info.type]).some(kind => allowed('array', kind));
        return { ...info, type: 'dynamic', kinds: undefined, checked: undefined, excluded: undefined, noArray };
      }
      const guard = scope.guards?.findLast(g => g.variable === variable && g.path === value);
      if (!guard) return info;
      const { kinds, excluded } = guard;
      return { ...info, type: kinds.length === 1 ? kinds[0] : 'dynamic', kinds, checked: kinds, excluded };
    }
    if (stateOps.has(op)) {
      if (!validPath(value) || !value.includes('.')) return invalid();
      if (options.validState && !options.validState(value)) return fail('Неизвестное состояние ' + value, 'condition.path');
      if (!scope.inactive) collectPath('state.' + value.slice(0, value.lastIndexOf('.')));
      return { type: 'boolean' };
    }
    if (historyOps.has(op)) {
      if (!validPath(value)) return invalid();
      if (op === 'old' || op === 'new') return readPath(source(op + '.' + value), [], fail, undefined, pathFacts);
      for (const side of ['old', 'new']) project(source(side + '.' + value));
      return { type: 'boolean' };
    }
    if (op === 'let') {
      if (!Array.isArray(value) || value.length !== 3) return arity();
      if (!validName(value[0])) return invalid();
      const bound = child(value[1], '.let[1]');
      // Тело выполняется только после того, как вычислитель получил значение привязки.
      const local = bound.fixed && !bound.fixed.certain ? withFixed(bound, { ...bound.fixed, certain: true }) : bound;
      const vars = new Map(scope.vars).set(value[0], local);
      const body = child(value[2], '.let[2]', { ...scope, vars });
      return body.fixed?.certain && !bound.fixed?.certain ? withFixed(body, { ...body.fixed, certain: false }) : body;
    }
    if (op === 'define') {
      if (!Array.isArray(value) || value.length !== 2) return arity();
      const def: unknown = value[0];
      if (!record(def) || !['name', 'params', 'body'].every(key => Object.hasOwn(def, key)) || !Array.isArray(def.params) ||
          Object.keys(def).length !== 3) return fail('Ожидалось описание функции с name, params и body');
      const { name, body } = def;
      if (def.params.length > functionParameterLimit) {
        diagnostics.push({ ...limitIssue('parameters', functionParameterLimit, def.params.length, path + '.define[0].params'), path });
        return dynamic;
      }
      if (!validName(name)) return invalid();
      const params = bindingNames(def.params);
      if (!params) return invalid();
      const nested = { ...scope, functions: new Map(scope.functions) };
      const fn: LocalFunction = { params, active: false, returns: dynamic, apply };
      nested.functions.set(name, fn);
      // Имена берём из места объявления. Схема arg и result зависит от
      // записи в месте вызова. Неиспользуемое тело проверяем в месте объявления.
      let initial: Scope | undefined;
      const preparedPaths = new Set<string>();
      function prepare(caller: Scope) {
        initial = caller;
        // Предварительный обход проверяет тело, даже если вызов не состоится.
        const outerPaths = observedPaths;
        observedPaths = preparedPaths;
        suppressed++;
        try {
          fn.returns = fn.apply([], false, caller);
        } finally {
          suppressed--;
          observedPaths = outerPaths;
        }
      }
      function apply(inputs: ExpressionInfo[], repeat: boolean, caller: Scope = nested): ExpressionInfo {
        if (fn.active) {
          fn.recursive = true;
          if (visitor && fn.inputs && !suppressed) {
            fn.inputs.forEach((param, i) => {
              if (visitor.advance(param, inputs[i])) fn.changed = true;
            });
          }
          return fn.returns;
        }
        if (!initial) {
          prepare(caller);
          if (diagnostics.length !== before) return dynamic;
        }
        const { position, event, unreachable = nested.unreachable } = caller;
        const inactive = caller.inactive || nested.inactive;
        const same = position === nested.position && event === nested.event;
        if (repeat && !fn.params.length && !visitor &&
            inactive === initial?.inactive &&
            (!options.resolvePath || position === initial?.position && event === initial?.event)) {
          for (const path of preparedPaths) collectPath(path);
          return fn.returns;
        }
        fn.active = true;
        const vars = new Map(scope.vars);
        if (visitor && fn.recursive && !suppressed) {
          fn.inputs = inputs.map(visitor.repeated);
        }
        fn.params.forEach((key, i) => vars.set(key, withFixed(fn.inputs?.[i] ?? inputs[i] ?? dynamic)));
        // При смене типа параметра повторно проверяем достижимость ветвей
        // is в том же бюджете. Рекурсивное ребро не раскрываем.
        let type;
        do {
          fn.changed = false;
          const guards = same ? nested.guards : nested.guards?.filter(g => g.variable);
          type = check(body, path + '.define[0].body', depth + 1,
            { ...nested, vars, unreachable, inactive, guards, position, event }, false, expanded || repeat);
        } while (fn.changed && diagnostics.length === before);
        fn.inputs = undefined;
        fn.active = false;
        return type;
      }
      if (!options.resolvePath || !options.variantPath) prepare(nested);
      if (diagnostics.length !== before) return dynamic;
      const result = child(value[1], '.define[1]', nested);
      if (!initial && nodes > 0 && work > 0) prepare(nested);
      return result;
    }
    if (op === 'call') {
      if (!Array.isArray(value) || !value.length) return arity();
      const fn = Object.hasOwn(value, 0) && typeof value[0] === 'string' ? scope.functions.get(value[0]) : undefined;
      if (!fn) return fail('Неизвестная функция', 'condition.operator');
      if (value.length !== fn.params.length + 1) return arity();
      const inputs: ExpressionInfo[] = [];
      for (let i = 1; i < value.length && nodes > 0 && work > 0; i++) {
        const arg: unknown = Object.hasOwn(value, i) ? value[i] : undefined;
        inputs.push(child(arg, '.call[' + i + ']'));
      }
      return diagnostics.length !== before ? dynamic : withFixed(fn.apply(inputs, true, scope));
    }

    const parsed = operands(op, value, fail);
    if (!('args' in parsed)) return dynamic;
    const { args, unary, names } = parsed;
    const inputs: ExpressionInfo[] = [];
    let branches: TypeBranches | undefined, accumulator: ExpressionInfo | undefined;
    let logical: Truth = op === 'and' ? true : op === 'or' ? false : unknown;
    for (let i = 0; i < args.length && nodes > 0 && work > 0; i++) {
      let binding = scope, index = i;
      const test = i && (op === 'if' || op === 'implies' ? inputs[0].test : op === 'and' && inputs[i - 1].test);
      if (test) {
        const equal = op === 'and' || i === 1;
        // Равенство относится только к данной позиции. Сохранённое имя
        // события из внешнего let ничего не говорит о следующей операции.
        if (equal && scope.position && test.selector === 'event' && test.binding === scope.position) {
          binding = { ...scope, event: test.value };
          if (op === 'and') scope = binding;
        }
        binding = { ...binding, facts: [...scope.facts ?? [], { ...test, equal }] };
      }
      if (op === 'if' && i && branches) {
        const kinds = i === 1 ? branches.yes : branches.no;
        const variable = scope.vars.get(branches.path.split('.', 1)[0]);
        const guard = { path: branches.path, variable, kinds, excluded: i === 2 ? branches.excluded : undefined };
        binding = kinds.length ? { ...scope, guards: [...scope.guards ?? [], guard] }
          : { ...scope, unreachable: [...scope.unreachable ?? [], guard], guards: undefined, facts: undefined };
      }
      if (names && i === args.length - 1 && Array.isArray(value)) {
        // Два обхода одного filter могут получить один объект описания
        // элемента. Их локальные переменные обозначают разные значения.
        const item = { ...element(inputs[0]), fixed: undefined, binding: {} };
        const vars = new Map(scope.vars).set(names[0],
          visitor && !suppressed ? visitor.bind(item, inputs[0], ['*']) : item);
        if (names.length === 2) {
          accumulator = visitor && !suppressed ? visitor.accumulator(inputs[1]) : inputs[1];
          vars.set(names[1], withFixed(accumulator));
        }
        binding = { ...scope, vars };
        index = value.length - 1;
      }
      const condition = known(inputs[0]);
      if ((i > 0 && (op === 'if' && condition === (i === 2) || op === 'implies' && condition === false)) ||
          op === 'and' && logical === false || op === 'or' && logical === true) {
        binding = { ...binding, inactive: true };
      }
      const skipVisit = binding.unreachable || binding.inactive;
      if (skipVisit) suppressed++;
      if (temporalOps.has(op)) {
        binding = { ...binding, position: {}, event: undefined, guards: binding.guards?.filter(g => g.variable) };
      }
      const suffix = '.' + op + (unary ? '' : '[' + index + ']');
      // Условие может доказать наличие поля для прямого чтения в ветви if.
      const present = op === 'if' && i > 0 && !scope.position && !binding.inactive &&
        options.presentInBranch?.(args[0], i === 1, args[i]);
      const readPresence = op === 'exists' || op === 'absent' || !!present;
      let input = check(args[i], path + suffix, depth + 1, binding, false, expanded, readPresence);
      if (present) input = { ...input, present };
      while (visitor && accumulator && !suppressed && diagnostics.length === before &&
             visitor.advance(accumulator, input)) {
        input = check(args[i], path + suffix, depth + 1, binding, false, true);
      }
      inputs.push(op === 'if' && i > 0 && binding.inactive ? { ...input, inactivePath: true } : input);
      if (op === 'and') logical = and(logical, known(input));
      if (op === 'or') logical = or(logical, known(input));
      if (skipVisit) suppressed--;
      if (op === 'if' && !i && own(args[0], 'is') && args[0].is) branches = inputs[0].branches;
    }
    if (inputs.length !== args.length || diagnostics.length !== before) return dynamic;
    const wrong = (message: string, code = 'condition.type') => fail(message, code);
    // Варианты, оставшиеся после is, должны подходить оператору в каждой
    // достижимой ветви, даже если их общий тип — dynamic.
    const descriptor = operation(op)!;
    const types = inputs.map((info, i) => {
      if (!info.checked) return info.type;
      const expected = descriptor.args[descriptor.variadic ? 0 : i];
      if (info.type === 'dynamic' && typeof expected === 'string' && info.excluded?.includes(expected)) {
        wrong('В этой ветви у ' + op + ' исключён тип ' + expected);
        return info.type;
      }
      return info.checked.find(kind => !allowed(expected, kind)) ?? info.type;
    });
    const type = checkSignature(op, args, types, options, wrong, inputs);
    // Литералы и вычисленные значения локальных переменных известны
    // также при автономной проверке перед вычислением, без схемы TypeSpec.
    if (op === 'is' && (inputs[0].type !== 'dynamic' || options.resolvePath && !scope.unreachable)) {
      return { type, branches: typeBranches(args, inputs, scope.facts, options.resolvePath) };
    }
    if (op === 'filter' && names && options.refineFilter && !scope.inactive && diagnostics.length === before) {
      return array(options.refineFilter(element(inputs[0]), names[0], args[1], wrong));
    }
    let info = branches ? branchResult(branches, inputs) : result(op, type, inputs, args, wrong);
    const condition = known(inputs[0]);
    if (op === 'if' && typeof condition === 'boolean') {
      info = selectedType(info, inputs[condition ? 1 : 2]);
    }
    if ((options.variantPath || options.discriminatorPaths) && (!scope.unreachable || scope.position)) {
      if (op === 'eq') {
        const test = equality(args, inputs, scope.vars);
        if (scope.position && test?.selector === 'event' && test.binding === scope.position &&
            options.validEvent && !options.validEvent(test.value)) {
          return fail('Неизвестное событие ' + test.value, 'condition.event');
        }
        info = { ...info, test };
      }
      if (op === 'if' && inputs[0].test?.selector) {
        info = { ...info, choice: { test: inputs[0].test, yes: inputs[1], no: inputs[2] } };
      }
    }
    if (visitor && !suppressed && !diagnostics.length) {
      info = visitor.operation({ op, expr: x, path, args, inputs, info, branches, accumulator, shifted: !!scope.position });
    }
    const fixed = fixedResult(op, inputs, logical, meter);
    return withFixed(info, fixed);
  }
  const info = check(expr, '$', 0, { vars: new Map(), functions: new Map() });
  const { type } = info;
  if (predicate && !diagnostics.length && (info.checked ?? [type]).some(t => !allowed('boolean', t))) {
    diagnostics.push(issue('condition.type', '$', 'Ожидалось логическое условие'));
  }
  measure?.(nodeThreshold - nodes, workThreshold - work, deepest, diagnostics);
  return { type, info, diagnostics, paths: [...paths] };
}

export const conditionPaths = (expr: unknown) => inspect(expr).paths;
export const validateExpression = (expr: unknown, options?: ExpressionOptions) => inspect(expr, options).diagnostics;
export const validateCondition = (expr: unknown, options?: ExpressionOptions) => inspect(expr, options, true).diagnostics;
export const expressionType = (expr: unknown, options?: ExpressionOptions) => inspect(expr, options).type;
