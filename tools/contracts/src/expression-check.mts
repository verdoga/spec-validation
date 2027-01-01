import {
  and, bool, budget, issue, limitIssue, negate, or, own, primitive, read, record, roots, unknown, validName,
  validPath, valueType, type Budget, type Truth,
} from './expression-values.mjs';
import { conditionMeasurement, currentLimits } from './compute-limits.mjs';
import {
  allowed, bindingNames, checkSignature, historyOps, operands, operation, orderOps, stateOps, stateReadPath, temporalOps,
} from './expression-operators.mjs';
import {
  array, branchResult, common, dynamic, equality, refineElement, selectedType, selectValue, typeBranches, typeResolver,
} from './expression-types.mjs';
import { conditionDag } from './condition-dag.mjs';
import {
  copyScalar, inspectionDagNodes, inspectionSchemaObservations, reusableScalar,
  type AssertionInspection, type AssertionTruth,
} from './expression-check-dag.mjs';

import type {
  EqualityTest, ExpressionInfo, ExpressionOptions, Inspection, PathGuard, PresenceFact, PresenceTest, ResolvePath,
  TypeBranches, Visitor,
} from './expression-model.mjs';
import type { Fact } from './expression-types.mjs';

interface Guard {
  path: string;
  variable?: ExpressionInfo;
  kinds: string[];
  excluded?: string[];
}

interface LocalFunction {
  declaration: number;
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
  presence?: readonly PresenceFact[];
  unreachable?: Guard[];
  inactive?: boolean;
}

type Fixed = NonNullable<ExpressionInfo['fixed']>;
const known = (info?: ExpressionInfo) => info?.fixed?.certain ? info.fixed.value : undefined;
const equalities = (info: ExpressionInfo): EqualityTest[] => info.trueEqualities ?? (info.test ? [info.test] : []);
const proofLimit = 2048;

function presenceTest(op: string, args: unknown[], inputs: ExpressionInfo[]): PresenceTest | undefined {
  if (op === 'exists' || op === 'absent') {
    if (!own(args[0], 'path') && !own(args[0], 'old')) return;
    const { selector, unchecked, presencePath } = inputs[0];
    if (selector && !unchecked && presencePath) return { op, field: presencePath };
  }
  if (op === 'not' || op === 'and' || op === 'or') {
    const parts = inputs.flatMap(input => input.presenceTest ? [input.presenceTest] : []);
    if (parts.length) return { op, parts };
  }
}

function branchPresence(test: PresenceTest | undefined, yes: boolean, withAbsence = false) {
  const paths: PresenceFact[] = [];
  if (!test) return paths;
  const pending = [{ test, yes }];
  let left = proofLimit;
  while (pending.length && --left >= 0) {
    const { test, yes } = pending.pop()!;
    if ('field' in test) {
      if (yes === (test.op === 'exists')) paths.push(test.field);
      else if (withAbsence) paths.push({ ...test.field, absent: true });
    } else if (test.op === 'not' || yes === (test.op === 'and')) {
      if (test.parts.length > left - pending.length) break;
      for (const part of test.parts) pending.push({ test: part, yes: test.op === 'not' ? !yes : yes });
    }
  }
  return paths;
}

interface Frame {
  id: number;
  syntactic: number;
  active: number;
  declaration: number;
}

interface Reused {
  info: ExpressionInfo;
  truth?: AssertionTruth;
  syntactic: number;
  active: number;
  observations: number;
  schema?: number;
}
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
    fixedTruths?: WeakMap<object, boolean | null>, assertion?: AssertionInspection): Inspection {
  const diagnostics: Inspection['diagnostics'] = [], paths = new Set<string>();
  let usesSequences: true | undefined;
  let observedPaths = paths;
  let activePath = '$';
  let observations = 0, frame: Frame | undefined, serial = 0;
  let truth: AssertionTruth | undefined;
  const schemaObservations = inspectionSchemaObservations(options);
  const first = inspectionDagNodes(), freshAt = new WeakMap<ExpressionInfo, number>();
  const memo = new WeakMap<object, Map<string, Reused>>();
  const objectIds = new WeakMap<object, number>();
  const scopes = new WeakMap<Scope, { observations: number; key: string }>();
  let nextId = 0;
  function objectId(x?: object) {
    if (!x) return 0;
    let id = objectIds.get(x);
    if (id === undefined) objectIds.set(x, id = ++nextId);
    return id;
  }
  function scopeKey(scope: Scope) {
    const known = scopes.get(scope);
    if (known?.observations === observations) return known.key;
    const guard = ({ path, variable, kinds, excluded }: Guard) => [path, objectId(variable), kinds, excluded];
    const fact = ({ selector, binding, variable, field, value, equal, access }: Fact) =>
      [selector, objectId(binding), objectId(variable), field, value, equal, access?.selector, objectId(access?.binding)];
    const key = JSON.stringify([objectId(scope.vars), objectId(scope.functions), objectId(scope.position), scope.event,
      scope.guards?.map(guard), scope.facts?.map(fact), objectId(scope.presence), scope.unreachable?.map(guard), !!scope.inactive]);
    scopes.set(scope, { observations, key });
    return key;
  }
  const observe = () => { if (frame || serial) observations++; };
  const observeSchema = schemaObservations ? undefined : observe;
  function resolve(fn?: ResolvePath): ResolvePath | undefined {
    if (!fn || !observeSchema) return fn;
    return (...args) => {
      observeSchema();
      return fn(...args);
    };
  }
  function fresh(info: ExpressionInfo) {
    if (frame && info !== dynamic) freshAt.set(info, frame.id);
    return info;
  }
  const withFixed = (info: ExpressionInfo, fixed?: Fixed) => info.fixed === fixed ? info : fresh({ ...info, fixed });
  const collectPath = (path: string) => observedPaths.add(path);
  const live = typeResolver(resolve(options.resolvePath), collectPath, options, undefined, () => activePath, observe);
  const inactive = typeResolver(resolve(options.resolvePath), undefined, options, 'kinds', () => activePath, observe);
  const meter = budget();
  const membershipValues = new WeakMap<unknown[], ReadonlySet<string> | undefined>();
  function stringMembers(values: unknown): ReadonlySet<string> | undefined {
    if (!Array.isArray(values)) return;
    if (!membershipValues.has(values)) {
      const members = values.length && values.every(value => typeof value === 'string')
        ? new Set(values.map(value => JSON.stringify(value))) : undefined;
      membershipValues.set(values, members);
    }
    return membershipValues.get(values);
  }
  // Проверка наличия и чтение значения могут по-разному разрешать один
  // и тот же путь. У каждой проекции свой кеш, список путей общий.
  const presence = options.resolvePresence
    ? typeResolver(resolve(options.resolvePresence), collectPath, options, undefined, () => activePath, observe).project : live.project;
  const { 'condition-nodes': nodeThreshold, 'condition-work': workThreshold,
    'condition-depth': depthThreshold } = currentLimits();
  const measure = conditionMeasurement();
  let nodes = nodeThreshold, work = workThreshold;
  let activeDepth = -1, deepest = 0;
  // При сборе границ интересны только достижимые специализации тела
  // функции. Синтаксис и типы проверяются и при первом общем обходе.
  let suppressed = 0;
  function check(x: unknown, path: string, depth: number, scope: Scope, literal = false, expanded = false,
      readPresence = false, owner?: object, slot?: string, assertionIndex?: number): ExpressionInfo {
    // Предел узлов или шагов уже указан на первом непроверенном фрагменте.
    if (nodes <= 0 || work <= 0) return dynamic;
    const parent = activePath;
    activePath = path;
    visitor?.atPath?.(path);
    activeDepth++;
    if (measure && depth > deepest) deepest = depth;
    const reusableNode = !visitor && x && typeof x === 'object' && conditionDag(x) ? x : undefined;
    const outer = frame;
    const current = outer || reusableNode
      ? { id: ++serial, syntactic: depth, active: activeDepth, declaration: Infinity } : undefined;
    frame = current;
    const outerTruth = truth;
    truth = assertion && assertionIndex !== undefined && (outerTruth || assertionIndex === -1) ? {} : undefined;
    function rememberTruth(info: ExpressionInfo) {
      if (!visitor?.atPath && (truth || fixedTruths) && !literal && record(x)) {
        const value = info.fixed?.value;
        if (truth && typeof value === 'boolean') truth.fixed = value;
        if (fixedTruths) {
          const previous = fixedTruths.get(x);
          // Один объект дерева может встретиться в разных областях видимости.
          fixedTruths.set(x, typeof value === 'boolean' && (previous === undefined || previous === value) ? value : null);
        }
      }
      return info;
    }
    try {
      const limit = !expanded && first(x, owner, slot) && --nodes <= 0
        ? limitIssue('nodes', nodeThreshold, nodeThreshold - nodes, path)
        : --work <= 0 ? limitIssue('work', workThreshold, workThreshold - work, path)
        : depth > depthThreshold ? limitIssue('depth', depthThreshold, depth, path)
        : activeDepth > activeDepthLimit ? limitIssue('depth', activeDepthLimit, activeDepth, path) : undefined;
      if (limit) {
        if (measure && limit.conditionLimit.kind === 'depth') deepest = Math.max(deepest, limit.conditionLimit.observed);
        diagnostics.push(limit);
        return rememberTruth(dynamic);
      }
      const cached = reusableNode && memo.get(reusableNode);
      const key = reusableNode && scopeKey(scope) + ':' + objectId(observedPaths) +
        Number(literal) + Number(expanded) + Number(readPresence) + Number(!!suppressed) + Number(!!truth);
      const entry = key ? cached?.get(key) : undefined;
      const schema = schemaObservations?.(), before = diagnostics.length, previousObservations = observations;
      if (current && entry && entry.observations === observations && entry.schema === schema && !meter.limited() &&
          depth + entry.syntactic <= depthThreshold && activeDepth + entry.active <= activeDepthLimit) {
        current.syntactic = depth + entry.syntactic;
        current.active = activeDepth + entry.active;
        if (measure) deepest = Math.max(deepest, current.syntactic);
        truth = entry.truth;
        return entry.info === dynamic ? dynamic : fresh(copyScalar(entry.info));
      }
      const info = rememberTruth(inspectNode(x, path, depth, scope, literal, expanded, readPresence));
      if (current && reusableNode && key && diagnostics.length === before && observations === previousObservations &&
          schemaObservations?.() === schema && current.declaration >= current.id && !meter.limited() &&
          (info === dynamic || (freshAt.get(info) ?? 0) >= current.id && reusableScalar(info))) {
        const entries = cached ?? new Map<string, Reused>();
        if (!cached) memo.set(reusableNode, entries);
        entries.set(key, { info: info === dynamic ? info : copyScalar(info), truth, syntactic: current.syntactic - depth,
          active: current.active - activeDepth, observations, schema });
      }
      return info;
    } finally {
      if (truth && (truth.fixed !== undefined || truth.test !== undefined || truth.children)) {
        if (outerTruth && assertionIndex !== undefined) (outerTruth.children ??= new Map()).set(assertionIndex, truth);
        if (assertion && assertionIndex === -1) assertion.root = truth;
      }
      truth = outerTruth;
      frame = outer;
      if (outer && current) {
        outer.syntactic = Math.max(outer.syntactic, current.syntactic);
        outer.active = Math.max(outer.active, current.active);
        outer.declaration = Math.min(outer.declaration, current.declaration);
      }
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
    if (primitive(x)) {
      if (typeof x === 'number' && !Number.isFinite(x)) fail('Ожидалось конечное число');
      return fresh({ type: valueType(x), constant: x, fixed: meter.fits(x) ? { value: x, certain: true } : undefined });
    }
    const child = (v: unknown, suffix: string, binding = scope, raw = literal, assertionIndex?: number) =>
      check(v, path + suffix, depth + 1, binding, raw, expanded, false, x as object, suffix, assertionIndex);
    if (Array.isArray(x)) {
      const items: ExpressionInfo[] = [];
      for (let i = 0; i < x.length && nodes > 0 && work > 0; i++) items.push(child(x[i], '[' + i + ']', scope, literal, i));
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
    if (op === 'fromCodePoints' || op === 'concat' || op === 'slice') usesSequences = true;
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
      const access = !options.resolvePresence ? undefined : selected?.presencePath
        ? { ...selected.presencePath, selector: [selected.presencePath.selector, ...parts].join('.') }
        : { selector: value, binding: variable ?? scope.position };
      const projected = selected ? readPath(selected, parts, fail, guards, pathFacts, scope.presence, access)
        : readPath(source(value), [], fail, guards, pathFacts, scope.presence, access);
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
      return fresh({ ...info, type: kinds.length === 1 ? kinds[0] : 'dynamic', kinds, checked: kinds, excluded });
    }
    if (stateOps.has(op)) {
      if (!validPath(value) || !value.includes('.')) return invalid();
      if (options.validState) {
        observeSchema?.();
        if (!options.validState(value, scope.event, scope.position !== undefined, op, path)) {
          return fail('Неизвестное состояние ' + value, 'condition.path');
        }
      }
      if (!scope.inactive) collectPath(stateReadPath(op, value));
      return fresh({ type: 'boolean' });
    }
    if (historyOps.has(op)) {
      if (!validPath(value)) return invalid();
      if (op === 'old' || op === 'new') {
        const path = op + '.' + value;
        const access = options.resolvePresence ? { selector: path, binding: scope.position } : undefined;
        return readPath(source(path), [], fail, undefined, pathFacts, scope.presence, access);
      }
      for (const side of ['old', 'new']) project(source(side + '.' + value));
      return fresh({ type: 'boolean' });
    }
    if (op === 'let') {
      if (!Array.isArray(value) || value.length !== 3) return arity();
      if (!validName(value[0])) return invalid();
      const bound = child(value[1], '.let[1]', scope, false, 1);
      // Тело выполняется только после того, как вычислитель получил значение привязки.
      const local = bound.fixed && !bound.fixed.certain ? withFixed(bound, { ...bound.fixed, certain: true }) : bound;
      const vars = new Map(scope.vars).set(value[0], local);
      const body = child(value[2], '.let[2]', { ...scope, vars }, false, 2);
      return body.fixed?.certain && !bound.fixed?.certain ? withFixed(body, { ...body.fixed, certain: false }) : body;
    }
    if (op === 'define') {
      if (!Array.isArray(value) || value.length !== 2) return arity();
      const def: unknown = value[0];
      if (!record(def) || !['name', 'params', 'body'].every(key => Object.hasOwn(def, key)) || !Array.isArray(def.params) ||
          Object.keys(def).length !== 3) return fail('Ожидалось описание функции с name, params и body');
      const { name, body } = def;
      const definition = def;
      if (def.params.length > functionParameterLimit) {
        diagnostics.push({ ...limitIssue('parameters', functionParameterLimit, def.params.length, path + '.define[0].params'), path });
        return dynamic;
      }
      if (!validName(name)) return invalid();
      const params = bindingNames(def.params);
      if (!params) return invalid();
      const nested = { ...scope, functions: new Map(scope.functions) };
      const fn: LocalFunction = { declaration: frame?.id ?? 0, params, active: false, returns: dynamic, apply };
      nested.functions.set(name, fn);
      // Имена берём из места объявления. Схема arg и result зависит от
      // записи в месте вызова. Неиспользуемое тело проверяем в месте объявления.
      let initial: Scope | undefined;
      const preparedPaths = new Set<string>();
      const declarationTruth = truth;
      function prepare(caller: Scope) {
        initial = caller;
        // Предварительный обход проверяет тело, даже если вызов не состоится.
        const outerPaths = observedPaths;
        const outerTruth = truth;
        observedPaths = preparedPaths;
        truth = declarationTruth;
        suppressed++;
        try {
          fn.returns = fn.apply([], false, caller);
        } finally {
          suppressed--;
          observedPaths = outerPaths;
          truth = outerTruth;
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
          const presence = same ? nested.presence : nested.presence?.filter(fact => fact.binding);
          type = check(body, path + '.define[0].body', depth + 1,
            { ...nested, vars, unreachable, inactive, guards, presence, position, event }, false, expanded || repeat, false,
            definition, 'body', repeat ? undefined : 0);
        } while (fn.changed && diagnostics.length === before);
        fn.inputs = undefined;
        fn.active = false;
        return type;
      }
      if (!options.resolvePath || !options.variantPath) prepare(nested);
      if (diagnostics.length !== before) return dynamic;
      const result = child(value[1], '.define[1]', nested, false, 1);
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
        inputs.push(child(arg, '.call[' + i + ']', scope, false, i));
      }
      if (diagnostics.length !== before) return dynamic;
      if (frame) frame.declaration = Math.min(frame.declaration, fn.declaration);
      return withFixed(fn.apply(inputs, true, scope));
    }

    const parsed = operands(op, value, fail);
    if (!('args' in parsed)) return dynamic;
    const { args, unary, names } = parsed;
    const inputs: ExpressionInfo[] = [];
    let branches: TypeBranches | undefined, accumulator: ExpressionInfo | undefined, item: ExpressionInfo | undefined;
    let logical: Truth = op === 'and' ? true : op === 'or' ? false : unknown;
    for (let i = 0; i < args.length && nodes > 0 && work > 0; i++) {
      let binding = scope, index = i;
      if (i && (op === 'if' || op === 'implies' || op === 'and')) {
        const prior = op === 'and' ? inputs[i - 1] : inputs[0];
        const equal = op === 'and' || i === 1;
        const tests = equal && options.discriminatorPaths ? equalities(prior) : prior.test ? [prior.test] : [];
        // Равенство относится только к данной позиции. Сохранённое имя
        // события из внешнего let ничего не говорит о следующей операции.
        if (equal && scope.position && prior.test?.selector === 'event' && prior.test.binding === scope.position) {
          binding = { ...scope, event: prior.test.value };
          if (op === 'and') scope = binding;
        }
        if (tests.length && (scope.facts?.length ?? 0) + tests.length <= proofLimit) {
          binding = { ...binding, facts: [...scope.facts ?? [], ...tests.map(test => ({ ...test, equal }))] };
        }
        if (op === 'and' && options.discriminatorPaths) scope = binding;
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
        item = { ...element(inputs[0]), fixed: undefined, binding: {}, presencePath: undefined };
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
        binding = { ...binding, position: {}, event: undefined, guards: binding.guards?.filter(g => g.variable),
          presence: binding.presence?.filter(fact => fact.binding) };
      }
      const suffix = '.' + op + (unary ? '' : '[' + index + ']');
      if (op === 'if' && i > 0 && options.resolvePresence && !binding.inactive) {
        const facts = branchPresence(inputs[0].presenceTest, i === 1, true);
        if (!scope.position && options.additionalPresence) {
          observe();
          facts.push(...options.additionalPresence(args[0], i === 1));
        }
        if (facts.length) binding = { ...binding, presence: [...binding.presence ?? [], ...facts] };
      }
      const readPresence = op === 'exists' || op === 'absent';
      const implication = op === 'if' || op === 'implies';
      let input = check(args[i], path + suffix, depth + 1, binding, false, expanded, readPresence, x, suffix, index);
      while (visitor && accumulator && !suppressed && diagnostics.length === before &&
             visitor.advance(accumulator, input)) {
        input = check(args[i], path + suffix, depth + 1, binding, false, true, false, x, suffix);
      }
      inputs.push(op === 'if' && i > 0 && binding.inactive ? { ...input, inactivePath: true } : input);
      if (truth && implication && i === 0) {
        const value = input.fixed?.value;
        truth.test = typeof value === 'boolean' ? value : null;
      }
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
    const type = checkSignature(op, args, types, options, wrong, inputs, observeSchema);
    // Литералы и вычисленные значения локальных переменных известны
    // также при автономной проверке перед вычислением, без схемы TypeSpec.
    if (op === 'is' && (inputs[0].type !== 'dynamic' || options.resolvePath && !scope.unreachable)) {
      return fresh({ type, branches: typeBranches(args, inputs, scope.facts, resolve(options.resolvePath)) });
    }
    if (op === 'filter' && names && options.refineFilter && !scope.inactive && diagnostics.length === before) {
      observe();
      const source = options.refineFilter(element(inputs[0]), names[0], args[1], wrong);
      const predicate = inputs[1];
      return array(item ? refineElement(source, item, names[0], equalities(predicate),
        branchPresence(predicate.presenceTest, true), predicate.membership) : source);
    }
    let info = branches ? branchResult(branches, inputs, options.discriminatorPaths) : result(op, type, inputs, args, wrong, scope.presence);
    const condition = known(inputs[0]);
    if (op === 'if' && typeof condition === 'boolean') {
      info = selectedType(info, inputs[condition ? 1 : 2]);
    }
    if ((options.variantPath || options.discriminatorPaths) && (!scope.unreachable || scope.position)) {
      if (op === 'contains' && options.discriminatorPaths && own(args[1], 'path')) {
        const { presencePath: access, unchecked } = inputs[1];
        if (access && !unchecked) {
          const values = stringMembers(known(inputs[0]));
          if (values) info = { ...info, membership: { access, values } };
        }
      }
      if (op === 'eq') {
        const test = equality(args, inputs, scope.vars);
        if (scope.position && test?.selector === 'event' && test.binding === scope.position && options.validEvent) {
          observeSchema?.();
          if (!options.validEvent(test.value)) return fail('Неизвестное событие ' + test.value, 'condition.event');
        }
        info = fresh({ ...info, test });
      }
      if (op === 'and' && options.discriminatorPaths) {
        const tests: EqualityTest[] = [];
        for (const input of inputs) {
          const next = equalities(input);
          if (tests.length + next.length > proofLimit) break;
          tests.push(...next);
        }
        if (tests.length) info = { ...info, trueEqualities: tests };
      }
      if (op === 'if' && inputs[0].test?.selector) {
        info = { ...info, choice: { test: inputs[0].test, yes: inputs[1], no: inputs[2] } };
      }
    }
    if (visitor && !suppressed && !diagnostics.length) {
      info = visitor.operation({ op, expr: x, path, args, inputs, info, branches, accumulator, shifted: !!scope.position });
    }
    if (options.resolvePresence && !scope.inactive) {
      const test = presenceTest(op, args, inputs);
      if (test) info = { ...info, presenceTest: test };
    }
    if (frame && op !== 'at' && op !== 'get' && !inputs.includes(info)) fresh(info);
    const fixed = fixedResult(op, inputs, logical, meter);
    return withFixed(info, fixed);
  }
  const scope: Scope = { vars: new Map(), functions: new Map(), presence: options.initialPresence };
  const info = check(expr, '$', 0, scope, false, false, false, undefined, undefined, -1);
  const { type } = info;
  if (predicate && !diagnostics.length && (info.checked ?? [type]).some(t => !allowed('boolean', t))) {
    diagnostics.push(issue('condition.type', '$', 'Ожидалось логическое условие'));
  }
  if (assertion) assertion.checked = !diagnostics.length;
  measure?.(nodeThreshold - nodes, workThreshold - work, deepest, diagnostics);
  return { type, info, diagnostics, paths: [...paths], ...(usesSequences && { usesSequences }) };
}

export const conditionPaths = (expr: unknown) => inspect(expr).paths;
export const validateExpression = (expr: unknown, options?: ExpressionOptions) => inspect(expr, options).diagnostics;
export const validateCondition = (expr: unknown, options?: ExpressionOptions) => inspect(expr, options, true).diagnostics;
export const expressionType = (expr: unknown, options?: ExpressionOptions) => inspect(expr, options).type;
