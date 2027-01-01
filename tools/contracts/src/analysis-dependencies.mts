import { conditionKeys, falseCondition, pathAncestors, protocolOfState, readAnalysis, syntacticPaths,
  type Reads } from './analysis-reads.mjs';
import { ruleSignatures, valueSignatures } from './analysis-signatures.mjs';
import { collectionExpr, sitePath } from './iterations.mjs';
import { recoveryPlan, recoverySites } from './recovery-plan.mjs';
import { predicate } from './rule-predicate.mjs';
import { stateFlow, stateFlowSlot } from './state-flow.mjs';
import { timingPolicy } from './timing.mjs';
import type { FocusReport } from './analysis-focus.mjs';
import type { Operation, Rule, Spec } from './model.mjs';

export const annotationKinds = new Set(['requires', 'ensures', 'invariant']);
const guarded = new Set(['transition', 'call', 'flow', 'derive', 'inputFlow', 'returnFlow', 'stateFlow']);
const operationRelations = new Set(['finally', 'forbids', 'waitsFor', 'compensates']);
const ordering = new Set(['call', 'flow', 'derive', 'parallel', 'join']);

export function operationOfRule(rule: Rule, operations: ReadonlyMap<string, Operation>) {
  if (rule.kind === 'protocol') return;
  if (rule.subject) {
    const model = rule.subject.model;
    if (model?.endsWith('::parameters')) {
      const owner = model.slice(0, -'::parameters'.length);
      if (operations.has(owner)) return owner;
    }
    return;
  }
  if (operations.has(rule.owner)) return rule.owner;
}

interface Context {
  operations: ReadonlyMap<string, Operation>;
  byOwner: ReadonlyMap<string, Rule[]>;
  picked: ReadonlySet<Rule>;
  scope: FocusReport['scope'];
  topology?: string;
}

export function focusDependencies(ir: Spec, { operations, byOwner, picked, scope, topology }: Context) {
  const checked = new Set(picked), visible = new Set<string>(), protocols = new Set<string>(), resourceFacts = new Set<Rule>();
  const behavior = Map.groupBy(ir.rules, rule => rule.kind);
  const modelSnapshots = Map.groupBy(behavior.get('snapshot') ?? [], rule => rule.args[0]);
  const protocolRules = Map.groupBy(behavior.get('protocol') ?? [], rule => rule.owner);
  const protocolNames = new Set(protocolRules.keys());
  const expressionReads = new Map<Rule, Reads>(), collections = new Map<Rule, Reads>();
  const ruleSignature = ruleSignatures(), conditionSignature = valueSignatures();
  const readExpression = readAnalysis(ir, operations, protocolRules, (owner, site) => calls(owner).get(site)?.at(-1));
  interface OrderDependencies {
    sites: Map<string, Rule[]>;
    derives: Map<string, Rule[]>;
    visitedSites: Set<string>;
    visitedCallees: Set<string>;
  }
  const orderByOwner = new Map<string, OrderDependencies>();
  const kindsByOwner = new Map<string, Map<string, Rule[]>>(), annotationsByOwner = new Map<string, Rule[]>();
  const callsByOwner = new Map<string, Map<string, Rule[]>>(), calleesByOwner = new Map<string, Map<string, Rule[]>>();
  const sequencesByOwner = new Map<string, Map<string, Rule[]>>(), protocolPrefixes = new Map<string, string[]>();
  const visitedPairs = new Set<string>(), visitedModels = new Set<string>();
  const visitedPreconditions = new Set<string>(), visitedParameters = new Set<string>();
  const fullOwner = scope.kind === 'operation' ? scope.operation : undefined;

  function add(rows?: Iterable<Rule>) {
    for (const row of rows ?? []) checked.add(row);
  }
  function showOperation(id: string) {
    if (!operations.has(id) || visible.has(id)) return;
    visible.add(id);
    add(local(id, 'receiver'));
  }
  function useProtocol(name: string) {
    if (!protocolNames.has(name) || protocols.has(name)) return;
    protocols.add(name);
    add(protocolRules.get(name));
  }
  function local(owner: string, kind: string) {
    let index = kindsByOwner.get(owner);
    if (!index) kindsByOwner.set(owner, index = Map.groupBy(byOwner.get(owner) ?? [], rule => rule.kind));
    return index.get(kind) ?? [];
  }
  function annotations(owner: string) {
    let rows = annotationsByOwner.get(owner);
    if (!rows) annotationsByOwner.set(owner, rows = (byOwner.get(owner) ?? [])
      .filter(rule => !rule.subject && annotationKinds.has(rule.kind)));
    return rows;
  }
  function useAnnotations(owner: string) {
    if (visitedPreconditions.has(owner) || owner === fullOwner) return;
    visitedPreconditions.add(owner);
    add(annotations(owner));
  }
  function parameterInvariants(owner: string) {
    if (visitedParameters.has(owner)) return;
    visitedParameters.add(owner);
    for (const parameter of operations.get(owner)?.parameters ?? []) {
      add(local(owner + '::parameters.' + parameter.name, 'invariant'));
    }
  }
  function footprint(rule: Rule) {
    let result = expressionReads.get(rule);
    if (!result) {
      result = readExpression(timingPolicy(rule.kind) ? rule.args[0] : predicate(rule), rule);
      expressionReads.set(rule, result);
    }
    return result;
  }
  function collectionFootprint(rule: Rule) {
    let result = collections.get(rule);
    if (!result) {
      result = readExpression(collectionExpr(rule.args[2]?.forEach), rule);
      collections.set(rule, result);
    }
    return result;
  }
  function indexRule(index: Map<string, Rule[]>, key: string, rule: Rule) {
    const rows = index.get(key);
    if (rows) rows.push(rule);
    else index.set(key, [rule]);
  }
  type ConditionPhase = 'requires' | 'ensures' | 'subject';
  type Links = Map<string, Set<Rule>>;
  interface ConditionIndex {
    unresolved: Map<Rule, Set<string>>;
    syntax: Links;
    resolved: Links;
    visited: Set<Rule>;
    candidates?: Rule[];
  }
  const conditionIndexes = new Map<string, ConditionIndex>(), termsByRule = new Map<Rule, Set<string>>();
  const subjectKey = ({ subject }: Rule) => subject && JSON.stringify([subject.kind, subject.model, subject.name, subject.type]);
  function terms(rule: Rule) {
    let keys = termsByRule.get(rule);
    if (!keys) termsByRule.set(rule, keys = conditionKeys(predicate(rule), conditionSignature));
    return keys;
  }
  const pathKey = (kind: 'exact' | 'below', path: string, owner?: string) =>
    owner === undefined ? kind + ':' + path : kind + ':' + JSON.stringify([owner, path]);
  function pathKeys(paths: Iterable<string>, owner?: string) {
    const keys = new Set<string>();
    for (const path of paths) {
      keys.add(pathKey('exact', path, owner));
      for (const ancestor of pathAncestors(path)) keys.add(pathKey('below', ancestor, owner));
    }
    return keys;
  }
  function queryKeys(path: string, owner?: string) {
    const keys = [pathKey('below', path, owner)];
    for (const ancestor of pathAncestors(path)) if (ancestor !== path) keys.push(pathKey('exact', ancestor, owner));
    return keys;
  }
  function indexLinks(index: Links, row: Rule, keys: Iterable<string>) {
    for (const key of keys) {
      let rows = index.get(key);
      if (!rows) index.set(key, rows = new Set());
      rows.add(row);
    }
  }
  function relatedConditions(seed: Rule, phase: ConditionPhase) {
    const subject = subjectKey(seed), key = JSON.stringify([seed.owner, phase, subject]);
    let index = conditionIndexes.get(key);
    if (!index) {
      const candidates = phase === 'subject' ? local(seed.owner, 'invariant').filter(row => subjectKey(row) === subject) :
        annotations(seed.owner).filter(row => row.kind === phase || row.kind === 'invariant');
      add(candidates.filter(row => falseCondition(predicate(row))));
      conditionIndexes.set(key, index = { unresolved: new Map(), syntax: new Map(), resolved: new Map(),
        visited: new Set(), candidates });
    }
    if (!terms(seed).size && !footprint(seed).paths.size) return;
    if (index.candidates) {
      for (const row of index.candidates) {
        const expr = predicate(row), paths = pathKeys(syntacticPaths(expr));
        index.unresolved.set(row, paths);
        indexLinks(index.syntax, row, paths);
        indexLinks(index.resolved, row, terms(row));
      }
      index.candidates = undefined;
    }
    const { unresolved, syntax, resolved, visited } = index;
    const pending: Rule[] = [];
    function removeSyntax(row: Rule) {
      for (const key of unresolved.get(row) ?? []) syntax.get(key)?.delete(row);
      unresolved.delete(row);
    }
    function enqueue(row: Rule) {
      if (visited.has(row)) return;
      visited.add(row);
      removeSyntax(row);
      pending.push(row);
      checked.add(row);
    }
    function refine(key: string) {
      // Уточняем синтаксического кандидата один раз. Остальные запросы
      // пользуются уже раскрытыми путями или сразу находят конъюнкт.
      for (const row of syntax.get(key) ?? []) {
        removeSyntax(row);
        for (const [path, owners] of footprint(row).paths) {
          for (const owner of owners) indexLinks(resolved, row, pathKeys([path], owner));
        }
      }
    }
    function follow(key: string) {
      for (const row of resolved.get(key) ?? []) enqueue(row);
      resolved.delete(key);
    }
    enqueue(seed);
    for (const row of pending) {
      for (const [path, owners] of footprint(row).paths) {
        for (const key of queryKeys(path)) refine(key);
        for (const owner of owners) for (const key of queryKeys(path, owner)) follow(key);
      }
      for (const key of terms(row)) follow(key);
    }
  }
  function calls(owner: string) {
    let index = callsByOwner.get(owner);
    if (!index) callsByOwner.set(owner, index = Map.groupBy(local(owner, 'call'), rule => rule.args[0]));
    return index;
  }
  function callees(owner: string, callee: string) {
    let index = calleesByOwner.get(owner);
    if (!index) calleesByOwner.set(owner, index = Map.groupBy(local(owner, 'call'), rule => rule.args[1]));
    return index.get(callee) ?? [];
  }
  function sequence(owner: string, path: string) {
    let index = sequencesByOwner.get(owner);
    if (!index) sequencesByOwner.set(owner, index = Map.groupBy(local(owner, 'call'), rule => rule.args[2]?.sequence));
    return index.get(path) ?? [];
  }
  function useStepPath(owner: string, path: unknown) {
    if (typeof path !== 'string' || !/^(?:steps|history)\./.test(path)) return;
    const sites = calls(owner), match = sitePath(path, site => sites.has(site));
    if (match) add(sites.get(match.site));
  }
  function orderedSites(rule: Rule, indexOnly = false) {
    const { kind, owner, args: [a, b, c] } = rule;
    if (kind === 'parallel' || kind === 'join') return [a, b];
    if (kind === 'flow' || kind === 'derive') return [a, c];
    const options = c ?? {}, sites = calls(owner);
    const sources = new Set([a, options.after]);
    if (typeof options.sequence === 'string') {
      const source = sitePath(options.sequence, site => sites.has(site));
      if (source) sources.add(source.site);
    }
    if (options.forEach !== undefined) {
      const syntax = indexOnly ? syntacticPaths(collectionExpr(options.forEach)) : undefined;
      let resolve = !syntax;
      for (const path of syntax ?? []) if (/^(?:steps|history)(?:\.|$)/.test(path)) {
        const source = sitePath(path, site => sites.has(site));
        if (source) sources.add(source.site);
        else resolve = true;
      }
      if (resolve) for (const [path, owners] of collectionFootprint(rule).paths) if (owners.has(owner)) {
        const source = sitePath(path, site => sites.has(site));
        if (source) sources.add(source.site);
      }
    }
    return [...sources];
  }
  function orderNeighbors(rule: Rule) {
    const { owner } = rule;
    if (owner === fullOwner) return;
    let index = orderByOwner.get(owner);
    if (!index) {
      orderByOwner.set(owner, index = { sites: new Map(), derives: new Map(), visitedSites: new Set(), visitedCallees: new Set() });
      for (const row of byOwner.get(owner) ?? []) if (ordering.has(row.kind)) {
        for (const site of orderedSites(row, true)) if (typeof site === 'string') indexRule(index.sites, site, row);
        if (row.kind === 'derive') indexRule(index.derives, row.args[4], row);
      }
    }
    for (const site of orderedSites(rule)) if (typeof site === 'string' && !index.visitedSites.has(site)) {
      index.visitedSites.add(site);
      add(index.sites.get(site));
    }
    const callee: unknown = rule.kind === 'call' ? rule.args[1] : rule.kind === 'derive' ? rule.args[4] : undefined;
    if (typeof callee === 'string' && index.derives.has(callee) && !index.visitedCallees.has(callee)) {
      index.visitedCallees.add(callee);
      add(index.derives.get(callee));
      add(callees(owner, callee));
    }
  }

  for (const name of protocolNames) {
    for (let end = name.lastIndexOf('.'); end > 0; end = name.lastIndexOf('.', end - 1)) {
      const prefix = name.slice(0, end), list = protocolPrefixes.get(prefix);
      if (list) list.push(name);
      else protocolPrefixes.set(prefix, [name]);
    }
  }
  const resourcePairs = {
    acquires: Map.groupBy(behavior.get('acquires') ?? [], rule => rule.args[0]),
    releases: Map.groupBy(behavior.get('releases') ?? [], rule => rule.args[0]),
  };
  const statePairs = new Map<string, Rule[]>();
  for (const rule of behavior.get('stateFlow') ?? []) {
    const flow = stateFlow(rule), model = local(rule.owner, 'snapshot').at(-1)?.args[0];
    if (!flow || model === undefined) continue;
    const key = stateFlowSlot(model, flow.state);
    const rows = statePairs.get(key);
    if (rows) rows.push(rule);
    else statePairs.set(key, [rule]);
  }
  if (scope.operation) showOperation(scope.operation);
  if (scope.protocol) useProtocol(scope.protocol);
  if (scope.kind === 'operation') parameterInvariants(scope.operation!);
  if (scope.state && scope.operation) {
    add(local(scope.operation, 'outcome').filter(rule => rule.args[0] === scope.state &&
      (scope.outcome === undefined || rule.args[1] === scope.outcome)));
    add(local(scope.operation, 'transition').filter(rule => rule.args[0] === scope.state &&
      (scope.outcome === undefined || rule.args[2] === scope.outcome)));
    useAnnotations(scope.operation);
    parameterInvariants(scope.operation);
  }
  if (topology) {
    for (const kind of ['transition', 'outcome']) {
      add(behavior.get(kind)?.filter(rule => typeof rule.args[0] === 'string' && protocolOfState(rule.args[0]) === topology));
    }
  }

  const snapshotsInContext = new Set<string>();
  let checkedData = false;
  function useSnapshot(owner: string) {
    if (snapshotsInContext.has(owner)) return;
    snapshotsInContext.add(owner);
    const localSnapshots = local(owner, 'snapshot');
    if (!localSnapshots.length) return;
    add(localSnapshots);
    for (const row of localSnapshots) {
      const model = row.args[0];
      if (!visitedModels.has(model)) {
        visitedModels.add(model);
        const siblings = modelSnapshots.get(model);
        add(siblings);
        for (const sibling of siblings ?? []) add(local(sibling.owner, 'receiver'));
      }
    }
    if (!checkedData) {
      checkedData = true;
      useProtocol('data');
      for (const name of protocolPrefixes.get('data') ?? []) useProtocol(name);
    }
  }

  const visitedSequences = new Map<string, Set<string>>(), visitedRecovery = new Set<string>();
  const forbidsByOwner = new Map<string, Map<string, Rule[]>>(), visitedForbids = new Map<string, Set<string>>();
  function useForbids(owner: string, callee: string) {
    if (owner === fullOwner || scope.rule === undefined) return;
    let seen = visitedForbids.get(owner);
    if (!seen) visitedForbids.set(owner, seen = new Set());
    if (seen.has(callee)) return;
    seen.add(callee);
    let index = forbidsByOwner.get(owner);
    if (!index) forbidsByOwner.set(owner, index = Map.groupBy(local(owner, 'forbids'), rule => rule.args[0]));
    add(index.get(callee));
  }

  for (const rule of checked) {
    const { owner, kind, args: [a, b, c] } = rule;
    showOperation(operationOfRule(rule, operations) ?? owner);
    const dependencies = footprint(rule);
    for (const { paths, events } of kind === 'call' && c?.forEach !== undefined ?
      [dependencies, collectionFootprint(rule)] : [dependencies]) {
      for (const event of events) showOperation(event);
      for (const [path, owners] of paths) {
        if (/^(?:steps|history)\./.test(path)) {
          for (const event of owners) if (event !== fullOwner) useStepPath(event, path);
          continue;
        }
        const location = /^(state|old|new)\.(.+)$/.exec(path);
        if (!location) continue;
        const [, phase, name] = location;
        if (phase !== 'state' && /^data(?:\.|$)/.test(name)) for (const event of owners) useSnapshot(event);
        useProtocol(name);
        // Родительское пространство имён тоже может быть операндом.
        if (!protocolNames.has(name)) for (const id of protocolPrefixes.get(name) ?? []) useProtocol(id);
      }
    }
    if (kind === 'protocol') useProtocol(owner);
    if (kind === 'snapshot' && picked.has(rule)) useSnapshot(owner);
    if (kind === 'transition' || kind === 'outcome') {
      if (typeof a === 'string') useProtocol(protocolOfState(a));
      if (kind === 'transition' && typeof b === 'string') useProtocol(protocolOfState(b));
      useSnapshot(owner);
      parameterInvariants(owner);
      useAnnotations(owner);
    }
    if (kind === 'call') {
      showOperation(b);
      if (picked.has(rule)) useForbids(owner, b);
      if (owner !== fullOwner && typeof c?.sequence === 'string') {
        let seen = visitedSequences.get(owner);
        if (!seen) visitedSequences.set(owner, seen = new Set());
        if (!seen.has(c.sequence)) add(sequence(owner, c.sequence));
        seen.add(c.sequence);
        useStepPath(owner, c.sequence);
      }
      if (c?.observed !== undefined || c?.forEach !== undefined) useSnapshot(owner);
    }
    if (ordering.has(kind)) orderNeighbors(rule);
    if (owner !== fullOwner && (kind === 'inputFlow' || kind === 'returnFlow')) add(calls(owner).get(kind === 'inputFlow' ? b : a));
    if (kind === 'derive') showOperation(rule.args[4]);
    if (operationRelations.has(kind)) {
      showOperation(a);
      if (owner !== fullOwner && picked.has(rule) && (kind === 'finally' || kind === 'forbids')) add(callees(owner, a));
    }
    if (kind === 'acquires' || kind === 'releases') {
      const match = kind === 'acquires' ? 'releases' : 'acquires';
      const counterpart = resourcePairs[match].get(a)?.[0];
      if (counterpart) resourceFacts.add(counterpart);
    }
    if (kind === 'stateFlow') {
      useSnapshot(owner);
      const flow = stateFlow(rule), model = local(owner, 'snapshot').at(-1)?.args[0];
      if (flow && model !== undefined) {
        const pair = stateFlowSlot(model, flow.state);
        if (!visitedPairs.has(pair)) add(statePairs.get(pair));
        visitedPairs.add(pair);
        useStepPath(owner, flow.value);
      }
    }
    if (kind === 'recoveryPlan') {
      useSnapshot(owner);
      if (!visitedRecovery.has(owner)) {
        visitedRecovery.add(owner);
        add(local(owner, 'recoveryPlan'));
      }
      const plan = recoveryPlan(a);
      if (typeof plan !== 'string') for (const { site } of recoverySites(plan)) add(calls(owner).get(site));
    }
    if (owner !== fullOwner && guarded.has(kind) && kind !== 'transition' && !visitedPreconditions.has(owner) &&
      (picked.has(rule) || predicate(rule) !== undefined)) {
      // Предусловия задают фоновую совместность охраны. Независимое правило
      // того же владельца не проверяем повторно для единственной охраны.
      relatedConditions(rule, 'requires');
    }
    if (scope.kind === 'rule' && picked.has(rule) && annotationKinds.has(kind)) {
      if (rule.subject) relatedConditions(rule, 'subject');
      else {
        if (kind !== 'ensures') relatedConditions(rule, 'requires');
        if (kind !== 'requires') relatedConditions(rule, 'ensures');
      }
    }
    if (scope.kind === 'rule' && picked.has(rule) && kind !== 'recoveryPlan') {
      const signature = ruleSignature(rule);
      if (signature !== undefined) add(local(owner, kind).filter(row => ruleSignature(row, signature) !== undefined));
    }
  }
  return { operations: visible, protocols, resourceFacts, rules: ir.rules.filter(rule => checked.has(rule)) };
}
