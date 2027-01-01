import { budget, missing, read, unavailable, unknown } from './expression-values.mjs';
import { sameSnapshot } from './expression-time.mjs';
import { stateFlow, stateFlowSlot, stateFlowTypes, stateFlowValue, type StateFlow, type ValuePath } from './state-flow.mjs';
import { suppliedReference } from './trace-references.mjs';
import { projectOrigin } from './trace-origin.mjs';
import { stateFlowSelector } from './state-flow-assertion.mjs';
import type { Rule } from './model.mjs';
import type { AddEdge, Call, Hit, NodeKey, Scenario, StateFlowOpenStep, Stop, TestRule } from './scenario-model.mjs';
import type { TypeIndex } from './trace-types.mjs';

interface Store {
  owner: Call;
  rule: Rule;
  flow: StateFlow;
  slot: string;
  origin: string;
  value: unknown;
  field: string;
  closed: boolean;
  open?: { last: Call; step: StateFlowOpenStep };
}

interface Event {
  at: number;
  owner: Call;
  target?: Call;
  flow: StateFlow;
  access: ValuePath;
  rule: Rule;
}

interface Receipt {
  store: Store;
  close?: Pick<Event, 'owner' | 'rule' | 'access'> & { target: Call };
}

export const stateFlowFailures = [
  'STATE_FLOW_ORIGIN', 'STATE_FLOW_SNAPSHOT', 'STATE_FLOW_REOPENED', 'STATE_FLOW_CLOSED',
] as const;

export function verifyStateFlows(calls: readonly Call[], item: Scenario, index: TypeIndex,
    test: TestRule, hit: Hit, stop: Stop, complete: boolean, lastSnapshot: (call: Call) => Call | undefined) {
  const assertions = item.steps.at(-1)?.action === 'stateFlowOpen' ?
    item.steps.filter((step): step is StateFlowOpenStep => step.action === 'stateFlowOpen') : [];
  if (!assertions.length && !calls.some(call => call.rules.some(rule => rule.kind === 'stateFlow'))) return;
  const positions = new Map<object, number>(item.steps.map((step, i) => [step, i]));
  const events: Event[] = [];
  for (const owner of calls) {
    for (const rule of owner.rules) {
      if (rule.kind !== 'stateFlow') continue;
      const flow = stateFlow(rule);
      const access = flow && stateFlowValue(flow, name => owner.sites?.get(name));
      if (!flow || !access || !owner.snapshot) stop('CONDITION_UNKNOWN', 'Не определена передача через состояние', owner.step, rule);
      const children = access.site === undefined ? undefined : owner.sites?.get(access.site)?.all;
      const target = access.site === undefined ? owner : children?.length === 1 ? children[0] : undefined;
      const step = (target ?? owner).step;
      const at = flow.mode === 'store' ? Math.max(positions.get(owner.snapshot.pair.new)!,
        positions.get(step.expected ?? step) ?? positions.get(step)!) : positions.get(step)!;
      events.push({ at, owner, target, flow, rule, access });
    }
  }
  const { keyTypes } = stateFlowTypes(index);
  const declarations = new Map<Rule, { field: string; slot: string }>();
  const ledger = new Map<string, Map<string | undefined, Map<string, Store>>>();
  const observedOrigins = new Map<string, Set<string>>();
  const receipts: Receipt[] = [];
  for (const { owner, target, flow, rule, access } of events.sort((a, b) => a.at - b.at)) {
    if (!test(rule, owner)) continue;
    if (!target) {
      stop('CONDITION_UNKNOWN', 'Для ' + flow.value + ' нужен один наблюдаемый дочерний вызов', owner.step, rule);
    }
    let declaration = declarations.get(rule);
    if (!declaration) {
      const snapshot = owner.snapshot!.rule, [model] = snapshot.args;
      const { signature, error } = keyTypes(flow, owner.op, snapshot, owner.receiver?.type);
      if (!signature) stop('CONDITION_UNKNOWN', error, owner.step, rule);
      declaration = { field: stateFlowSlot(model, flow.state), slot: stateFlowSlot(model, flow.state, signature) };
      declarations.set(rule, declaration);
    }
    const { slot, field } = declaration;
    const scope = owner.snapshot!.rule.args[1];
    const scopeKey = scope === undefined ? undefined : owner.keys?.get(scope);
    if (scope !== undefined && scopeKey === undefined) {
      stop('CONDITION_UNKNOWN', 'Нет наблюдаемого ключа области снимка ' + scope, owner.step, rule);
    }
    // Два однотипных компонента составного ключа могут поменяться местами.
    // Получатель снимка отделяет экземпляры независимо от порядка компонентов.
    if (!ledger.has(slot)) ledger.set(slot, new Map());
    const instances = ledger.get(slot)!;
    if (!instances.has(scopeKey)) instances.set(scopeKey, new Map());
    if (!observedOrigins.has(field)) observedOrigins.set(field, new Set());
    const keys = instances.get(scopeKey)!, origins = observedOrigins.get(field)!;
    const meter = budget();
    const key = meter.key(flow.key.map(path => path === 'receiver' ? owner.receiver?.value : read(owner.context, path)));
    if (key === unknown) stop('CONDITION_UNKNOWN', 'Недостаточно наблюдений ключа ' + flow.key.join(', '), owner.step, rule);
    const entry = keys.get(key), storing = flow.mode === 'store';
    if (entry?.closed) stop(storing ? 'STATE_FLOW_REOPENED' : 'STATE_FLOW_CLOSED',
      'Ключ передачи уже закрыт после сохранения в ' + entry.owner.step.alias, target.step, rule);
    const root = access.root === 'arg' ? 'arg.' + access.parameter : 'result';
    const suffix = access.fields.length ? '.' + access.fields.join('.') : '';
    const reference = projectOrigin(target.context.metadata[root], access.fields).origin;
    const actual = read(target.context, root + suffix), state = read(owner.context, flow.state);
    if (unavailable(actual) || state === unknown) {
      stop('CONDITION_UNKNOWN', 'Недостаточно наблюдений для ' + flow.value + ' и ' + flow.state, target.step, rule);
    }
    if (storing && (entry || reference !== undefined && origins.has(reference))) {
      stop('STATE_FLOW_REOPENED', 'Ключ или источник уже использован для сохранения', owner.step, rule);
    }
    if (!storing && !entry && (reference === undefined || !origins.has(reference))) {
      stop('CONDITION_UNKNOWN', 'В сценарии нет наблюдения сохранения для ключа ' + flow.key.join(', '), target.step, rule);
    }
    if (!storing && (!entry || reference !== entry.origin)) {
      stop('STATE_FLOW_ORIGIN', 'Аргумент ' + flow.value + ' должен ссылаться на ' +
        (entry ? '$' + entry.origin : 'результат для того же ключа'), target.step, rule,
      entry && { otherRule: entry.rule.id });
    }
    if (reference === undefined) stop('CONDITION_UNKNOWN', 'Не установлен источник ' + flow.value, target.step, rule);
    const matches = state === missing ? false : meter.equal(state, actual);
    const saved = entry ? meter.equal(entry.value, state) : true;
    if (matches === false || saved === false) {
      stop('STATE_FLOW_SNAPSHOT', 'Поле ' + flow.state + ' не соответствует ' + flow.value, owner.step, rule,
        entry && { otherRule: entry.rule.id });
    }
    if (matches === unknown || saved === unknown) {
      stop('CONDITION_UNKNOWN', 'Не удалось сравнить значения ' + flow.state + ' и ' + flow.value, owner.step, rule);
    }
    if (entry) {
      entry.closed = true;
      receipts.push({ store: entry, close: { owner, target, rule, access } });
    } else {
      const store = { owner, rule, flow, slot, origin: reference, value: actual, field: flow.state.slice('new.data.'.length), closed: false };
      keys.set(key, store);
      origins.add(reference);
      receipts.push({ store });
    }
    hit('flows', rule.id);
  }

  if (assertions.length) verifyOpenStateFlows(assertions, receipts, lastSnapshot, stop);
  if (complete) for (const { store, close } of receipts) {
    if (!close && !store.closed && !store.open) {
      const selector = stateFlowSelector(store.owner.step.alias, store.field);
      stop('STATE_FLOW_UNCLOSED', 'Передача ' + selector + ' осталась открытой в конце сценария. ' +
        'Если это ожидается, добавьте завершающий шаг «Тогда передача ' + selector + ' остаётся открытой» ' +
        'или «Then state flow ' + selector + ' remains open».', store.owner.step, store.rule);
    }
  }
  return receipts;
}

function verifyOpenStateFlows(assertions: readonly StateFlowOpenStep[], receipts: readonly Receipt[],
    lastSnapshot: (call: Call) => Call | undefined, stop: Stop) {
  const stores = new Map(assertions.map(({ alias, field }) => [stateFlowSelector(alias, field), [] as Store[]]));
  for (const { store, close } of receipts) {
    if (!close) stores.get(stateFlowSelector(store.owner.step.alias, store.field))?.push(store);
  }
  for (const step of assertions) {
    const { alias, field } = step, selector = stateFlowSelector(alias, field);
    const matches = stores.get(selector)!;
    if (matches.length > 1) stop('STATE_FLOW_OPEN_AMBIGUOUS', 'Наблюдалось несколько сохранений для ' + selector, step);
    const [store] = matches;
    if (!store || store.closed) {
      stop('STATE_FLOW_NOT_OPEN', 'Передача ' + selector + (store ? ' уже закрыта' : ' не была сохранена'), step, store?.rule);
    }
    const last = lastSnapshot(store.owner);
    if (!last?.snapshot || last.snapshot.rule.args[1] !== store.owner.snapshot!.rule.args[1]) {
      stop('CONDITION_UNKNOWN', 'Нет итогового снимка экземпляра для ' + selector, step, store.rule);
    }
    const meter = budget();
    const confirm = (path: string) => {
      const value = read(last.context, path);
      const saved = read(store.owner.context, path);
      const same = value === missing ? false : sameSnapshot(value, saved, meter);
      if (same === unknown) stop('CONDITION_UNKNOWN', 'Не удалось проверить итоговое значение ' + path + ' для ' +
        selector, step, store.rule);
      if (!same) stop('STATE_FLOW_SNAPSHOT', 'Снимок после ' + last.step.alias + ' не подтверждает ' + path +
        ' для ' + selector, step, store.rule);
    };
    confirm(store.flow.state);
    for (const path of store.flow.key) if (path.startsWith('new.data.')) confirm(path);
    store.open = { last, step };
  }
}

export function stateFlowEdges(receipts: readonly Receipt[] | undefined, edge: AddEdge, key: NodeKey) {
  for (const { store, close } of receipts ?? []) {
    const stored = key(store.owner.step.alias) + ':new';
    if (close) {
      const loaded = key(close.owner.step.alias) + ':old';
      const rules = [store.rule.id, close.rule.id];
      const { parameter, fields } = close.access;
      let targetField = fields.join('.');
      let reference = parameter === undefined ? undefined : suppliedReference(close.target, parameter, targetField);
      while (parameter !== undefined && reference === undefined && targetField) {
        targetField = targetField.slice(0, Math.max(0, targetField.lastIndexOf('.')));
        reference = suppliedReference(close.target, parameter, targetField);
      }
      edge(stored, 'stateFlowCarry', loaded, { rule: close.rule.id, rules, slot: store.slot, field: store.field });
      edge(loaded, 'stateFlowClose', key(close.target.step.alias),
        { rule: close.rule.id, rules, slot: store.slot, field: store.field, parameter, reference,
          ...(targetField && { targetField }) });
    } else {
      const [alias, ...field] = store.origin.split('.');
      edge(key(alias), 'stateFlowStore', stored, { rule: store.rule.id, slot: store.slot, field: field.join('.') });
      if (store.open) {
        const { last, step } = store.open;
        edge(key(last.step.alias) + ':new', 'stateFlowOpen', key(store.owner.step.alias),
          { rule: store.rule.id, slot: store.slot, field: store.field, source: step.source });
      }
    }
  }
}
