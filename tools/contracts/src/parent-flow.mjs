import { collectionExpr, repeating } from './iterations.mjs';
import { validPath } from './expression-values.mjs';

export const parentFlow = kind => kind === 'inputFlow' || kind === 'returnFlow';
export const parameterName = id => id.split('::parameters.').at(-1);
export const projection = options => options?.field ? '.' + options.field : '';

export function inputElements(rule, call) {
  const [source, , target, options] = rule.args;
  const { forEach, parameter } = call.args[2] ?? {};
  return options?.each === true || parameter === target &&
    collectionExpr(forEach)?.path === 'arg.' + parameterName(source) + projection(options);
}

function projectedType(type, field, types, properties) {
  if (field === undefined) return type;
  if (!validPath(field)) return;
  const path = field.split('.');
  if (path.length > 64) return;
  for (const name of path) {
    const def = types.get(type);
    if (def?.kind === 'Record') type = def.element;
    else if (def?.kind === 'Array' || def?.kind === 'Tuple') {
      if (!/^(0|[1-9]\d*)$/.test(name) || Number(name) >= 0xffffffff) return;
      type = def.elements?.[name] ?? def.element;
    } else type = properties(type).get(name)?.type;
    if (!type) return;
  }
  return type;
}

export function checkParentFlow(rule, { ops, lookup, types, properties, accepts, report, link }) {
  const { kind, owner, args } = rule;
  const [a, b, c, options = {}] = args;
  const input = kind === 'inputFlow', name = input ? b : a;
  const call = lookup(name);
  const parent = ops.get(owner), child = call && ops.get(call.args[1]);
  const fail = (code, message) => report(rule, 'flow.' + code, message);
  if (!parent || !child) return fail('site', 'Неизвестный шаг ' + name);
  const parameter = (op, key) => op.parameters.find(p => op.id + '::parameters.' + p.name === key);
  let provided, expected, each = false;
  if (input) {
    const source = parameter(parent, a), target = parameter(child, c);
    if (!source || !target) return fail('parameter', 'Проверьте параметры родителя и шага ' + name);
    provided = source.type;
    expected = target.type;
    each = inputElements(rule, call);
    if (options.each !== undefined && typeof options.each !== 'boolean') {
      return fail('index', 'В each нужно логическое значение');
    }
    if (each && (options.each === false || !repeating(call.args[2]))) {
      return fail('index', 'Нужен повторный вызов с передачей элементов');
    }
  } else {
    if (!child.returns.includes(b) || !parent.returns.includes(c) || b === 'void' || c === 'void') {
      return fail('result', 'Проверьте исходы родителя и шага ' + name);
    }
    const { index } = options, repeat = call.args[2] ?? {};
    if (index === undefined ? repeating(repeat)
      : !Number.isSafeInteger(index) || index < 0 || index >= 0xffffffff ||
        (repeat.forEach === undefined && index >= (repeat.count ?? 1))) {
      return fail('index', 'Укажите допустимый номер вызова ' + name + ' с нуля');
    }
    provided = b;
    expected = c;
  }
  const field = options.field;
  provided = projectedType(provided, field, types, properties);
  if (!provided) return fail('field', 'Неизвестный путь ' + field);
  if (each) {
    const array = types.get(provided);
    if (array?.kind !== 'Array') return fail('type', 'Для each нужен массив');
    provided = array.element;
  }
  if (!accepts(expected, provided)) return fail('type', 'Нельзя передать ' + provided + ' в ' + expected);
  link(name, input
    ? { origin: a, target: c, producer: owner, consumer: child.id, field, each }
    : { origin: child.id + '::result:' + b, target: owner + '::result:' + c, producer: child.id,
      consumer: owner, field, result: b, index: options.index ?? 0 });
}
