import { isDeepStrictEqual as equal } from 'node:util';
import { predicate } from './coverage.mjs';

// Метка доступна только при повторе в памяти. Синтаксис @call и @flow
// остаётся прежним, включая запрет count: 0 и контроль привязки шага.
export const replayChange = Symbol('spec-validation.mutation');

function consume(call, rule, consumed, stop) {
  const [name] = rule.args;
  const resource = name.startsWith('"');
  const candidates = call.op.parameters.filter(p =>
    name === call.op.id + '::parameters.' + p.name || (!p.optional && p.type === name));
  const field = candidates.length === 1 ? candidates[0] : null;
  const record = field && call.context.metadata['arg.' + field.name];
  const value = field && call.context.arg[field.name];
  if (!resource && (!record || (value === undefined && !record.origin))) {
    stop('CONDITION_UNKNOWN', 'Не определён идентификатор ресурса ' + name, call.step, rule);
  }
  const key = resource ? name : JSON.stringify([field.type, value === undefined
    ? ['ref', record.origin] : ['value', value]]);
  if (consumed.has(key)) stop('RESOURCE_REUSED', 'Повторное потребление ' + name, call.step, rule);
  consumed.add(key);
}

function checkCall(rule, call, enabled, hit, stop, emptyIterations) {
  const [site, , options = {}] = rule.args;
  const instances = call.children.filter(c => c.step.site === site);
  const predecessor = call.children.filter(c => c.step.site === options.after);
  if (options.after) enabled &&= predecessor.some(c => !options.on || c.type === options.on);
  if (!enabled) {
    if (instances.length) stop('CALL_FORBIDDEN', 'Условие вызова не выполнено ' + site, instances[0].step, rule);
    return;
  }
  let items, parameter;
  if (options.forEach !== undefined) {
    items = options.forEach.split('.').reduce((value, field) =>
      value && Object.hasOwn(value, field) ? value[field] : undefined, call.context);
    if (!Array.isArray(items)) {
      stop('CONDITION_UNKNOWN', 'Нет наблюдаемого массива ' + options.forEach, call.step, rule);
    }
    parameter = options.parameter.split('::parameters.').at(-1);
  }
  const change = rule[replayChange];
  if (change === 'removeCall' && instances.length) {
    stop('CALL_FORBIDDEN', 'Шаг исключён из выполнения ' + site, instances[0].step, rule);
  }
  const count = change === 'removeCall' ? 0
    : (items?.length ?? options.count ?? 1) + (change === 'changeCount' ? 1 : 0);
  if (instances.length !== count) stop('CALL_COUNT',
    'Шаг ' + site + ' ожидался ' + count + ' раз, встретился ' + instances.length, call.step, rule);
  if (items?.length === 0) emptyIterations.add(rule.id);
  for (const [i, step] of instances.entries()) {
    if (items) {
      if (!Object.hasOwn(step.context.arg, parameter)) {
        stop('CALL_ELEMENT', 'Не передан параметр ' + parameter, step.step, rule);
      }
      const value = step.context.arg[parameter];
      if (value === undefined) stop('CONDITION_UNKNOWN', 'Нет значения ' + parameter, step.step, rule);
      if (!equal(value, items[i])) {
        stop('CALL_ELEMENT', 'Шаг ' + site + ' ожидает ' + options.forEach + '[' + i + ']', step.step, rule);
      }
    }
    const reverse = change === 'reverseOrder';
    if (options.after && !predecessor.some(c => (!options.on || c.type === options.on)
        && (reverse ? c.context.index > step.context.index : c.context.index < step.context.index))) {
      const direction = reverse ? [site, options.after] : [options.after, site];
      stop('CALL_ORDER', 'Нарушена зависимость ' + direction.join(' → '), step.step, rule);
    }
    hit('calls', rule.id);
  }
}

function checkFlow(rule, call, hit, stop, index) {
  const [source, type, target, param] = rule.args;
  const name = param.split('::parameters.').at(-1);
  const derive = rule.kind === 'derive';
  const options = rule.args[derive ? 5 : 4];
  const suffix = options?.field ? '.' + options.field : '';
  const origins = call.children.filter(c => c.step.site === source && c.type === type);
  for (const consumer of call.children.filter(c => c.step.site === target)) {
    const actual = consumer.step.parameters.find(p => p.name === name)?.ref;
    if (rule[replayChange] === 'replaceSource') {
      // Нельзя перепутать два источника, если второй ещё не доступен в
      // этой группе вызовов. Для @derive граница — сам преобразователь.
      const receiver = derive ? call.children.find(c => c.step.alias === actual) : consumer;
      if (!receiver || !origins.some(p => p.context.index < receiver.context.index &&
          (!options?.field || !index.project({ type, value: p.result, origin: p.step.alias },
            options.field.split('.')).error))) continue;
    }
    const matches = origins.some(producer => {
      if (producer.context.index >= consumer.context.index) return false;
      const ref = producer.step.alias + suffix;
      if (!derive) return actual === ref;
      return call.children.some(via => via.op.id === rule.args[4] && via.step.alias === actual
        && via.context.index > producer.context.index && via.context.index < consumer.context.index
        && via.op.parameters.some(p => !p.optional && via.step.parameters.some(a => a.name === p.name && a.ref === ref)));
    });
    if (!matches) stop('FLOW_ORIGIN', 'Неверный источник аргумента ' + param + ' для ' + target, consumer.step, rule);
    if (!consumer.flowRules.has(name)) consumer.flowRules.set(name, []);
    consumer.flowRules.get(name).push(rule.id);
    hit('flows', rule.id);
  }
}

export function verifyRelations({ call, calls, consumed, test, hit, stop, index, emptyIterations }) {
  for (const rule of call.rules) {
    if (['requires', 'ensures', 'invariant', 'transition'].includes(rule.kind)) continue;
    const enabled = predicate(rule) === undefined || test(rule, call);
    if (rule.kind === 'call') {
      checkCall(rule, call, enabled, hit, stop, emptyIterations);
      continue;
    }
    if (!enabled) continue;
    const [target] = rule.args;
    switch (rule.kind) {
      case 'flow': case 'derive': checkFlow(rule, call, hit, stop, index); break;
      case 'consumes': consume(call, rule, consumed, stop); break;
      case 'forbids': {
        const denied = call.children.find(c => c.op.id === target);
        if (denied) stop('CALL_FORBIDDEN', 'Запрещён вызов ' + target, denied.step, rule);
        break;
      }
      case 'finally':
        if (!call.children.some(c => c.op.id === target)) {
          stop('FINALLY_MISSING', 'Пропущено обязательное завершение ' + target, call.step, rule);
        }
        break;
      case 'waitsFor':
        if (!calls.some(c => c.op.id === target && c.context.index < call.context.index)) {
          stop('WAIT_REQUIRED', 'Нет предшествующего вызова ' + target, call.step, rule);
        }
        break;
    }
  }
}
