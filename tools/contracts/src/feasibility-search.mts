import { prepareCondition } from './expression-run.mjs';
import { budget, primitive, read, record, unknown } from './expression-values.mjs';
import { fixtureType } from './fixture-values.mjs';
import { sameSnapshot, type EvaluationContext } from './expression-time.mjs';
import { predicate } from './rule-predicate.mjs';
import { valueInvariants, type InvariantIndex } from './value-invariants.mjs';
import { protocolOf } from './termination.mjs';
import { timingPolicy } from './timing.mjs';
import { constraintKey } from './feasibility-fixtures.mjs';
import type { Constraints, Operation, Rule, Spec } from './model.mjs';
import { arrayType, type TypeIndex } from './trace-types.mjs';
import type { Spend } from './outcome-solver.mjs';
import type { FeasibilityReason, FeasibilityWitness } from './feasibility-model.mjs';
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
  constructor(readonly code: string) { super(code); }
}

export function valueChecker(ir: Spec, index: TypeIndex, invariants: InvariantIndex) {
  const check = valueInvariants(ir, index, code => { throw new InvalidValue(code); }, () => {}, invariants);
  type Verdict = { value: unknown; error?: never } | { error: true; reason?: FeasibilityReason };
  const objects = new WeakMap<object, Map<string, Verdict>>();
  const scalars = new Map<string, Verdict>();
  function confirm(value: unknown, type: string, path: string, constraints: Constraints,
      param?: { model: string; name: string }): Verdict {
    if (!budget(24_000).fits(value)) return { error: true, reason: 'limit' };
    const match = index.normalize(value, type, constraints, path);
    if (match.error !== undefined) return { error: true, reason: match.reason ? 'limit' : undefined };
    try { check(match.value, type, path, undefined, param); }
    catch (error) {
      if (!(error instanceof InvalidValue)) throw error;
      if (error.code === 'CONDITION_UNKNOWN') return { error: true, reason: 'condition-unknown' };
      if (error.code === 'INVALID_CONDITION') return { error: true, reason: 'invalid-condition' };
      return { error: true };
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

function transferredResult(transfers: Transfer[], outcome: string, index: TypeIndex, hitLimit: () => void) {
  const memo = new Map<unknown, Map<string, unknown>>();
  const paths = new Map<unknown, Transfer[]>();
  const matches = new WeakMap<object, Map<string, boolean>>();
  function compatible(value: unknown, type: string) {
    if (value === null || typeof value !== 'object') return false;
    if (!matches.has(value)) matches.set(value, new Map());
    const results = matches.get(value)!;
    if (!results.has(type)) {
      const normalized = index.normalize(value, type);
      if (normalized.reason) hitLimit();
      results.set(type, normalized.error === undefined);
    }
    return results.get(type)!;
  }
  function hasField(raw: unknown, path: string[]) {
    const stack = [{ value: raw, type: outcome, at: 0, branch: false }];
    let remaining = 64;
    while (stack.length && remaining-- > 0) {
      const { value, type, at, branch } = stack.pop()!;
      const schema = index.types.get(type);
      if (schema?.kind === 'Union') {
        if (schema.variants.length > remaining) { hitLimit(); continue; }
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
    if (stack.length) hitLimit();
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
      if (typeof value === 'string' && value.length > 1024) { hitLimit(); return undefined; }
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
    reportReason: (reason: FeasibilityReason) => void): FeasibilityWitness | undefined {
  const { protocols, conditions, before, after, snapshot, additional } = target;
  if (protocols.some(p => !p.members.length)) return;
  const attemptLimit = 192;
  const states = [...combinations(choices, attemptLimit + 1)];
  const argCache = new Map<unknown, { arg: Record<string, unknown>; metadata: Record<string, unknown> } | null>();
  const resultCache = new Map<unknown, { value: unknown } | null>();
  const snapshotCache = new Map<unknown, { value: unknown } | null>();
  const transfer = transferredResult(samples.transfers, outcome, index, () => reportReason('limit'));
  const scope = (type: unknown, arg: Record<string, unknown>, required: boolean) => {
    if (typeof type !== 'string') return !required;
    const fields = operation.parameters.filter(p => p.type === type && Object.hasOwn(arg, p.name));
    if (fields.length > 1) return false;
    if (!required) return true;
    return fields.length === 1 && budget().key(arg[fields[0].name]) !== unknown;
  };
  const validate = (value: unknown, type: string, path: string, constraints: Constraints = {},
      param?: { model: string; name: string }) => {
    const match = checkValue(value, type, path, constraints, param);
    if (match.error) {
      if (match.reason) reportReason(match.reason);
      return null;
    }
    return match;
  };

  function test(rule: Rule, ctx: EvaluationContext) {
    const check = conditions.get(rule);
    if (check === undefined) {
      if (predicate(rule) === undefined) return true;
      reportReason('invalid-condition');
      return false;
    }
    const answer = check.test(ctx);
    if (answer === unknown) {
      reportReason('condition-unknown');
      return undefined;
    }
    return answer === true;
  }

  const old = snapshot ? samples.old : [undefined], next = snapshot ? samples.new : [undefined];
  const variants = samples.transfers.length ? [true, false] : [false];
  const dims = [states, samples.args, results, old, next, variants] as readonly (readonly unknown[])[];
  if (dims.some(items => !items.length)) { reportReason('no-values'); return; }
  let attempts = 0;
  for (const [members, rawArg, originalResult, rawOld, rawNew, repair] of combinations(dims, attemptLimit + 1)) {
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
        const match = validate(row[name], type, path, parameter, { model: operation.id + '::parameters', name });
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
    const metadata = { ...accepted.metadata, result: { type: outcome, origin: unknown } };
    const rawResult = repair ? transfer(originalResult, rawArg, rawOld, rawNew) : originalResult;
    if (!resultCache.has(rawResult)) {
      const match = outcome === 'void' ? { value: undefined } : validate(rawResult, outcome, 'result');
      resultCache.set(rawResult, match);
    }
    const result = resultCache.get(rawResult);
    if (!result) continue;
    const { value } = result;
    let beforeData: unknown, afterData: unknown;
    if (snapshot) {
      const [type, key] = snapshot.args;
      if (key !== undefined && !scope(key, arg, true)) { reportReason('condition-unknown'); continue; }
      const normalized = (raw: unknown, phase: string) => {
        if (!snapshotCache.has(raw)) snapshotCache.set(raw, validate(raw, type, phase + '.data'));
        return snapshotCache.get(raw);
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
    if (!before.every(rule => test(rule, ctx) === true)) continue;
    let valid = true;
    for (const protocol of protocols) {
      const { rule, name } = protocol, member = initial[name];
      const branch = protocol.states.get(member);
      if (branch?.forbidden) { valid = false; break; }
      const multiple = rule.args[2]?.instances === true;
      if (!scope(rule.args[1], arg, multiple)) { reportReason('condition-unknown'); valid = false; break; }
      if (!protocol.controlled && !branch?.allowed) continue;
      if (!branch?.edges.length) { reportReason('missing-transition'); valid = false; break; }
      const possible: Rule[] = [];
      for (const edge of branch.edges) {
        if (!spend(8)) { reportReason('limit'); return; }
        const answer = test(edge, ctx);
        if (answer === undefined) { valid = false; break; }
        if (answer) possible.push(edge);
        if (possible.length > 1) { valid = false; break; }
      }
      if (!valid || possible.length !== 1) { valid = false; break; }
      const [edge] = possible;
      following[name] = edge.args[1];
      selected.push(edge);
    }
    if (!valid) continue;
    const updated = view(following, afterData);
    const relations = { ...ctx, new: updated }, post = { ...relations, state: updated };
    if (!after.every(rule => test(rule, post) === true)) continue;
    const error = index.types.get(outcome)?.error;
    for (const rule of additional) {
      if (rule.kind === 'returnFlow' && rule.args[2] !== outcome) continue;
      // Как в трассе, охраны связей видят прежнее state и доступный new.
      const afterCall = rule.kind === 'stateFlow' || timingPolicy(rule.kind);
      const enabled = test(rule, afterCall ? post : relations);
      if (enabled === false) continue;
      if (enabled === undefined) { valid = false; break; }
      if (rule.kind === 'atomic') {
        if (!snapshot || snapshot.args[0] !== rule.args[0] || !error) continue;
        const unchanged = sameSnapshot(beforeData, afterData, budget());
        if (unchanged === true) continue;
        if (unchanged === unknown) reportReason('limit');
      } else {
        // Чистая охрана ресурса или события должна вычисляться, но её
        // истинность не требует дочернего вызова или наблюдения ресурса.
        if (!contextRules.has(rule.kind) && !timingPolicy(rule.kind)) continue;
        reportReason('additional-obligations');
      }
      valid = false;
      break;
    }
    if (!valid) continue;

    return {
      arg: rawArg as Record<string, unknown>, result: { type: outcome, ...(outcome !== 'void' && { value: rawResult }) },
      ...(protocols.length && { states: initial, afterStates: following }),
      ...(selected.length && { guards: references(selected) }),
      ...(snapshot && { snapshot: { type: snapshot.args[0], old: rawOld, new: rawNew } }),
    };
  }
}

export const statePath = (op: string, arg: unknown) => {
  if (typeof arg !== 'string') return;
  if (op === 'inState' || op === 'entered' || op === 'exited') return protocolOf(arg);
  if (op === 'path') return /^(?:state|old|new)\.(.+)$/.exec(arg)?.[1];
  if (op === 'old' || op === 'new' || op === 'changed' || op === 'unchanged') return arg;
};
