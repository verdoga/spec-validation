import { activeCall, checkCall, pairedProducer } from './trace-iterations.mjs';
import { checkSequences } from './trace-sequence.mjs';
import { predicate } from './coverage.mjs';
import { budget, unknown } from './expression-values.mjs';
import { checkAtomic } from './trace-snapshots.mjs';
import { checkInput, checkReturn } from './trace-parent-flow.mjs';
import { argumentPort, confirmArgumentFlow, suppliedReference } from './trace-references.mjs';
import { destinationTypes, parameterName, projection } from './parent-flow.mjs';
import { acceptsOutcome, matchesOutcome } from './call-outcomes.mjs';
import { acceptsFlowOutcomes, flowOutcomes, flowSelector } from './flow-outcomes.mjs';
import type { CallOptions } from './iterations.mjs';
import type { Parameter, Rule } from './model.mjs';
import type { MutationKind } from './mutation-operators.mjs';
import type { Call, Hit, Stop, TestRule } from './scenario-model.mjs';
import type { TypeIndex } from './trace-types.mjs';

// Метка доступна только при повторе в памяти. Синтаксис @call и @flow
// остаётся прежним, включая запрет count: 0 и контроль привязки шага.
export const replayChange = Symbol('spec-validation.mutation');
type ReplayRule = Rule & { [replayChange]?: MutationKind };

interface Relations {
  call: Call;
  resource?: (rule: Rule, call: Call) => void;
  previous: ReadonlySet<string>;
  consumed: Set<string>;
  test: TestRule;
  hit: Hit;
  stop: Stop;
  index: TypeIndex;
  emptyIterations: Set<string>;
  recovery: (call: Call, rule: Rule) => void;
}

function consume(call: Call, rule: Rule, consumed: Set<string>, stop: Stop) {
  const name: string = rule.args[0];
  const { signature } = call;
  if (!signature.resources) {
    const fields = signature.resources = new Map<string, Parameter | null>();
    for (const p of call.op.parameters) fields.set(call.op.id + '::parameters.' + p.name, p);
    for (const p of signature.required) fields.set(p.type, fields.has(p.type) ? null : p);
  }
  let key = name;
  if (!name.startsWith('"')) {
    const field = signature.resources.get(name);
    const record = field && call.context.metadata['arg.' + field.name];
    const value = field && call.context.arg[field.name];
    if (!field || !record || (value === undefined && !record.origin)) {
      stop('CONDITION_UNKNOWN', 'Не определён идентификатор ресурса ' + name, call.step, rule);
    }
    const token = value === undefined ? record.origin : budget().key(value);
    if (token === unknown) stop('CONDITION_UNKNOWN', 'Превышен бюджет сравнения ресурса ' + name, call.step, rule);
    key = JSON.stringify([field.type, value === undefined ? 'ref' : 'value', token]);
  }
  if (consumed.has(key)) stop('RESOURCE_REUSED', 'Повторное потребление ' + name, call.step, rule);
  consumed.add(key);
}

function checkFlow(rule: ReplayRule, call: Call, hit: Hit, stop: Stop, index: TypeIndex) {
  const [source, type, target, param]: string[] = rule.args;
  const name = parameterName(param);
  const derive = rule.kind === 'derive';
  const options: { field?: string; targetField?: string } | undefined = rule.args[derive ? 5 : 4];
  const targetField = derive ? undefined : options?.targetField;
  const suffix = projection(options);
  const sites = call.sites!, site = sites.get(source)!, destination = sites.get(target)!;
  const first = destination.all[0];
  if (!first) return;
  const invalid = (consumer: Call) =>
    stop('FLOW_ORIGIN', 'Неверный источник аргумента ' + param + ' для ' + target, consumer.step, rule);
  const selection = flowOutcomes(index, rule, site.all[0]?.signature.outcomes);
  if (!selection) return invalid(first);
  const { grouped, outcomes } = selection;
  const direct: CallOptions | undefined = destination.rule.args[2];
  const directOn = flowSelector(source, destination.rule);
  if (!derive) {
    if (site === destination) return invalid(first);
    const expected = first.op.parameters.find(parameter => first.op.id + '::parameters.' + parameter.name === param);
    const provided = index.flowTypes(type, options?.field);
    const targets = expected && destinationTypes(index.targetTypes, expected.type, targetField);
    if (!targets?.length || !provided?.every(id => targets.every(type => index.accepts(type, id))) ||
        !acceptsFlowOutcomes(directOn, outcomes)) return invalid(first);
  }
  const selected = (outcome?: string): outcome is string => outcome !== undefined && outcomes.has(outcome);
  const outside = grouped && site.all.length > 0 && !site.outcomes.has(undefined) &&
    ![...outcomes].some(outcome => site.outcomes.has(outcome));
  const replacement = rule[replayChange] === 'replaceSource';
  const fields = typeof options?.field === 'string' && options.field ? options.field.split('.') : undefined;
  const available = (c: Call | null) => c && selected(c.type) && (!fields ||
    !index.project({ type: c.type, value: c.result, origin: c.step.alias }, fields).error);
  const requireConfirmation = grouped || targetField !== undefined;
  const returnedAt = (origin: Call) =>
    origin.returnAt ?? (requireConfirmation ? origin.confirmedAt : undefined) ?? origin.context.index + 1;
  const earliest = new Map<boolean | undefined, Call | undefined>();
  const selector = (options?: CallOptions) => options?.after === source ? options.on : undefined;
  function alternative(direct?: CallOptions, mapper?: CallOptions) {
    const a = selector(direct), b = selector(mapper);
    if (!grouped && (a !== undefined && !acceptsOutcome(a, type) || b !== undefined && !acceptsOutcome(b, type))) return;
    if (typeof a === 'boolean' && typeof b === 'boolean' && a !== b) return;
    const value = typeof a === 'boolean' ? a : typeof b === 'boolean' ? b : undefined;
    if (!earliest.has(value)) {
      let first: Call | undefined;
      for (const outcome of outcomes) {
        if (a !== undefined && !acceptsOutcome(a, outcome) || b !== undefined && !acceptsOutcome(b, outcome)) continue;
        for (const origin of site.outcomes.get(outcome) ?? []) {
          if ((value === undefined || matchesOutcome(value, outcome, origin.result)) &&
              (!first || returnedAt(origin) < returnedAt(first)) && available(origin)) first = origin;
        }
      }
      earliest.set(value, first);
    }
    return earliest.get(value);
  }
  const allows = (producer: Call, options?: CallOptions) => {
    const on = selector(options);
    return on === undefined || matchesOutcome(on, producer.type, producer.result);
  };
  for (const consumer of destination.all) {
    const actual = suppliedReference(consumer, name, targetField);
    const receiver = derive ? (actual === undefined ? undefined : call.aliases?.get(actual)) : consumer;
    const mapper = derive && receiver ? sites.get(receiver.step.site!) : undefined;
    const expectedMapper = mapper && pairedProducer(mapper, consumer, sites);
    // При отборе по исходу на шаге преобразования его номер уже
    // относится к отфильтрованной последовательности источников.
    const mapperOptions: CallOptions | undefined = mapper?.rule.args[2];
    let expected = pairedProducer(site, consumer, sites);
    if (mapper && receiver && !(direct?.after === source && direct.on !== undefined)) {
      const viaSource = pairedProducer(site, receiver, sites);
      if (viaSource !== undefined) expected = viaSource;
    }
    const input = receiver?.signature.required[0];
    const ref = derive ? (receiver && input && suppliedReference(receiver, input.name)) : actual;
    const producer = ref && call.aliases?.get(ref.split('.', 1)[0]);
    if (outside && expected === undefined) continue;
    if (grouped && expected?.type !== undefined && !selected(expected.type) &&
        !(producer && producer.step.site === source && selected(producer.type))) continue;
    if (replacement) {
      // Для мутации альтернативный источник должен быть доступен
      // к моменту передачи. В @derive это сам преобразователь.
      const origin = expected === undefined ? alternative(direct, mapperOptions) : available(expected) && expected;
      if (!origin || !receiver || returnedAt(origin) > receiver.context.index ||
          !allows(origin, direct) || !allows(origin, mapperOptions)) continue;
    }
    const matches = producer && receiver && producer.step.site === source && selected(producer.type) &&
      allows(producer, direct) && allows(producer, mapperOptions) &&
      (expected === undefined || producer === expected) && ref === producer.step.alias + suffix &&
      producer.context.index < receiver.context.index && (!requireConfirmation || returnedAt(producer) <= receiver.context.index) && (!derive ||
        (receiver.op.id === rule.args[4] && receiver.step.site !== source && receiver.step.site !== target &&
          receiver.context.index < consumer.context.index && (expectedMapper === undefined || receiver === expectedMapper)));
    if (!matches) invalid(consumer);
    if (derive && receiver && input) {
      // Один преобразователь может снабжать несколько получателей. У его
      // входа одно ребро, проверенное тем же правилом, что и выходы.
      const port = argumentPort(input.name), rules = receiver.flowRules.get(port);
      if (!rules) receiver.flowRules.set(port, [rule.id]);
      else if (rules.at(-1) !== rule.id) rules.push(rule.id);
    }
    confirmArgumentFlow(consumer, rule, name, targetField, stop);
    if (grouped && producer && producer.type !== undefined) {
      (consumer.flowResults ??= new Map()).set(argumentPort(name, targetField), producer.type);
    }
    hit('flows', rule.id);
  }
}

export function verifyRelations({ call, previous, consumed, test, hit, stop, index, emptyIterations, resource, recovery }: Relations) {
  const rules: ReplayRule[] = call.rules;
  let sequences: Rule[] | undefined;
  const confirm = (rule: ReplayRule, count?: number) =>
    checkCall(rule, call, hit, stop, emptyIterations, rule[replayChange], count);
  for (const rule of rules) {
    if (['requires', 'ensures', 'invariant', 'transition', 'stateFlow'].includes(rule.kind)) continue;
    if (rule.kind === 'returnFlow' && call.type !== rule.args[2]) continue;
    if (rule.kind === 'call') {
      if (!activeCall(rule, call, () => predicate(rule) === undefined || test(rule, call), stop)) continue;
      if (rule.args[2]?.sequence !== undefined) (sequences ??= []).push(rule);
      else confirm(rule);
      continue;
    }
    if (predicate(rule) !== undefined && !test(rule, call)) continue;
    const target: string = rule.args[0];
    switch (rule.kind) {
      case 'acquires': case 'releases': resource?.(rule, call); break;
      case 'inputFlow': checkInput(rule, call, hit, stop, index, rule[replayChange] === 'replaceSource'); break;
      case 'returnFlow': checkReturn(rule, call, hit, stop, index, rule[replayChange] === 'replaceSource'); break;
      case 'flow': case 'derive': checkFlow(rule, call, hit, stop, index); break;
      case 'atomic': checkAtomic(call, rule, index, stop); break;
      case 'recoveryPlan': recovery(call, rule); break;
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
  if (sequences) checkSequences(call, sequences, stop, confirm);
}
