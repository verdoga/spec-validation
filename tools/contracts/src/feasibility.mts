import { currentLimits, recordOutcome } from './compute-limits.mjs';
import { prepareCondition } from './expression-run.mjs';
import { validateCondition } from './expression-check.mjs';
import { visitOperators } from './exploration-values.mjs';
import { boundedOutcomeTypeTests, checkOutcomeConditions, initialOutcomeConditionWork, resultBooleans } from './outcome-conditions.mjs';
import { outcomePolicy, requiredStates } from './transition-outcomes.mjs';
import { predicate } from './rule-predicate.mjs';
import { protocolOf } from './termination.mjs';
import { typeIndex } from './trace-types.mjs';
import { invariantIndex } from './value-invariants.mjs';
import { timingPolicy } from './timing.mjs';
import { feasibilitySamples } from './feasibility-samples.mjs';
import { fixtureBuilder } from './feasibility-fixtures.mjs';
import { contextRules, findWitness, references, statePath, valueChecker,
  type Branch, type Protocol, type Target } from './feasibility-search.mjs';
import type { FeasibilityOutcome, FeasibilityReason, FeasibilityReport, FeasibilityState } from './feasibility-model.mjs';
import type { Operation, Rule, Spec } from './model.mjs';
import type { Spend } from './outcome-solver.mjs';

export type { FeasibilityOutcome, FeasibilityReason, FeasibilityReport, FeasibilityRule, FeasibilityState,
  FeasibilityWitness } from './feasibility-model.mjs';

type ProtocolDeclaration = Omit<Protocol, 'controlled' | 'states'> & { terminal: ReadonlySet<string> };
type Plan = Omit<Target, 'protocols'> & {
  protocols: Map<string, ProtocolDeclaration & { controlled: boolean }>;
  branches: Map<string, Map<string, Map<string, Branch>>>;
  sampleRules: Rule[];
  oldOnly: Rule[];
  incompleteStateView?: true;
};
type Invalid = { reason: 'invalid-model' | 'invalid-condition' | 'limit'; rules?: Rule[] };
type Proof = ReturnType<typeof checkOutcomeConditions>;

const kinds = new Set(['requires', 'ensures', 'invariant', 'transition', 'outcome', 'snapshot', ...contextRules]);
const maxRules = 256, maxParameters = 64, maxStateCases = 64, maxProtocols = 12, maxResultsPerOperation = 96;
const feasibilityRule = (rule: Rule) => !rule.subject &&
  (kinds.has(rule.kind) || timingPolicy(rule.kind) || predicate(rule) !== undefined);
const setupWork = (operation: Operation, rules: readonly Rule[]) => rules.length + operation.parameters.length;
const supportedSize = (operation: Operation, rules: readonly Rule[]) =>
  rules.length <= maxRules && operation.parameters.length <= maxParameters;

/** Жёсткий предел и обязательный предрасход до начала проверки исходов. */
export function feasibilityTargetCount(operation: Operation, rules: readonly Rule[], limit: number): number {
  if (!supportedSize(operation, rules)) return 0;
  let remaining = limit - setupWork(operation, rules);
  if (remaining <= 0) return 0;
  for (const rule of rules) {
    if (!visitOperators(predicate(rule), () => { remaining--; }, remaining) || remaining === 0) return 0;
  }
  const before = rules.find(rule => rule.kind === 'requires' || rule.kind === 'invariant');
  const after = rules.find(rule => rule.kind === 'ensures' || rule.kind === 'invariant');
  const errorPostcondition = rules.find(rule => rule.kind === 'ensures');
  const first = before ?? after;
  // При отказе фаза может начать с постусловий и уже на них исключить исход.
  const projection = first ? Math.min(initialOutcomeConditionWork(first),
    errorPostcondition ? initialOutcomeConditionWork(errorPostcondition) : Infinity) : 0;
  const betweenOutcomes = 1 + projection;
  return Math.min(maxResultsPerOperation, Math.ceil(remaining / betweenOutcomes));
}

export function feasibilityRulesByOperation(ir: Spec) {
  const operations = new Set(ir.operations.map(op => op.id)), owned = new Map<string, Rule[]>();
  for (const rule of ir.rules) if (operations.has(rule.owner) && feasibilityRule(rule)) {
    const rules = owned.get(rule.owner);
    if (rules) rules.push(rule);
    else owned.set(rule.owner, [rule]);
  }
  return owned;
}

const uncertainty: FeasibilityReason[] = ['no-witness', 'missing-transition', 'no-values',
  'condition-unknown', 'additional-obligations', 'conflicting-outcome', 'invalid-condition', 'limit'];
function stronger(current: FeasibilityReason, next: FeasibilityReason) {
  return uncertainty.indexOf(next) > uncertainty.indexOf(current) ? next : current;
}

function prepare(operation: Operation, rules: Rule[], catalog: Map<string, ProtocolDeclaration>, namespaces: Set<string>,
    outcomes: Set<string>, spend: Spend): Plan | Invalid {
  if (!supportedSize(operation, rules) || !spend(setupWork(operation, rules))) {
    return { reason: 'limit' };
  }
  const plan: Plan = { before: [], after: [], additional: [], protocols: new Map(), branches: new Map(),
    conditions: new Map(), sampleRules: [], oldOnly: [] };
  function addProtocol(name: string, controlled: boolean) {
    const protocol = catalog.get(name);
    if (!protocol?.known.has(protocol.rule.args[0])) return false;
    const previous = plan.protocols.get(name);
    if (previous) previous.controlled ||= controlled;
    else plan.protocols.set(name, { ...protocol, controlled });
    return true;
  }

  for (const rule of rules) {
    const { kind, args } = rule;
    if (kind === 'snapshot') {
      if (plan.snapshot || typeof args[0] !== 'string') return { reason: 'invalid-model', rules: [rule] };
      plan.snapshot = rule;
      continue;
    }
    if (kind === 'transition' || kind === 'outcome') {
      const policy = outcomePolicy(rule);
      if (kind === 'outcome' && !policy) return { reason: 'invalid-model', rules: [rule] };
      const state: unknown = policy?.state ?? args[0], target: unknown = policy ? state : args[1];
      const result: unknown = policy?.outcome ?? args[2];
      if (typeof state !== 'string' || typeof target !== 'string' || typeof result !== 'string' || !outcomes.has(result)) {
        return { reason: 'invalid-model', rules: [rule] };
      }
      const name = protocolOf(state), declaration = catalog.get(name), controlled = !policy || policy.mode === 'allowed';
      if (!declaration?.known.has(state) || !declaration.known.has(target) || !addProtocol(name, controlled) ||
          controlled && declaration.terminal.has(state)) {
        return { reason: 'invalid-model', rules: [rule] };
      }
      if (!plan.branches.has(result)) plan.branches.set(result, new Map());
      const protocols = plan.branches.get(result)!;
      if (!protocols.has(name)) protocols.set(name, new Map());
      const states = protocols.get(name)!;
      if (!states.has(state)) states.set(state, { edges: [] });
      const branch = states.get(state)!;
      if (!policy) branch.edges.push(rule);
      else if (policy.mode === 'allowed') branch.allowed ??= rule;
      else branch.forbidden ??= rule;
    }

    if (kind === 'requires' || kind === 'invariant') plan.before.push(rule);
    if (kind === 'ensures' || kind === 'invariant') plan.after.push(rule);
    const expr = predicate(rule);
    if (contextRules.has(kind) || timingPolicy(kind) ||
        expr !== undefined && !['requires', 'ensures', 'invariant', 'transition'].includes(kind)) plan.additional.push(rule);
    if (expr === undefined) {
      if (kind === 'requires' || kind === 'invariant' || kind === 'ensures') return { reason: 'invalid-condition', rules: [rule] };
      continue;
    }
    const check = prepareCondition(expr);
    if (!check) {
      const limited = validateCondition(expr).some(item => item.conditionLimit !== undefined);
      return { reason: limited ? 'limit' : 'invalid-condition', rules: [rule] };
    }
    plan.conditions.set(rule, check);
    plan.sampleRules.push(rule);
    let work = 0, invalidState = false, readsAfter = false;
    visitOperators(expr, (operator, arg) => {
      ++work;
      if (['new', 'inState', 'entered', 'exited', 'changed', 'unchanged'].includes(operator) ||
          operator === 'path' && typeof arg === 'string' && /^(?:state|new)(?:\.|$)/.test(arg)) readsAfter = true;
      const name = statePath(operator, arg);
      if (name !== undefined && catalog.has(name)) {
        if (!addProtocol(name, false)) invalidState = true;
      } else if (operator === 'inState' || operator === 'entered' || operator === 'exited') invalidState = true;
      else if (name !== undefined && namespaces.has(name) ||
          catalog.size && operator === 'path' && typeof arg === 'string' && ['old', 'new', 'state'].includes(arg)) {
        plan.incompleteStateView = true;
      }
    });
    if (invalidState) return { reason: 'invalid-model', rules: [rule] };
    if (!spend(work)) return { reason: 'limit', rules: [rule] };
    for (const member of requiredStates(rule)) {
      const name = protocolOf(member), protocol = catalog.get(name);
      if (protocol?.known.has(member) && !protocol.terminal.has(member)) addProtocol(name, true);
    }
    if (!readsAfter && (kind === 'ensures' || kind === 'invariant')) plan.oldOnly.push(rule);
  }
  if (plan.protocols.size > maxProtocols) return { reason: 'limit' };
  if (plan.snapshot && [...plan.protocols.keys()].some(name => name === 'data' || name.startsWith('data.'))) {
    return { reason: 'invalid-model', rules: [plan.snapshot] };
  }
  return plan;
}

function stateCases(target: Target, oldOnly: Rule[],
    check: (before: Rule[], after: Rule[], protocol?: string, from?: string, to?: string) => Proof, spend: Spend) {
  const states: FeasibilityState[] = [], choices: string[][] = [];
  let blocked: FeasibilityState[] | undefined, uncertain: FeasibilityReason = 'no-witness';
  for (const { name, members, rule, controlled, states: branches } of target.protocols) {
    const excluded: FeasibilityState[] = [], candidates: string[] = [];
    const preferred = new Set<string>();
    for (const [member, branch] of branches) {
      if (branch.edges.some(edge => edge.args[1] === member)) preferred.add(member);
    }
    for (const member of branches.keys()) preferred.add(member);
    preferred.add(rule.args[0]);

    // Проверяем известные ветви прежде остальных состояний. Пропуск дуги
    // сам по себе не даёт основания за пределами текущей модели переходов.
    function visit(member: string) {
      if (!spend()) return false;
      const branch = branches.get(member);
      if (branch?.forbidden) {
        if (branch.allowed || branch.edges.length) {
          states.push({ protocol: name, state: member, reason: 'conflicting-outcome',
            rules: references([branch.forbidden, ...(branch.allowed ? [branch.allowed] : []), ...branch.edges]) });
          uncertain = stronger(uncertain, 'conflicting-outcome');
        } else {
          const row: FeasibilityState = { protocol: name, state: member, reason: 'declared-forbidden',
            rules: references([branch.forbidden]) };
          excluded.push(row);
          states.push(row);
        }
        return true;
      }
      if (!controlled || branch?.edges.length) candidates.push(member);
      else uncertain = stronger(uncertain, 'missing-transition');

      // При изменении состояния доказываем запрет только по условиям, не
      // зависящим от цели. Наличие перехода проверяется для самого примера.
      const after = controlled ? oldOnly : target.after;
      if (!target.before.length && !after.length) return true;
      const proof = check(target.before, after, name, member, member);
      if (proof.status === 'limit') return false;
      if (proof.status === 'impossible') {
        if (candidates.at(-1) === member) candidates.pop();
        const row: FeasibilityState = { protocol: name, state: member, reason: 'conditions-exclude-outcome',
          rules: references(proof.rules) };
        excluded.push(row);
        states.push(row);
      }
      return true;
    }
    function* orderedStates() {
      yield* preferred;
      for (const member of members) if (!preferred.has(member)) yield member;
    }
    let checked = 0;
    for (const member of orderedStates()) {
      if (checked >= maxStateCases || !visit(member)) { uncertain = 'limit'; break; }
      checked++;
    }
    if (excluded.length === members.length && members.length > 0) {
      blocked ??= excluded;
      break;
    }
    choices.push(candidates);
  }
  return { states, blocked, choices, uncertain };
}

export function analyzeFeasibility(ir: Spec): FeasibilityReport {
  const report: FeasibilityReport = { status: 'not-evaluated', total: 0, possible: 0, impossible: 0, unknown: 0,
    results: [], diagnostics: [] };
  const index = typeIndex(ir), testResult = boundedOutcomeTypeTests(index);
  const fixtures = fixtureBuilder(index);
  const checkValue = valueChecker(ir, index, invariantIndex(ir, index));
  const catalog = new Map<string, ProtocolDeclaration>();
  const namespaces = new Set<string>(), booleanOutcomes = new Map<string, boolean>();
  const owned = feasibilityRulesByOperation(ir);
  for (const rule of ir.rules) {
    if (rule.kind === 'protocol') {
      const members = index.types.get(rule.owner)?.members ?? [];
      const terminals: unknown = rule.args[2]?.terminal;
      catalog.set(rule.owner, { rule, name: rule.owner, members, known: new Set(members),
        terminal: new Set(Array.isArray(terminals) ? terminals : []) });
      let parent = protocolOf(rule.owner);
      while (parent && !namespaces.has(parent)) {
        namespaces.add(parent);
        parent = protocolOf(parent);
      }
    }
  }

  const limit = currentLimits()['outcome-work'];
  const countDiagnostics = { error: 0, warning: 0 };
  let globalWork = 4_000_000, remainingOutput = 8 * 1024 * 1024, hasLimit = false;
  function add(row: FeasibilityOutcome) {
    report.total++;
    report[row.status]++;
    if (row.reason === 'limit') hasLimit = true;
    if (report.examplesTruncated) return;
    if (report.results.length >= 10_000 || (remainingOutput -= JSON.stringify(row).length) < 0) {
      report.examplesTruncated = true;
    } else report.results.push(row);
  }

  for (const operation of ir.operations) {
    const outcomes = new Set(operation.returns);
    if (!outcomes.size) continue;
    let localWork = limit, searchWork = Math.min(limit, 12_000), checked = 0;
    const spend = (amount = 1) => {
      if (amount > localWork || amount > globalWork) return false;
      localWork -= amount;
      globalWork -= amount;
      return true;
    };
    const plan = prepare(operation, owned.get(operation.id) ?? [], catalog, namespaces, outcomes, spend);
    let samples: ReturnType<typeof feasibilitySamples> | undefined;
    let sampledResults: Map<string, unknown[]> | undefined;
    const fields = new Map(operation.parameters.map(p => [p.name, p.type]));
    const after = 'reason' in plan ? [] : plan.after.filter(rule => rule.kind === 'ensures');
    for (const outcome of outcomes) {
      const error = index.types.get(outcome)?.error === true;
      const row = { operation: operation.id, outcome, error };
      if ('reason' in plan) {
        add({ ...row, status: 'unknown', reason: plan.reason, ...(plan.rules && { rules: references(plan.rules) }) });
        continue;
      }
      if (checked++ >= maxResultsPerOperation || !spend()) { add({ ...row, status: 'unknown', reason: 'limit' }); continue; }
      if (!booleanOutcomes.has(outcome)) booleanOutcomes.set(outcome, resultBooleans(index, outcome));
      const booleanResult = booleanOutcomes.get(outcome)!;
      const isBoolean = (_rule: Rule, path: string) => path === 'result' ? booleanResult
        : path.startsWith('arg.') && !path.slice(4).includes('.') && index.valueKind(fields.get(path.slice(4)) ?? '') === 'boolean';
      function proof(before: Rule[], after: Rule[], protocol = '', from = '', to = '') {
        const previous = localWork;
        const answer = checkOutcomeConditions({ outcome, before, after, protocol, from, to }, isBoolean, testResult, spend);
        if (before.length || after.length) recordOutcome({ operation: operation.id, state: from || '*', outcome,
          used: previous - localWork, limited: answer.status === 'limit' });
        return answer;
      }

      const conclusion = error && after.length ? proof([], after) : undefined;
      if (conclusion?.status === 'impossible') {
        const declared: Rule[] = [];
        for (const states of plan.branches.get(outcome)?.values() ?? []) for (const branch of states.values()) {
          if (branch.allowed) declared.push(branch.allowed);
          declared.push(...branch.edges);
        }
        const rules = references([...conclusion.rules, ...declared]);
        add({ ...row, status: 'impossible', reason: 'postcondition-excludes-outcome', rules });
        const severity = declared.length ? 'error' : 'warning';
        if (countDiagnostics[severity]++ < 128) report.diagnostics.push({ code: 'feasibility.impossible',
          severity, operation: operation.id, value: outcome,
          message: `Постусловия операции ${operation.id} исключают объявленный отказ ${outcome}`,
          source: rules[0]?.source ?? operation.source, rule: rules[0]?.id,
          ...(declared.length && { otherRule: declared[0].id }), rules: rules.map(rule => rule.id) });
        continue;
      }
      const global = proof(plan.before, plan.after);
      if (global.status === 'impossible') {
        add({ ...row, status: 'impossible', reason: 'conditions-exclude-outcome', rules: references(global.rules) });
        continue;
      }
      if (global.status === 'limit') { add({ ...row, status: 'unknown', reason: 'limit' }); continue; }

      const protocols = [...plan.protocols].map(([name, protocol]) =>
        ({ ...protocol, states: plan.branches.get(outcome)?.get(name) ?? new Map<string, Branch>() }));
      const target = { ...plan, protocols };
      const { states, blocked, choices, uncertain } = stateCases(target, plan.oldOnly, proof, spend);
      const scope = states.length ? { states } : {};
      if (blocked) {
        const supporting = new Map(blocked.flatMap(state => state.rules).map(rule => [rule.id, rule]));
        add({ ...row, ...scope, status: 'impossible', reason: 'all-states-exclude-outcome', rules: [...supporting.values()] });
        continue;
      }
      let reason: FeasibilityReason = uncertain;
      const note = (next: FeasibilityReason) => { reason = stronger(reason, next); };
      const haveStates = choices.every(group => group.length);
      let targetWork = Math.min(limit, 2200);
      const seek = (amount = 1) => {
        if (amount > targetWork || amount > searchWork) return false;
        targetWork -= amount;
        searchWork -= amount;
        return true;
      };
      if (plan.incompleteStateView) note('condition-unknown');
      else if (haveStates && seek(16)) {
        if (!samples) {
          samples = feasibilitySamples(operation, ir.types, index, plan.sampleRules,
            [...outcomes].slice(0, maxResultsPerOperation), plan.snapshot, fixtures);
          sampledResults = new Map();
          for (const sample of samples.outcomes) {
            if (sample.value === undefined && sample.type !== 'void') continue;
            if (!sampledResults.has(sample.type)) sampledResults.set(sample.type, []);
            sampledResults.get(sample.type)!.push(sample.value);
          }
        }
        const witness = findWitness(operation, outcome, target, samples, choices, sampledResults?.get(outcome) ?? [],
          index, checkValue, seek, note);
        if (witness) {
          add({ ...row, ...scope, status: 'possible', reason: 'witness', witness });
          continue;
        }
        if (samples.limited || samples.limitedOutcomes.has(outcome) ||
            [...samples.limits].some(value => value !== 'no-values')) note('limit');
      } else if (haveStates) reason = 'limit';
      add({ ...row, ...scope, status: 'unknown', reason });
    }
  }

  for (const severity of ['error', 'warning'] as const) {
    const omitted = countDiagnostics[severity] - 128;
    if (omitted > 0) report.diagnostics.push({ code: 'feasibility.impossible', severity, value: omitted,
      message: 'Других объявленных отказов, исключённых постусловиями, — ' + omitted });
  }
  report.status = !report.total ? 'not-evaluated' : hasLimit || report.unknown ? 'partial' : 'evaluated';
  if (report.status !== 'evaluated') report.reason = !report.total ? 'empty' : hasLimit ? 'limit' : 'unresolved-outcomes';
  return report;
}
