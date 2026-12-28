import { issue, primitive, record, roots, validName, validPath, valueType } from './expression-values.mjs';
import { checkSignature, historyOps, operands, orderOps, stateOps, temporalOps } from './expression-operators.mjs';
import { array, common, dynamic, typeResolver } from './expression-types.mjs';

export function inspect(expr, options = {}, predicate = false) {
  const diagnostics = [], paths = new Set();
  const { project, element, result } = typeResolver(options.resolvePath, paths);
  let nodes = 2048, work = 100000;
  function check(x, path, depth, scope, literal = false, expanded = false) {
    const fail = (message, code = 'condition.shape') => {
      diagnostics.push(issue(code, path, message));
      return dynamic;
    };
    if (!expanded && --nodes <= 0 || --work <= 0 || depth > 64) {
      return fail('Превышен размер или глубина условия', 'condition.limit');
    }
    if (primitive(x)) {
      if (typeof x === 'number' && !Number.isFinite(x)) fail('Ожидалось конечное число');
      return { type: valueType(x), constant: x };
    }
    const child = (v, suffix, binding = scope, raw = literal) =>
      check(v, path + suffix, depth + 1, binding, raw, expanded);
    if (Array.isArray(x)) {
      const items = [];
      for (let i = 0; i < x.length && nodes > 0 && work > 0; i++) items.push(child(x[i], '[' + i + ']'));
      return array(common(items), items);
    }
    if (!record(x)) return fail('Ожидалось выражение JSON');
    const keys = Object.keys(x);
    if (literal) {
      const fields = new Map();
      for (const key of keys) {
        if (nodes <= 0 || work <= 0) break;
        fields.set(key, child(x[key], '.' + key));
      }
      return { type: 'object', fields };
    }
    if (keys.length !== 1) return fail('Ожидался один оператор');
    const [op] = keys, value = x[op];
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
      if (scope.vars.has(root)) return project(scope.vars.get(root), parts, fail);
      return roots.has(root) ? project({ path: value }) : invalid();
    }
    if (stateOps.has(op)) {
      if (!validPath(value) || !value.includes('.')) return invalid();
      if (options.validState && !options.validState(value)) return fail('Неизвестное состояние ' + value, 'condition.path');
      paths.add('state.' + value.slice(0, value.lastIndexOf('.')));
      return { type: 'boolean' };
    }
    if (historyOps.has(op)) {
      if (!validPath(value)) return invalid();
      if (op === 'old' || op === 'new') return project({ path: op + '.' + value });
      for (const side of ['old', 'new']) project({ path: side + '.' + value });
      return { type: 'boolean' };
    }
    if (op === 'let') {
      if (!Array.isArray(value) || value.length !== 3) return arity();
      if (!validName(value[0])) return invalid();
      const vars = new Map(scope.vars).set(value[0], child(value[1], '.let[1]'));
      return child(value[2], '.let[2]', { ...scope, vars });
    }
    if (op === 'define') {
      if (!Array.isArray(value) || value.length !== 2) return arity();
      const def = value[0];
      if (!record(def) || !['name', 'params', 'body'].every(key => Object.hasOwn(def, key)) || !Array.isArray(def.params) ||
          Object.keys(def).length !== 3) return fail('Ожидалось описание функции с name, params и body');
      const { name, params, body } = def;
      if (params.length > 64) return fail('Слишком много параметров функции', 'condition.limit');
      if (!validName(name) || !params.every(validName) || new Set(params).size !== params.length) return invalid();
      const nested = { ...scope, functions: new Map(scope.functions) };
      const fn = { params, active: false, returns: dynamic };
      nested.functions.set(name, fn);
      // Сначала проверяем даже неиспользуемое тело. При вызове уточняем
      // параметры по аргументам. Рекурсивное ребро статически не разворачиваем.
      fn.apply = (inputs, repeat) => {
        if (fn.active || repeat && !params.length) return fn.returns;
        fn.active = true;
        const vars = new Map(scope.vars);
        params.forEach((key, i) => vars.set(key, inputs[i] ?? dynamic));
        const type = check(body, path + '.define[0].body', depth + 1, { ...nested, vars }, false, expanded || repeat);
        fn.active = false;
        return type;
      };
      fn.returns = fn.apply([], false);
      if (diagnostics.length) return dynamic;
      return child(value[1], '.define[1]', nested);
    }
    if (op === 'call') {
      if (!Array.isArray(value) || !value.length) return arity();
      const fn = scope.functions.get(value[0]);
      if (!fn) return fail('Неизвестная функция', 'condition.operator');
      if (value.length !== fn.params.length + 1) return arity();
      const inputs = value.slice(1).map((arg, i) => child(arg, '.call[' + (i + 1) + ']'));
      return diagnostics.length ? dynamic : fn.apply(inputs, true);
    }

    const parsed = operands(op, value, fail);
    if (!parsed.args) return dynamic;
    const { args, unary, names } = parsed;
    const inputs = [];
    for (let i = 0; i < args.length && nodes > 0 && work > 0; i++) {
      let binding = scope, index = i;
      if (names && i === args.length - 1) {
        const vars = new Map(scope.vars).set(names[0], element(inputs[0]));
        if (names.length === 2) vars.set(names[1], inputs[1]);
        binding = { ...scope, vars };
        index = value.length - 1;
      }
      inputs.push(child(args[i], '.' + op + (unary ? '' : '[' + index + ']'), binding));
    }
    if (inputs.length !== args.length || diagnostics.length) return dynamic;
    const wrong = (message, code = 'condition.type') => fail(message, code);
    const type = checkSignature(op, args, inputs.map(info => info.type), options, wrong);
    return result(op, type, inputs, args, wrong);
  }
  const info = check(expr, '$', 0, { vars: new Map(), functions: new Map() });
  const { type } = info;
  if (predicate && !diagnostics.length && type !== 'boolean' && type !== 'dynamic') {
    diagnostics.push(issue('condition.type', '$', 'Ожидалось логическое условие'));
  }
  return { type, info, diagnostics, paths: [...paths] };
}

export const conditionPaths = expr => inspect(expr).paths;
export const validateExpression = (expr, options) => inspect(expr, options).diagnostics;
export const validateCondition = (expr, options) => inspect(expr, options, true).diagnostics;
export const expressionType = (expr, options) => inspect(expr, options).type;
