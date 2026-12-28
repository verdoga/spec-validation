import { checkCall, pairedProducer } from './trace-iterations.mjs';
import { predicate } from './coverage.mjs';
import { checkAtomic } from './trace-snapshots.mjs';
import { checkInput, checkReturn } from './trace-parent-flow.mjs';
import { suppliedReference } from './trace-references.mjs';

// Метка доступна только при повторе в памяти. Синтаксис @call и @flow
// остаётся прежним, включая запрет count: 0 и контроль привязки шага.
export const replayChange = Symbol('spec-validation.mutation');

function consume(call, rule, consumed, stop) {
  const [name] = rule.args;
  const resource = name.startsWith('"');
  const { signature } = call;
  if (!signature.resources) {
    const fields = signature.resources = new Map();
    for (const p of call.op.parameters) fields.set(call.op.id + '::parameters.' + p.name, p);
    for (const p of signature.required) fields.set(p.type, fields.has(p.type) ? null : p);
  }
  const field = signature.resources.get(name);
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

function checkFlow(rule, call, hit, stop, index) {
  const [source, type, target, param] = rule.args;
  const name = param.split('::parameters.').at(-1);
  const derive = rule.kind === 'derive';
  const options = rule.args[derive ? 5 : 4];
  const suffix = options?.field ? '.' + options.field : '';
  const site = call.sites.get(source);
  const origins = site.outcomes.get(type) ?? [];
  const replacement = rule[replayChange] === 'replaceSource';
  const available = c => c && c.type === type && (!options?.field ||
    !index.project({ type, value: c.result, origin: c.step.alias }, options.field.split('.')).error);
  const earliest = replacement && origins.find(available);
  for (const consumer of call.sites.get(target).all) {
    const actual = suppliedReference(consumer, name);
    const receiver = derive ? call.aliases.get(actual) : consumer;
    const mapper = derive && receiver && call.sites.get(receiver.step.site);
    const expectedMapper = mapper && pairedProducer(mapper, consumer, call.sites);
    // При отборе по исходу на шаге преобразования его номер уже
    // относится к отфильтрованной последовательности источников.
    const direct = call.sites.get(target).rule.args[2];
    let expected = pairedProducer(site, consumer, call.sites);
    if (mapper && !(direct?.after === source && direct.on !== undefined)) {
      const viaSource = pairedProducer(site, receiver, call.sites);
      if (viaSource !== undefined) expected = viaSource;
    }
    if (replacement) {
      // Для мутации альтернативный источник должен быть доступен
      // к моменту передачи. В @derive это сам преобразователь.
      const alternative = expected === undefined ? earliest : available(expected) && expected;
      if (!alternative || !receiver || alternative.context.index >= receiver.context.index) continue;
    }
    const input = derive && receiver?.signature.required[0];
    const ref = derive ? receiver && suppliedReference(receiver, input?.name) : actual;
    const producer = ref && call.aliases.get(ref.split('.', 1)[0]);
    const matches = producer && producer.step.site === source && producer.type === type &&
      (expected === undefined || producer === expected) && ref === producer.step.alias + suffix &&
      producer.context.index < receiver.context.index && (!derive ||
        (receiver.op.id === rule.args[4] && receiver.step.site !== source && receiver.step.site !== target &&
          receiver.context.index < consumer.context.index && (expectedMapper === undefined || receiver === expectedMapper)));
    if (!matches) stop('FLOW_ORIGIN', 'Неверный источник аргумента ' + param + ' для ' + target, consumer.step, rule);
    if (!consumer.flowRules.has(name)) consumer.flowRules.set(name, []);
    consumer.flowRules.get(name).push(rule.id);
    hit('flows', rule.id);
  }
}

export function verifyRelations({ call, previous, consumed, test, hit, stop, index, emptyIterations }) {
  for (const rule of call.rules) {
    if (['requires', 'ensures', 'invariant', 'transition'].includes(rule.kind)) continue;
    if (rule.kind === 'returnFlow' && call.type !== rule.args[2]) continue;
    const enabled = predicate(rule) === undefined || test(rule, call);
    if (rule.kind === 'call') {
      checkCall(rule, call, enabled, hit, stop, emptyIterations, rule[replayChange]);
      continue;
    }
    if (!enabled) continue;
    const [target] = rule.args;
    switch (rule.kind) {
      case 'inputFlow': checkInput(rule, call, hit, stop, index, rule[replayChange] === 'replaceSource'); break;
      case 'returnFlow': checkReturn(rule, call, hit, stop, index, rule[replayChange] === 'replaceSource'); break;
      case 'flow': case 'derive': checkFlow(rule, call, hit, stop, index); break;
      case 'atomic': checkAtomic(call, rule, index, stop); break;
      case 'consumes': consume(call, rule, consumed, stop); break;
      case 'forbids': {
        const denied = call.byOperation?.get(target);
        if (denied) stop('CALL_FORBIDDEN', 'Запрещён вызов ' + target, denied.step, rule);
        break;
      }
      case 'finally':
        if (!call.byOperation?.has(target)) {
          stop('FINALLY_MISSING', 'Пропущено обязательное завершение ' + target, call.step, rule);
        }
        break;
      case 'waitsFor':
        if (!previous.has(target)) {
          stop('WAIT_REQUIRED', 'Нет предшествующего вызова ' + target, call.step, rule);
        }
        break;
    }
  }
}
