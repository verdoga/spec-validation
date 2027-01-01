import { evaluateCondition } from './conditions.mjs';
import { predicate } from './rule-predicate.mjs';
import { stateFlow, stateFlowSlot, stateFlowTypes, stateFlowValue, type StateFlow, type ValuePath } from './state-flow.mjs';
import { repeating } from './iterations.mjs';
import type { Operation, ReportRule, Rule } from './model.mjs';
import type { TypeIndex } from './trace-types.mjs';

export interface StateFlowLink {
  rule: Rule;
  flow: StateFlow;
  slot: string;
  snapshot: Rule;
  access: ValuePath;
  target: Operation;
  outcomes: string[];
}

interface Context {
  index: TypeIndex;
  ops: ReadonlyMap<string, Operation>;
  snapshots: ReadonlyMap<string, Rule>;
  receivers: ReadonlyMap<string, Rule>;
  call(owner: string, name: string): Rule | undefined;
  report: ReportRule;
  link(info: StateFlowLink): void;
}

export function checkStateFlows(rules: readonly Rule[], { index, ops, snapshots, receivers, call, report, link }: Context) {
  if (!rules.length) return;
  const { project, keyTypes } = stateFlowTypes(index);
  const extended = new Set([...index.types.values()].filter(t => t.kind === 'Model' && t.base).map(t => t.base));
  const slots = new Map<string, Map<string, { store: StateFlowLink[]; close: StateFlowLink[] }>>();

  for (const rule of rules) {
    const flow = stateFlow(rule), op = ops.get(rule.owner), snapshot = snapshots.get(rule.owner);
    if (!flow) {
      report(rule, 'stateFlow.declaration', 'Укажите mode, пути state и value и непустой key из разных путей');
      continue;
    }
    if (!op) continue;
    if (!snapshot) {
      report(rule, 'stateFlow.snapshot', 'Для передачи через состояние нужен @snapshot');
      continue;
    }
    const [model] = snapshot.args;
    const fields = flow.state.split('.').slice(2), stateTypes = project(model, fields);
    if (!stateTypes) {
      report(rule, 'stateFlow.path', 'Неизвестный путь снимка ' + flow.state);
      continue;
    }
    const access = stateFlowValue(flow, name => call(rule.owner, name));
    const child = access?.site === undefined ? undefined : call(rule.owner, access.site);
    const target = child ? ops.get(child.args[1]) : op;
    if (!access || !target || child && repeating(child.args[2])) {
      report(rule, 'stateFlow.path', 'Путь ' + flow.value + ' должен вести к значению операции или одного дочернего шага');
      continue;
    }
    const guard = predicate(rule), inactive = guard !== undefined && evaluateCondition(guard) === false;
    const sourceTypes: string[] = [], outcomes: string[] = [];
    if (access.root === 'arg') {
      const p = target.parameters.find(p => p.name === access.parameter);
      sourceTypes.push(...project(p?.type, access.fields) ?? []);
    } else {
      const results = [...new Set(target.returns.flatMap(index.variants))];
      const root = access.site === undefined ? 'result' : 'steps.' + access.site + '.result';
      const candidates = results.filter(outcome => {
        const metadata = { [root]: { type: outcome } };
        return inactive || guard === undefined || extended.has(outcome) ||
          evaluateCondition(guard, { metadata, assignable: index.assignable }) !== false;
      });
      const selected = new Set(candidates);
      for (const result of target.returns) if (index.variants(result).some(outcome => selected.has(outcome))) outcomes.push(result);
      const projections = candidates.map(outcome => project(outcome, access.fields));
      const invalid = projections.findIndex(value => value === undefined);
      if (invalid !== -1) {
        report(rule, 'stateFlow.path', 'Путь ' + flow.value + ' недоступен для исхода ' + candidates[invalid]);
        continue;
      }
      for (const types of projections) sourceTypes.push(...types!);
    }
    if (!sourceTypes.length) {
      report(rule, 'stateFlow.path', 'Не найдено типизированное значение ' + flow.value);
      continue;
    }
    const [from, to] = flow.mode === 'store' ? [sourceTypes, stateTypes] : [stateTypes, sourceTypes];
    if (from.some(actual => !to.some(expected => index.accepts(expected, actual)))) {
      report(rule, 'stateFlow.type', 'Несовместимые типы ' + flow.value + ' (' + sourceTypes.join(' | ') +
        ') и ' + flow.state + ' (' + stateTypes.join(' | ') + ')');
      continue;
    }

    const { signature, error } = keyTypes(flow, op, snapshot, receivers.get(op.id)?.args[0]);
    if (!signature) {
      report(rule, 'stateFlow.key', error);
      continue;
    }
    // Заведомо выключенное правило не может быть парой активному.
    if (inactive) continue;
    const field = stateFlowSlot(model, flow.state), slot = stateFlowSlot(model, flow.state, signature);
    if (!slots.has(field)) slots.set(field, new Map());
    const pairs = slots.get(field)!;
    if (!pairs.has(slot)) pairs.set(slot, { store: [], close: [] });
    pairs.get(slot)![flow.mode].push({ rule, flow, slot, snapshot, access, target, outcomes });
  }

  for (const pairs of slots.values()) {
    const hasStore = [...pairs.values()].some(p => p.store.length);
    const hasClose = [...pairs.values()].some(p => p.close.length);
    for (const { store, close } of pairs.values()) {
      for (const candidate of [...store, ...close]) {
        if (store.length && close.length) link(candidate);
        else if (hasStore && hasClose) report(candidate.rule, 'stateFlow.key', 'Типы или порядок компонентов ключа различаются у связанных правил');
        else report(candidate.rule, 'stateFlow.unpaired', 'Для ' + candidate.flow.state + ' отсутствует парное правило ' +
          (store.length ? 'close' : 'store'));
      }
    }
  }
}
