import { InputError } from './skip-plan.mjs';
import { requiredStates, outcomePolicy } from './transition-outcomes.mjs';
import { focusDependencies, operationOfRule } from './analysis-dependencies.mjs';
import { protocolOfState } from './analysis-reads.mjs';
import type { Operation, Rule, Spec } from './model.mjs';

export interface AnalysisFocus {
  operation?: string;
  state?: string;
  outcome?: string;
  rule?: string;
}

export interface FocusReport {
  partial: true;
  scope: AnalysisFocus & { kind: 'operation' | 'state' | 'outcome' | 'rule'; protocol?: string };
  selectedRules: string[];
  dependencies: { rules: string[]; operations: string[]; protocols: string[] };
  dependencyErrors: string[];
}

interface FocusPlan {
  report: FocusReport;
  operations: ReadonlySet<string>;
  rules: Rule[];
  topology?: string;
  outcomeAnchor?: Rule;
  outcomeFacts: Rule[];
  resourceFacts: ReadonlySet<Rule>;
  checkOutcomeGroup(owner: string, state: string): boolean;
}

const selectors = ['operation', 'state', 'outcome', 'rule'] as const;

export function normalizeFocus(input: AnalysisFocus): AnalysisFocus | undefined {
  if (!input || typeof input !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(input))) {
    throw new InputError('Ожидался объект параметров точечной проверки');
  }
  const focus: AnalysisFocus = {};
  for (const key of Reflect.ownKeys(input)) {
    if (typeof key !== 'string' || !selectors.some(name => name === key)) {
      throw new InputError('Неизвестный параметр точечной проверки ' + String(key));
    }
  }
  for (const key of selectors) {
    const field = Object.getOwnPropertyDescriptor(input, key);
    if (field && !Object.hasOwn(field, 'value')) throw new InputError('Для --' + key + ' нужно строковое значение');
    const value: unknown = field?.value;
    if (value === undefined) continue;
    if (typeof value !== 'string' || !value.trim()) throw new InputError('Для --' + key + ' нужно непустое имя');
    focus[key] = value;
  }
  if (focus.rule && (focus.state || focus.outcome)) throw new InputError('--rule несовместим с --state и --outcome');
  if (focus.state && !focus.operation) throw new InputError('--state требует --operation');
  if (focus.outcome && !focus.state) throw new InputError('--outcome требует --operation и --state');
  return Object.keys(focus).length ? focus : undefined;
}

function operationByName(name: string, operations: ReadonlyMap<string, Operation>, aliases: Spec['operationAliases']) {
  const exact = operations.get(name);
  if (exact) return exact;
  if (Object.hasOwn(aliases, name) && operations.has(aliases[name])) return operations.get(aliases[name])!;
  const candidates = new Set<string>();
  for (const id of operations.keys()) if (id.endsWith('.' + name)) candidates.add(id);
  for (const [alias, id] of Object.entries(aliases)) {
    if (alias.endsWith('.' + name) && operations.has(id)) candidates.add(id);
  }
  if (candidates.size > 1) {
    throw new InputError('Неоднозначная операция ' + name + '. Укажите одно из полных имён — ' + [...candidates].join(', '));
  }
  if (candidates.size) return operations.get(candidates.values().next().value!)!;
  throw new InputError('Неизвестная операция ' + name);
}

function outcomeContext(ir: Spec, operation: Operation, state: string, byOwner: ReadonlyMap<string, Rule[]>) {
  const protocol = protocolOfState(state);
  const definition = byOwner.get(protocol)?.findLast(rule => rule.kind === 'protocol');
  const members = ir.types.find(type => type.id === protocol)?.members;
  const terminal = Array.isArray(definition?.args[2]?.terminal) && definition.args[2].terminal.includes(state);
  const known = !!definition && !!members?.includes(state);
  const returns = new Set(operation.returns);
  const policies = (byOwner.get(operation.id) ?? []).filter(rule => rule.kind === 'outcome' && rule.args[0] === state);
  const scope = definition?.args[1];
  const receiver = byOwner.get(operation.id)?.find(rule => rule.kind === 'receiver');
  const scoped = !definition?.args[2]?.instances || (receiver !== undefined && receiver.args[0] === scope) || (() => {
    const keys = operation.parameters.filter(p => p.type === scope);
    return keys.length === 1 && !keys[0].optional;
  })();
  function validPolicy(rule: Rule) {
    const policy = outcomePolicy(rule);
    return known && scoped && !!policy && returns.has(policy.outcome) && !(terminal && policy.mode === 'allowed');
  }
  function validTransition(rule: Rule) {
    return known && scoped && !terminal && returns.has(rule.args[2]) && !!members?.includes(rule.args[1]);
  }
  function neighboringPolicies(outcome: string) {
    const facts: Rule[] = [];
    const excluded = new Set<string>();
    let allowed = false;
    for (const rule of policies) {
      if (rule.args[1] === outcome || !validPolicy(rule)) continue;
      if (rule.args[2] === 'allowed') {
        if (allowed) continue;
        allowed = true;
      } else {
        if (excluded.has(rule.args[1])) continue;
        excluded.add(rule.args[1]);
      }
      facts.push(rule);
    }
    return facts;
  }
  return { known, terminal, policies, neighboringPolicies, validTransition };
}

export function planFocus(ir: Spec, input: AnalysisFocus): FocusPlan | undefined {
  const focus = normalizeFocus(input);
  if (!focus) return;
  const operations = new Map(ir.operations.map(op => [op.id, op]));
  const requested = focus.operation === undefined ? undefined : operationByName(focus.operation, operations, ir.operationAliases ?? {});
  const byOwner = Map.groupBy(ir.rules, rule => rule.owner);
  const picked = new Set<Rule>();
  let scope: FocusReport['scope'];
  let topology: string | undefined;
  let outcomeAnchor: Rule | undefined;
  let outcomeFacts: Rule[] = [];
  let checkOutcomeGroup: FocusPlan['checkOutcomeGroup'];
  if (focus.rule) {
    const matches = ir.rules.filter(rule => rule.id === focus.rule);
    if (matches.length !== 1) throw new InputError((matches.length ? 'Неоднозначное' : 'Неизвестное') + ' правило ' + focus.rule);
    const rule = matches[0], owner = operationOfRule(rule, operations);
    if (requested && owner !== requested.id) {
      throw new InputError('Правило ' + rule.id + ' не относится к операции ' + requested.id);
    }
    picked.add(rule);
    const transition = rule.kind === 'transition', declaration = outcomePolicy(rule);
    const state = transition && typeof rule.args[0] === 'string' ? rule.args[0] : declaration?.state;
    const outcome = transition && typeof rule.args[2] === 'string' ? rule.args[2] : declaration?.outcome;
    topology = rule.kind === 'protocol' ? rule.owner : undefined;
    const protocol = topology ?? (state && protocolOfState(state));
    scope = { kind: 'rule', rule: rule.id, operation: owner, state, outcome, protocol };
    checkOutcomeGroup = (id, from) => topology !== undefined ? protocolOfState(from) === topology :
      state !== undefined && id === owner && from === state;
    if (state && outcome && owner) {
      const group = outcomeContext(ir, operations.get(owner)!, state, byOwner);
      outcomeFacts = group.neighboringPolicies(outcome);
      if (declaration?.mode === 'forbidden') {
        outcomeAnchor = (byOwner.get(owner) ?? []).find(r => r.kind === 'transition' && r.args[0] === state &&
          r.args[2] !== outcome && group.validTransition(r));
      }
    }
  } else {
    const operation = requested!.id, { state, outcome } = focus;
    const local = (byOwner.get(operation) ?? []).filter(rule => !rule.subject);
    scope = { kind: outcome ? 'outcome' : state ? 'state' : 'operation', operation, state, outcome };
    checkOutcomeGroup = (id, from) => id === operation && (state === undefined || from === state);
    if (state === undefined) {
      for (const rule of local) picked.add(rule);
    } else {
      const protocol = protocolOfState(state);
      const context = outcomeContext(ir, requested!, state, byOwner);
      if (!context.known) {
        throw new InputError('Неизвестное состояние ' + state + '. Укажите полный идентификатор состояния протокола');
      }
      if (outcome !== undefined && !operations.get(operation)!.returns.includes(outcome)) {
        throw new InputError('Нет исхода ' + outcome + ' в сигнатуре ' + operation);
      }
      scope.protocol = protocol;
      const transitions = local.filter(r => r.kind === 'transition' && r.args[0] === state);
      const selectedTransitions = transitions.filter(r => outcome === undefined || r.args[2] === outcome);
      const relevantPolicies = context.policies.filter(r => outcome === undefined || r.args[1] === outcome);
      if (outcome !== undefined) {
        // Декларация другого исхода может подтверждать применимость. Для
        // самого исхода без дуги охрана соседнего перехода не вычисляется.
        outcomeAnchor = transitions.find(r => r.args[2] !== outcome && context.validTransition(r));
        outcomeFacts = context.neighboringPolicies(outcome);
      }
      const allowed = outcomeFacts.some(r => outcomePolicy(r)?.mode === 'allowed');
      const requirements = context.terminal || selectedTransitions.length || outcomeAnchor || allowed ? [] :
        local.filter(r => requiredStates(r).includes(state));
      const applicable = selectedTransitions.length > 0 || requirements.length > 0 || !!outcomeAnchor || allowed;
      if (!applicable && !relevantPolicies.length) {
        throw new InputError('Состояние ' + state + ' неприменимо для ' + operation + (outcome ? ' с исходом ' + outcome : ''));
      }
      for (const rule of selectedTransitions) picked.add(rule);
      for (const rule of relevantPolicies) picked.add(rule);
      for (const rule of requirements) picked.add(rule);
    }
  }

  const dependencies = focusDependencies(ir, { operations, byOwner, picked, scope, topology });
  const report: FocusReport = {
    partial: true, scope, selectedRules: ir.rules.filter(rule => picked.has(rule)).map(rule => rule.id),
    dependencies: { rules: [...new Set([...dependencies.rules, ...dependencies.resourceFacts, ...outcomeFacts,
      ...(outcomeAnchor ? [outcomeAnchor] : [])]
      .filter(rule => !picked.has(rule)).map(rule => rule.id))],
      operations: [...dependencies.operations].filter(id => id !== scope.operation),
      protocols: [...dependencies.protocols].filter(name => name !== topology) },
    dependencyErrors: [],
  };
  return { report, operations: dependencies.operations, rules: dependencies.rules, topology, outcomeAnchor, outcomeFacts,
    resourceFacts: dependencies.resourceFacts, checkOutcomeGroup };
}
