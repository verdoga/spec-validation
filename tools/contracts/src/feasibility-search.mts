import { receiverKey } from './receiver.mjs';
import { prepareCondition, type ConditionEvaluation } from './expression-run.mjs';
import { stateOps } from './expression-operators.mjs';
import { budget, primitive, read, record, unknown } from './expression-values.mjs';
import { fixtureType } from './fixture-values.mjs';
import { sameSnapshot, type EvaluationContext } from './expression-time.mjs';
import { predicate } from './rule-predicate.mjs';
import { valueInvariants, type InvariantIndex, type InvariantViolationCode, type InvariantViolationDetails } from './value-invariants.mjs';
import { protocolOf } from './termination.mjs';
import { timingPolicy } from './timing.mjs';
import { constraintKey } from './feasibility-fixtures.mjs';
import { evaluationLimits, feasibilityCaps as caps, type feasibilityDiagnosis, type FeasibilityLimitCode } from './feasibility-diagnosis.mjs';
import type { Constraints, Operation, Rule, Spec } from './model.mjs';
import { arrayType, type TypeIndex } from './trace-types.mjs';
import type { Spend } from './outcome-solver.mjs';
import type { FeasibilityConditionObservation, FeasibilityReason, FeasibilityWitness } from './feasibility-model.mjs';
import type { ObserveCondition } from './feasibility-observations.mjs';
import type { feasibilitySamples, Transfer } from './feasibility-samples.mjs';

export type Check = ReturnType<typeof prepareCondition>;
export const contextRules = new Set(['atomic', 'call', 'consumes', 'derive', 'flow', 'finally',
  'inputFlow', 'recoveryPlan', 'returnFlow', 'stateFlow', 'waitsFor', 'acquires', 'releases']);
export interface Protocol {
  rule: Rule;
  name: string;
  members: string[];
  known: Set<string>;
  controlled: boolean;
  states: Map<string, Branch>;
}
export interface Branch {
  edges: Rule[];
  allowed?: Rule;
  forbidden?: Rule;
}
export interface Target {
  protocols: Protocol[];
  conditions: Map<Rule, Check>;
  before: Rule[];
  after: Rule[];
  additional: Rule[];
  snapshot?: Rule;
  receiver?: Rule;
}

export const references = (rules: Iterable<Rule>) => [...new Set(rules)].map(({ id, source }) => ({ id, source }));

export function* combinations<T>(domains: readonly (readonly T[])[], limit: number) {
  if (domains.some(items => !items.length)) return;
  const first = domains.map(() => 0);
  const queue = [first], seen = new Set([first.join(',')]);
  for (let i = 0; i < queue.length && i < limit; i++) {
    const current = queue[i];
    yield current.map((choice, index) => domains[index][choice]);
    if (i + 1 === limit) break;
    for (let axis = 0; axis < domains.length; axis++) {
      const next = current[axis] + 1;
      if (next >= domains[axis].length) continue;
      const row = current.with(axis, next), key = row.join(',');
      if (seen.has(key)) continue;
      seen.add(key);
      queue.push(row);
    }
  }
}

class InvalidValue extends Error {
  constructor(readonly code: InvariantViolationCode, readonly rule?: Rule,
      readonly details?: InvariantViolationDetails) { super(code); }
}

const invariantVerdicts = { CONDITION_UNKNOWN: 'unknown', INVALID_CONDITION: 'invalid', INVARIANT_FAILED: 'false' } as const;

export function valueChecker(ir: Pick<Spec, 'rules'>, index: TypeIndex, invariants: InvariantIndex) {
  const check = valueInvariants(ir, index, (code, _message, _step, rule, details) => {
    throw new InvalidValue(code, rule, details);
  }, () => {}, invariants, undefined, true);
  type Verdict = { value: unknown; error?: never } | { error: true; reason?: FeasibilityReason;
    violations?: { rule: Rule; expressionPath?: string; alternative?: string;
      verdict: typeof invariantVerdicts[InvariantViolationCode] }[];
    violationsTruncated?: true; limits?: FeasibilityLimitCode[]; observationThresholds?: Set<number>; invalid?: true };
  const objects = new WeakMap<object, Map<string, Verdict>>();
  const scalars = new Map<string, Verdict>();
  function confirm(value: unknown, type: string, path: string, constraints: Constraints,
      param?: { model: string; name: string }): Verdict {
    const limits: FeasibilityLimitCode[] = [];
    const meter = budget(caps.candidateWork, code => { limits.push(code === 'work' ? 'candidate-value-work' : code); });
    if (!meter.fits(value)) {
      if (meter.exhausted()) limits.push('candidate-value-work');
      return { error: true, reason: 'limit', limits };
    }
    const match = index.normalize(value, type, constraints, path);
    if (match.error !== undefined) return { error: true, reason: match.reason ? 'limit' : undefined,
      ...(match.resource && { limits: [match.resource] }), ...(match.reason && !match.resource && { invalid: true as const }) };
    try { check(match.value, type, path, undefined, param); }
    catch (error) {
      if (!(error instanceof InvalidValue)) throw error;
      const reason = error.code === 'CONDITION_UNKNOWN' ? 'condition-unknown'
        : error.code === 'INVALID_CONDITION' ? 'invalid-condition' : undefined;
      const { expressionPath, evaluation, alternatives } = error.details ?? {};
      const violations = alternatives ? alternatives.entries.map(({ code, ...entry }) => ({ ...entry, verdict: invariantVerdicts[code] }))
        : error.rule ? [{ rule: error.rule, expressionPath, verdict: invariantVerdicts[error.code] }] : undefined;
      const limits = new Set<FeasibilityLimitCode>();
      let observationThresholds: Set<number> | undefined;
      for (const observed of [evaluation, ...(alternatives?.evaluations ?? [])]) {
        if (!observed) continue;
        for (const code of evaluationLimits(observed)) {
          limits.add(code);
          if (code === 'condition-evaluation-observations' && observed.observationLimit !== undefined) {
            (observationThresholds ??= new Set()).add(observed.observationLimit);
          }
        }
      }
      return { error: true, reason, violations, violationsTruncated: alternatives?.truncated,
        ...(limits.size && { limits: [...limits] }), ...(observationThresholds && { observationThresholds }) };
    }
    return { value: match.value };
  }
  return (value: unknown, type: string, path: string, constraints: Constraints = {},
      param?: { model: string; name: string }): Verdict => {
    const direct = param && invariants?.parameters.get(param.model)?.has(param.name);
    let key = type + '\0' + constraintKey(constraints) + (direct ? '\0' + param.model + '\0' + param.name : '');
    const object = value !== null && typeof value === 'object' ? value : undefined;
    if (object && !objects.has(object)) objects.set(object, new Map());
    const memo = object ? objects.get(object)! : scalars;
    if (!object) {
      if (!primitive(value) || typeof value === 'string' && value.length > 4096) {
        return confirm(value, type, path, constraints, param);
      }
      key += '\0' + JSON.stringify(value);
    }
    const cached = memo.get(key);
    if (cached) return cached;
    const result = confirm(value, type, path, constraints, param);
    if (memo.size < (object ? 8 : 4096)) memo.set(key, result);
    return result;
  };
}

function transferredResult(transfers: Transfer[], outcome: string, index: TypeIndex,
    hitLimit: (code?: FeasibilityLimitCode) => void) {
  const memo = new Map<unknown, Map<string, unknown>>();
  const paths = new Map<unknown, Transfer[]>();
  const matches = new WeakMap<object, Map<string, boolean>>();
  function compatible(value: unknown, type: string) {
    if (value === null || typeof value !== 'object') return false;
    if (!matches.has(value)) matches.set(value, new Map());
    const results = matches.get(value)!;
    if (!results.has(type)) {
      const normalized = index.normalize(value, type);
      if (normalized.reason) hitLimit(normalized.resource);
      results.set(type, normalized.error === undefined);
    }
    return results.get(type)!;
  }
  function hasField(raw: unknown, path: string[]) {
    const stack = [{ value: raw, type: outcome, at: 0, branch: false }];
    let remaining = caps.transferWork;
    while (stack.length && remaining-- > 0) {
      const { value, type, at, branch } = stack.pop()!;
      const schema = index.types.get(type);
      if (schema?.kind === 'Union') {
        if (schema.variants.length > remaining) { hitLimit('transfer-field-work'); continue; }
        for (const variant of schema.variants.toReversed()) stack.push({ value, type: variant, at, branch: true });
        continue;
      }
      if (branch && !compatible(value, type)) continue;
      const field = path[at], tuple = schema?.elements;
      let child: string | undefined;
      if (Array.isArray(value) && /^(?:0|[1-9]\d*)$/.test(field) && Number(field) < value.length) {
        child = tuple?.[Number(field)] ?? schema?.element ?? arrayType(type);
      } else if (record(value)) {
        child = index.properties(type).get(field)?.type ?? (schema?.kind === 'Record' ? schema.element : undefined);
      }
      if (!child) continue;
      if (at + 1 === path.length) return true;
      stack.push({ value: (value as Record<string, unknown>)[field], type: child, at: at + 1, branch: false });
    }
    if (stack.length) hitLimit('transfer-field-work');
    return false;
  }
  function assign(root: unknown, path: string[], at: number, value: unknown): unknown {
    if (!record(root) && !Array.isArray(root)) return root;
    const key = path[at];
    const prior = (root as Record<string, unknown>)[key];
    const child = at + 1 === path.length ? value : assign(prior, path, at + 1, value);
    if (child === prior) return root;
    return Array.isArray(root) ? root.with(Number(key), child) : { ...root, [key]: child };
  }
  return (raw: unknown, arg: unknown, old: unknown, after: unknown) => {
    if (!record(raw) && !Array.isArray(raw)) return raw;
    if (!paths.has(raw)) paths.set(raw, transfers.filter(({ to }) => hasField(raw, to)));
    const applicable = paths.get(raw)!;
    if (!applicable.length) return raw;
    const sources = { arg, old: { data: old }, new: { data: after } };
    const values = applicable.map(({ from }) => {
      const value = read(sources, from);
      if (typeof value === 'string' && value.length > caps.transferString) { hitLimit('transfer-string'); return undefined; }
      return primitive(value) ? value : undefined;
    });
    if (values.every(value => value === undefined)) return raw;
    if (!memo.has(raw)) memo.set(raw, new Map());
    const cache = memo.get(raw)!, key = JSON.stringify(values.map(value => value === undefined ? [] : [value]));
    if (!cache.has(key)) cache.set(key, applicable.reduce((result, { to }, i) =>
      values[i] === undefined ? result : assign(result, to, 0, values[i]), raw as unknown));
    return cache.get(key);
  };
}

function view(states: Record<string, string>, data: unknown): Record<string, unknown> {
  const root: Record<string, unknown> = Object.create(null);
  // Как в трассе, отсутствие снимка даёт неизвестное значение, а
  // отсутствующее свойство внутри переданного снимка остаётся отсутствующим.
  Object.defineProperty(root, 'data', { value: data, enumerable: data !== undefined, writable: true });
  for (const [protocol, state] of Object.entries(states)) {
    const parts = protocol.split('.');
    let scope = root;
    for (const part of parts.slice(0, -1)) {
      scope = (scope[part] ??= Object.create(null)) as Record<string, unknown>;
    }
    scope[parts.at(-1)!] = state.slice(protocol.length + 1);
  }
  return root;
}

export function findWitness(operation: Operation, outcome: string, target: Target,
    samples: ReturnType<typeof feasibilitySamples>, choices: string[][], results: unknown[],
    index: TypeIndex, checkValue: ReturnType<typeof valueChecker>, spend: Spend,
    reportReason: (reason: FeasibilityReason) => void, observe: ObserveCondition,
    diagnosis: ReturnType<typeof feasibilityDiagnosis>, entry?: { remainingWork: () => number }): FeasibilityWitness | undefined {
  const { protocols, conditions, before, after, snapshot, receiver, additional } = target;
  if (protocols.some(p => !p.members.length)) return;
  const attemptLimit = caps.attempts;
  const states = [...combinations(choices, attemptLimit + 1)];
  const argCache = new Map<unknown, { arg: Record<string, unknown>; metadata: Record<string, unknown> } | null>();
  const resultCache = new Map<unknown, { value: unknown } | null>();
  const snapshotCache = new Map<unknown, ReturnType<typeof checkValue>>();
  const transfer = transferredResult(samples.transfers, outcome, index, code => {
    reportReason('limit');
    if (code) diagnosis.limit(code, 'transfer');
    else diagnosis.invalid();
  });
  type Phase = FeasibilityConditionObservation['phase'];
  const contextBudget = (phase: Phase) => budget(undefined, code =>
    diagnosis.limit(code === 'work' ? 'context-value-work' : code, phase));
  const scope = (type: unknown, arg: Record<string, unknown>, required: boolean, phase: Phase) => {
    if (typeof type !== 'string') return !required;
    if (required && receiver?.args[0] === type) return true;
    const fields = operation.parameters.filter(p => p.type === type && Object.hasOwn(arg, p.name));
    if (fields.length > 1) return false;
    if (!required) return true;
    if (fields.length !== 1) return false;
    const meter = contextBudget(phase), key = meter.key(arg[fields[0].name]);
    if (meter.exhausted()) diagnosis.limit('context-value-work', phase);
    return key !== unknown;
  };
  const acceptValue = (match: ReturnType<typeof checkValue>, phase: Phase) => {
    if (!match.error) return match;
    if (match.reason) reportReason(match.reason);
    if (match.invalid) diagnosis.invalid();
    for (const code of match.limits ?? []) {
      if (code === 'condition-evaluation-observations' && match.observationThresholds) {
        for (const threshold of match.observationThresholds) diagnosis.limit(code, phase, threshold);
      } else diagnosis.limit(code, phase);
    }
    for (const { expressionPath, ...violation } of match.violations ?? []) {
      observe({ phase, ...violation, expressionPath: expressionPath ?? '$' });
    }
    if (match.violationsTruncated) observe({ truncated: true });
    return null;
  };

  type Trial = ConditionEvaluation & { invalid?: true };
  function test(rule: Rule, ctx: EvaluationContext, trial: Trial, phase: Phase) {
    const check = conditions.get(rule);
    if (check === undefined) {
      if (predicate(rule) === undefined) return true;
      trial.invalid = true;
      reportReason('invalid-condition');
      return false;
    }
    const answer = check.test(ctx, trial, entry?.remainingWork());
    if (trial.work !== undefined && !spend(trial.work)) {
      reportReason('limit');
      return undefined;
    }
    if (answer === unknown) {
      if (entry && trial.limits?.length) reportReason('limit');
      for (const code of evaluationLimits(trial)) diagnosis.limit(code, phase,
        code === 'condition-evaluation-observations' ? trial.observationLimit : undefined);
      reportReason('condition-unknown');
      return undefined;
    }
    return answer === true;
  }

  function check(rule: Rule, ctx: EvaluationContext, phase: Phase, conditional = false) {
    const trial: Trial = {}, answer = test(rule, ctx, trial, phase);
    if (answer === false && !trial.invalid && !conditional) diagnosis.reject();
    if (trial.invalid || answer === undefined || answer === false && !conditional) {
      observe({ phase, rule, expressionPath: trial.path ?? '$',
        verdict: trial.invalid ? 'invalid' : answer === undefined ? 'unknown' : 'false' });
    }
    return answer;
  }

  if (receiver) {
    if (samples.receiver === undefined) { reportReason('no-values'); return; }
    const match = acceptValue(checkValue(samples.receiver, receiver.args[0], 'receiver'), 'receiver');
    if (!match) return;
    const meter = contextBudget('receiver');
    if (receiverKey(match.value, meter) === unknown) {
      reportReason('condition-unknown');
      if (meter.exhausted()) diagnosis.limit('context-value-work', 'receiver');
      return;
    }
  }
  const old = snapshot ? samples.old : [undefined], next = snapshot ? samples.new : [undefined];
  const variants = samples.transfers.length ? [true, false] : [false];
  const dims = [states, samples.args, results, old, next, variants] as readonly (readonly unknown[])[];
  if (dims.some(items => !items.length)) { reportReason('no-values'); return; }
  let attempts = 0;
  for (const [members, rawArg, originalResult, rawOld, rawNew, repair] of combinations(dims, attemptLimit + 1)) {
    if (attempts === attemptLimit) diagnosis.limit('candidate-combinations', 'search');
    if (attempts++ === attemptLimit || !spend(16 + before.length * 4 + after.length * 4 + additional.length * 4 +
        operation.parameters.length + protocols.length)) {
      reportReason('limit');
      return;
    }
    if (!argCache.has(rawArg)) {
      let valid = true;
      const arg: Record<string, unknown> = Object.create(null), metadata: Record<string, unknown> = Object.create(null);
      const row = rawArg as Record<string, unknown>;
      for (const parameter of operation.parameters) {
        const { name, type, optional } = parameter;
        if (!Object.hasOwn(row, name) && optional) continue;
        const path = 'arg.' + name;
        const match = acceptValue(checkValue(row[name], type, path, parameter,
          { model: operation.id + '::parameters', name }), 'argument');
        if (!match) { valid = false; break; }
        arg[name] = match.value;
        metadata[path] = { type };
      }
      argCache.set(rawArg, valid ? { arg, metadata } : null);
    }
    const accepted = argCache.get(rawArg);
    if (!accepted) continue;
    const { arg } = accepted;
    // У локального образца нет псевдонима вызова. Поле origin в самих
    // данных результата не может заменить этот источник.
    const metadata = entry ? { ...accepted.metadata } : { ...accepted.metadata, result: { type: outcome, origin: unknown } };
    const rawResult = repair ? transfer(originalResult, rawArg, rawOld, rawNew) : originalResult;
    if (!resultCache.has(rawResult)) {
      const match = outcome === 'void' ? { value: undefined } : acceptValue(checkValue(rawResult, outcome, 'result'), 'result');
      resultCache.set(rawResult, match);
    }
    const result = resultCache.get(rawResult);
    if (!result) continue;
    const { value } = result;
    let beforeData: unknown, afterData: unknown;
    if (snapshot) {
      const [type, key] = snapshot.args;
      if (key !== undefined && !scope(key, arg, true, 'snapshot-before')) {
        reportReason('condition-unknown');
        observe({ phase: 'snapshot-before', rule: snapshot, verdict: 'scope-unavailable' });
        continue;
      }
      const normalized = (raw: unknown, phase: 'old' | 'new') => {
        const stage = phase === 'old' ? 'snapshot-before' : 'snapshot-after';
        if (!snapshotCache.has(raw)) snapshotCache.set(raw, checkValue(raw, type, phase + '.data'));
        return acceptValue(snapshotCache.get(raw)!, stage);
      };
      const prior = normalized(rawOld, 'old'), following = normalized(rawNew, 'new');
      if (!prior || !following) continue;
      beforeData = prior.value;
      afterData = following.value;
      Object.assign(metadata, { 'old.data': { type: fixtureType(beforeData) ?? type },
        'new.data': { type: fixtureType(afterData) ?? type } });
    }

    const initial: Record<string, string> = Object.create(null), following: Record<string, string> = Object.create(null);
    const selected: Rule[] = [];
    for (const [i, member] of (members as string[]).entries()) {
      initial[protocols[i].name] = following[protocols[i].name] = member;
    }
    const previous = view(initial, beforeData);
    const ctx: EvaluationContext = { event: operation.id, arg, result: value, metadata,
      old: previous, state: previous, assignable: index.assignable };
    if (!before.every(rule => check(rule, ctx, 'before') === true)) continue;
    let valid = true;
    for (const protocol of protocols) {
      const { rule, name } = protocol, member = initial[name];
      const branch = protocol.states.get(member);
      if (branch?.forbidden) { valid = false; break; }
      const multiple = rule.args[2]?.instances === true;
      if (!scope(rule.args[1], arg, multiple, 'state')) {
        reportReason('condition-unknown');
        observe({ phase: 'state', rule, verdict: 'scope-unavailable', protocol: name, from: member });
        valid = false;
        break;
      }
      if (!protocol.controlled && !branch?.allowed) continue;
      if (!branch?.edges.length) { reportReason('missing-transition'); valid = false; break; }
      let edge: Rule | undefined;
      const rejected: { rule: Rule; trial: Trial }[] = [];
      for (const candidate of branch.edges) {
        if (!spend(8)) { reportReason('limit'); return; }
        const trial: Trial = {}, answer = test(candidate, ctx, trial, 'guard');
        if (answer === undefined) {
          observe({ phase: 'guard', rule: candidate, verdict: 'unknown', expressionPath: trial.path ?? '$',
            protocol: name, from: member, to: candidate.args[1] });
          valid = false;
          break;
        }
        if (!answer) rejected.push({ rule: candidate, trial });
        else if (edge) {
          diagnosis.reject();
          observe({ phase: 'guard', rule: edge, otherRule: candidate, verdict: 'overlapping-guards',
            expressionPath: predicate(edge) === undefined ? undefined : '$', protocol: name, from: member, to: edge.args[1] });
          valid = false;
          break;
        } else edge = candidate;
      }
      if (!valid) break;
      if (!edge) {
        if (rejected.length && rejected.every(({ trial }) => !trial.invalid)) diagnosis.reject();
        for (const { rule, trial } of rejected) observe({ phase: 'guard', rule,
          verdict: trial.invalid ? 'invalid' : 'false', expressionPath: trial.path ?? '$',
          protocol: name, from: member, to: rule.args[1] });
        valid = false;
        break;
      }
      following[name] = edge.args[1];
      selected.push(edge);
    }
    if (!valid) continue;
    const updated = view(following, afterData);
    const relations = { ...ctx, new: updated }, post = { ...relations, state: updated };
    if (!after.every(rule => check(rule, post, 'after') === true)) continue;
    const error = index.types.get(outcome)?.error;
    for (const rule of additional) {
      if (rule.kind === 'returnFlow' && rule.args[2] !== outcome) continue;
      // Как в трассе, охраны связей видят прежнее state и доступный new.
      const afterCall = rule.kind === 'stateFlow' || timingPolicy(rule.kind);
      const enabled = check(rule, afterCall ? post : relations, 'obligation', true);
      if (enabled === false) continue;
      if (enabled === undefined) { valid = false; break; }
      if (rule.kind === 'atomic') {
        if (!snapshot || snapshot.args[0] !== rule.args[0] || !error) continue;
        const meter = contextBudget('obligation'), unchanged = sameSnapshot(beforeData, afterData, meter);
        if (unchanged === true) continue;
        if (unchanged === unknown) reportReason('limit');
        if (meter.exhausted()) diagnosis.limit('context-value-work', 'obligation');
        if (unchanged === false) diagnosis.reject();
        observe({ phase: 'obligation', rule, verdict: unchanged === unknown ? 'unknown' : 'snapshot-changed' });
      } else {
        // Чистая охрана ресурса или события должна вычисляться, но её
        // истинность не требует дочернего вызова или наблюдения ресурса.
        if (!contextRules.has(rule.kind) && !timingPolicy(rule.kind)) continue;
        reportReason('additional-obligations');
        observe({ phase: 'obligation', rule, verdict: 'obligation-required',
          expressionPath: predicate(rule) === undefined ? undefined : '$' });
      }
      valid = false;
      break;
    }
    if (!valid) continue;

    return {
      arg: rawArg as Record<string, unknown>, result: { type: outcome, ...(outcome !== 'void' && { value: rawResult }) },
      ...(receiver && { receiver: samples.receiver }),
      ...(protocols.length && { states: initial, afterStates: following }),
      ...(selected.length && { guards: references(selected) }),
      ...(snapshot && { snapshot: { type: snapshot.args[0], old: rawOld, new: rawNew } }),
    };
  }
}

export const statePath = (op: string, arg: unknown) => {
  if (typeof arg !== 'string') return;
  if (stateOps.has(op)) return protocolOf(arg);
  if (op === 'path') return /^(?:state|old|new)\.(.+)$/.exec(arg)?.[1];
  if (op === 'old' || op === 'new' || op === 'changed' || op === 'unchanged') return arg;
};
