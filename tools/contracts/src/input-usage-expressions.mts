import { bindingNames, historyOps, operands, operation, stateOps, temporalOps } from './expression-operators.mjs';
import { primitive, record, roots, validName, validPath } from './expression-values.mjs';

export type Use = 'access' | 'value' | 'dynamic';
export interface ExpressionBound {
  kind: 'expression-work' | 'expression-depth' | 'operation-work' | 'expression-origins' | 'projection-depth';
  maximum?: number;
}
export interface Reference {
  parts: readonly string[];
  expressionPath: string;
  shifted?: boolean;
}

type Incomplete = (...issue: ['expression'] | ['limit', ExpressionBound]) => void;

interface Value {
  refs?: Reference[];
  items?: Value[];
  element?: Value;
  constant?: unknown;
}

interface LocalFunction {
  names: string[];
  body: unknown;
  path: string;
  scope: Scope;
  active?: boolean;
}

interface Scope {
  vars: ReadonlyMap<string, Value>;
  functions: ReadonlyMap<string, LocalFunction>;
  shifted?: boolean;
}

const empty: Value = {};
const contexts = new Set(['arg', 'self', 'steps', 'history']);
const contentFree = new Set(['exists', 'absent', 'isNull', 'is', 'isAssignable', 'count']);
const identity = new Set(['sameInstance', 'sameVersion', 'sameOrigin']);

/** Переносит происхождение через привязки. Одно чтение объекта для let
 *  или выбора поля не означает потребления всех его свойств. */
export function expressionReferences(expression: unknown, base: string,
    note: (ref: Reference, use: Use) => void, incomplete: Incomplete,
    spend: () => boolean, result: Use | 'element' = 'value',
    state?: (protocol: string, path: string, mayBeSnapshot?: boolean) => void) {
  const maxWork = 8192, maxDepth = 64, maxOrigins = 32;
  const observed = new Map<string, number>();
  let remaining = maxWork, halted = false;
  function emit(ref: Reference, use: Use) {
    const key = Number(!!ref.shifted) + ':' + ref.parts.join('.');
    const strength = use === 'access' ? 0 : use === 'dynamic' ? 1 : 2;
    if ((observed.get(key) ?? -1) >= strength) return;
    observed.set(key, strength);
    note(ref, use);
  }

  function step(depth: number) {
    if (halted) return false;
    const bound: ExpressionBound | undefined = --remaining < 0 ? { kind: 'expression-work', maximum: maxWork }
      : depth > maxDepth ? { kind: 'expression-depth', maximum: maxDepth }
        : !spend() ? { kind: 'operation-work' } : undefined;
    if (!bound) return true;
    halted = true;
    incomplete('limit', bound);
    return false;
  }

  function select(value: Value, fields: readonly string[], path: string): Value {
    if (!fields.length) return value;
    if (value.refs) {
      const refs = value.refs.map(ref => ({ ...ref, parts: [...ref.parts, ...fields], expressionPath: path }));
      return { refs };
    }
    const [field, ...rest] = fields;
    const item = value.items?.[Number(field)] ?? value.element;
    return item ? select(item, rest, path) : empty;
  }

  function element(value: Value, path: string): Value {
    if (value.element) return value.element;
    if (value.items) return join(value.items);
    return select(value, ['*'], path);
  }

  function consume(value: Value, use: Use, depth = 0) {
    if (!value.refs && !value.items && !value.element) return;
    if (!step(depth)) return;
    for (const ref of value.refs ?? []) emit(ref, use);
    if (value.element) consume(value.element, use, depth + 1);
    for (const item of value.items ?? []) {
      if (halted) break;
      consume(item, use, depth + 1);
    }
  }

  function join(values: Value[]): Value {
    const paths: Reference[] = [];
    const pending = [...values];
    while (pending.length && step(0)) {
      const value = pending.pop()!;
      for (const ref of value.refs ?? []) paths.push(ref);
      if (paths.length > maxOrigins) { incomplete('limit', { kind: 'expression-origins', maximum: maxOrigins }); break; }
      if (value.element) pending.push(value.element);
      for (const item of value.items ?? []) pending.push(item);
    }
    // После потери формы не продолжаем добавлять селекторы к этим адресам.
    if (values.some(value => value.items || value.element) || paths.length > maxOrigins) {
      for (const ref of paths) emit(ref, 'dynamic');
      return empty;
    }
    return paths.length ? { refs: paths } : empty;
  }

  function invalid(): Value {
    incomplete('expression');
    return empty;
  }

  function visit(node: unknown, path: string, depth: number, scope: Scope): Value {
    if (!step(depth)) return empty;
    const child = (expr: unknown, suffix: string, binding = scope) => visit(expr, path + suffix, depth + 1, binding);
    if (primitive(node)) return { constant: node };
    if (Array.isArray(node)) {
      const items: Value[] = [];
      for (let i = 0; i < node.length && !halted; i++) items.push(child(node[i], '[' + i + ']'));
      return { items };
    }
    if (!record(node)) return invalid();
    const keys = Object.keys(node);
    if (keys.length !== 1) return invalid();
    const [op] = keys, value = node[op];
    if (op === 'literal') return primitive(value) ? { constant: value } : empty;
    if (op === 'path') {
      if (!validPath(value)) return invalid();
      const [root, ...fields] = value.split('.');
      if (fields.length > maxDepth) { incomplete('limit', { kind: 'projection-depth', maximum: maxDepth }); return empty; }
      const local = scope.vars.get(root);
      if (!local && !roots.has(root)) return invalid();
      if (!local && fields.length && (root === 'state' || root === 'old' || root === 'new') && !scope.shifted) {
        state?.(fields.join('.'), path, root !== 'state' && fields[0] === 'data');
      }
      const resolved = local ? select(local, fields, path) : contexts.has(root)
        ? { refs: [{ parts: [root, ...fields], expressionPath: path, shifted: scope.shifted }] } : empty;
      for (const ref of resolved.refs ?? []) emit(ref, 'access');
      return resolved;
    }
    if (stateOps.has(op) || historyOps.has(op)) {
      if (validPath(value) && !scope.shifted) {
        const protocol = stateOps.has(op) ? value.slice(0, value.lastIndexOf('.')) : value;
        if (protocol) state?.(protocol, path, historyOps.has(op) && (value === 'data' || value.startsWith('data.')));
      }
      return empty;
    }
    if (op === 'let') {
      if (!Array.isArray(value) || value.length !== 3 || !validName(value[0])) return invalid();
      const vars = new Map(scope.vars).set(value[0], child(value[1], '.let[1]'));
      return child(value[2], '.let[2]', { ...scope, vars });
    }
    if (op === 'define') {
      if (!Array.isArray(value) || value.length !== 2 || !record(value[0])) return invalid();
      const { name, params, body } = value[0];
      if (!validName(name) || !Array.isArray(params) || params.length > 64 || !Object.hasOwn(value[0], 'body')) return invalid();
      const names = bindingNames(params);
      if (!names) return invalid();
      const functions = new Map(scope.functions), nested = { ...scope, functions };
      functions.set(name, { names, body, path: path + '.define[0].body', scope: nested });
      return child(value[1], '.define[1]', nested);
    }
    if (op === 'call') {
      if (!Array.isArray(value) || typeof value[0] !== 'string') return invalid();
      const fn = scope.functions.get(value[0]);
      if (!fn || value.length !== fn.names.length + 1) return invalid();
      const vars = new Map(fn.scope.vars);
      fn.names.forEach((name, i) => vars.set(name, child(value[i + 1], '.call[' + (i + 1) + ']')));
      if (fn.active) return invalid();
      fn.active = true;
      const answer = visit(fn.body, fn.path, depth + 1, { ...fn.scope, vars, shifted: scope.shifted });
      fn.active = false;
      return answer;
    }

    if (!operation(op)) return invalid();
    const parsed = operands(op, value, () => { invalid(); return { type: 'dynamic' }; });
    if (!('args' in parsed)) return empty;
    const { args, unary, names } = parsed;
    const values: Value[] = [];
    for (let i = 0; i < args.length && !halted; i++) {
      let binding = scope, position = i;
      if (temporalOps.has(op)) binding = { ...scope, shifted: true };
      if (names && i === args.length - 1 && Array.isArray(value)) {
        position = value.length - 1;
        const vars = new Map(scope.vars).set(names[0], element(values[0], path + '.' + op));
        if (names.length === 2) {
          // Значение аккумулятора меняется. Начальное значение может быть
          // передано через него целиком, поэтому не уточняем его селекторы.
          consume(values[1], 'dynamic');
          vars.set(names[1], empty);
        }
        binding = { ...binding, vars };
      }
      const suffix = '.' + op + (unary ? '' : '[' + position + ']');
      values.push(child(args[i], suffix, binding));
    }
    if (halted) return empty;
    const [source, second, last] = values;
    if (op === 'if') {
      consume(source, 'value');
      return join([second, last]);
    }
    if (op === 'get' || op === 'at') {
      consume(second, 'value');
      const key = second.constant;
      if (op === 'get' ? validPath(key) && !key.includes('.')
        : typeof key === 'number' && Number.isInteger(key) && key >= 0 && key < 0xffffffff) {
        const projected = select(source, [String(key)], path + '.' + op);
        consume(projected, 'access');
        return projected;
      }
      consume(source, 'dynamic');
      return empty;
    }
    if (op === 'map' || op === 'flatMap') return { element: op === 'map' ? second : element(second, path + '.flatMap') };
    if (op === 'forAll' || op === 'anyOf' || op === 'noneOf' || op === 'uniqueBy') {
      consume(second, 'value');
      return empty;
    }
    if (op === 'filter' || op === 'sortBy' || op === 'slice') {
      for (const operand of values.slice(1)) consume(operand, 'value');
      return { element: element(source, path + '.' + op) };
    }
    for (const operand of values) consume(operand, contentFree.has(op) ? 'access' : identity.has(op) ? 'dynamic' : 'value');
    return empty;
  }

  const value = visit(expression, base, 0, { vars: new Map(), functions: new Map() });
  consume(result === 'element' ? element(value, base) : value, result === 'element' ? 'value' : result);
}
