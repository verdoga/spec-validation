import { hasAvailableBoundary } from './boundaries.mjs';
import { changesReadyOperations } from './changes.mjs';
import { defaultLimits } from './compute-limits.mjs';
import { feasibilityRulesByOperation, feasibilityTargetCount } from './feasibility.mjs';
import { predicate } from './rule-predicate.mjs';
import { scenarioTypeResolver } from './scenario-type-aliases.mjs';
import { typeIndex } from './trace-types.mjs';
import { selectedSections } from './validation-omissions.mjs';
import type { Constraints, Operation, Parameter, Spec } from './model.mjs';
import type { PartialAnalysisReport } from './partial-validation.mjs';
import type { PriorityTarget } from './priorities.mjs';
import type { SkipName } from './skip-plan.mjs';
import type { PartialAnalysisSection, ValidationReport } from './validation-report.mjs';

interface BlockedCheck extends PriorityTarget { causes: readonly number[]; local?: true }

const bounds = ['minValue', 'maxValue', 'minValueExclusive', 'maxValueExclusive',
  'minItems', 'maxItems', 'minLength', 'maxLength'] as const;
const comparators = ['lt', 'le', 'gt', 'ge', 'eq', 'ne'];
const hasBound = (value: Constraints) => bounds.some(key => value[key] !== undefined) ||
  Object.keys(value.exactBounds ?? {}).length > 0;

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
}

function literalNumber(value: unknown) {
  const number = record(value)?.literal ?? value;
  return typeof number === 'number' && Number.isFinite(number) ? number : undefined;
}

function boundaryTargets(ir: Spec, types: ReturnType<typeof typeIndex>, operations: ReadonlyMap<string, Operation>) {
  const targets = new Set<string>(), bounded = new Set<string>();
  const parents = new Map<string, Set<string>>();
  const schemaBounded = new Set(ir.types.filter(hasBound).map(type => type.id));
  const hasPoint = (field: {type: string} & Constraints) =>
    (hasBound(field) || schemaBounded.has(field.type)) && hasAvailableBoundary(types, field);
  for (const type of ir.types) {
    if (hasPoint({type:type.id}) || type.properties?.some(hasPoint)) bounded.add(type.id);
    const children = [type.maxItems === 0 ? undefined : type.element,
      ...(type.elements ?? type.variants ?? []), ...(type.properties?.map(p => p.type) ?? [])];
    for (const id of children) if (id !== undefined) {
      let use = parents.get(id);
      if (!use) parents.set(id, use = new Set());
      use.add(type.id);
    }
  }
  for (const id of bounded) for (const parent of parents.get(id) ?? []) bounded.add(parent);
  const parameters = new Map<string, Map<string, Parameter>>();
  for (const [id, op] of operations) {
    if (op.parameters.some(p => hasPoint(p) || !hasBound(p) && bounded.has(p.type))) targets.add(id);
  }
  function comparable(op: Operation, operand: unknown, value: number) {
    const {path, count} = record(operand) ?? {};
    const selector = record(count)?.path ?? path;
    if (typeof selector !== 'string') return false;
    const [root, first, ...rest] = selector.split('.');
    let field: {type: string} & Constraints | undefined;
    if (root === 'arg' && first) {
      let signature = parameters.get(op.id);
      if (!signature) parameters.set(op.id, signature = new Map(op.parameters.map(p => [p.name, p])));
      field = signature.get(first);
    } else if (selector === 'result' && op.returns.length === 1) field = {type:op.returns[0]};
    for (const name of rest) field = field && types.properties(field.type).get(name);
    return !!field && hasAvailableBoundary(types, field, {value, measure:count === undefined ? 'value' : 'items'});
  }
  for (const rule of ir.rules) {
    const op = operations.get(rule.owner);
    if (!op || rule.subject || targets.has(rule.owner)) continue;
    const expression = record(predicate(rule));
    if (expression && comparators.some(key => {
      const operands = expression[key];
      if (!Array.isArray(operands) || operands.length !== 2) return false;
      const [left, right] = operands;
      const a = literalNumber(left), b = literalNumber(right);
      return a !== undefined && comparable(op, right, a) || b !== undefined && comparable(op, left, b);
    })) targets.add(op.id);
  }
  return targets;
}

/** Только цели с положительным признаком применимости в исходной модели. */
export function* priorityTargets(ir: Spec, report: ValidationReport, partial: PartialAnalysisSection,
    local: PartialAnalysisReport, preparationLimited: () => void): Generator<BlockedCheck> {
  const sections = selectedSections(report.stage === 'priorities' ? 'all' : report.stage, report.formalization?.required);
  const skipped = new Set(report.skipped);
  const enabled = (section: SkipName & keyof ValidationReport) => {
    if (!sections.has(section) || skipped.has(section) || report.skipReasons?.[section]) return false;
    const reason = record(report[section])?.reason;
    return !(typeof reason === 'string' && (reason.startsWith('skip:') || reason === 'timeout' || reason === 'report-unavailable'));
  };
  const operations = new Map(ir.operations.map(op => [op.id, op]));
  const connected = new Map(partial.blockedOperations.map(({id, cause}) => [id, cause]));
  const protocols = new Map(partial.blockedProtocols.map(({id, cause}) => [id, cause]));
  let index: ReturnType<typeof typeIndex> | undefined;
  const types = () => index ??= typeIndex(ir);
  const limits = report.limits ?? defaultLimits;
  const feasibility = enabled('feasibility');
  const changes = enabled('changes') && local.scope === 'local' && local.blockedOperations.length ?
    changesReadyOperations(ir, new Set(local.blockedOperations.map(row => row.id)), new Set(local.operations), limits) : undefined;
  if (changes?.limited) preparationLimited();
  const boundaries = enabled('boundaries') ? boundaryTargets(ir, types(), operations) : undefined;
  const feasibilityRules = feasibility && feasibilityRulesByOperation(ir);
  for (const {id, cause} of local.blockedOperations) {
    const op = operations.get(id);
    if (boundaries?.has(id)) yield {section:'boundaries', target:id, causes:[cause], local:true};
    if (changes?.ready.has(id)) yield {section:'changes', target:id, causes:[cause], local:true};
    if (feasibilityRules && op) {
      let count = feasibilityTargetCount(op, feasibilityRules.get(id) ?? [], limits['outcome-work']);
      for (const outcome of new Set(op.returns)) {
        if (count-- === 0) break;
        yield {section:'feasibility', target:id + ' → ' + outcome, causes:[cause], local:true};
      }
    }
  }

  if (enabled('complexity')) for (const {id, cause} of partial.blockedOperations) {
    yield {section:'complexity', target:id, causes:[cause]};
  }
  const dataflow = enabled('dataflow'), resources = enabled('resources');
  const effects = resources ? new Set(ir.rules.filter(rule => rule.kind === 'acquires' || rule.kind === 'releases')
    .map(rule => rule.owner)) : undefined;
  const sites = new Set<string>(), resourceOwners = new Set<string>();
  if (dataflow || resources) for (const rule of ir.rules) {
    if (rule.kind !== 'call' || !operations.has(rule.owner)) continue;
    const cause = connected.get(rule.owner), [site, operation] = rule.args;
    if (cause === undefined || typeof site !== 'string' || typeof operation !== 'string') continue;
    const callee = operations.get(operation);
    if (!callee) continue;
    const target = rule.owner + '#' + site;
    if (dataflow && !sites.has(target) && (callee.parameters.some(p => !p.optional) || callee.returns.some(type => type !== 'void'))) {
      sites.add(target);
      yield {section:'dataflow', target, causes:[cause]};
    }
    if (effects?.has(operation) && !resourceOwners.has(rule.owner) && operations.get(rule.owner)?.returns.length) {
      resourceOwners.add(rule.owner);
      yield {section:'resources', target:rule.owner, causes:[cause]};
    }
  }

  const states = new Set<string>();
  const terminationTargets = new Set<string>();
  const scenarios = enabled('scenarios') && report.features.length > 0 && partial.blockedScenarios?.length;
  const termination = enabled('termination');
  if (scenarios || termination) for (const rule of ir.rules) {
    if (rule.kind !== 'protocol') continue;
    const members = types().types.get(rule.owner)?.members;
    if (!members?.length) continue;
    if (scenarios) for (const state of members) states.add(state);
    const cause = protocols.get(rule.owner), terminal: unknown = rule.args[2]?.terminal;
    if (termination && cause !== undefined && !terminationTargets.has(rule.owner) &&
        Array.isArray(terminal) && terminal.some(state => members.includes(state))) {
      terminationTargets.add(rule.owner);
      yield {section:'termination', target:rule.owner, causes:[cause]};
    }
  }
  if (scenarios) {
    const byId = new Map(report.scenarios.map(scenario => [scenario.id, scenario]));
    const opName = (id: string) => Object.hasOwn(ir.operationAliases, id) ? ir.operationAliases[id] : id;
    const resolveType = scenarioTypeResolver(ir, index?.types);
    for (const {id, causes} of partial.blockedScenarios ?? []) {
      const scenario = byId.get(id);
      if (scenario?.status !== 'parsed' || scenario.steps.some(step =>
        step.action === 'call' && !operations.has(opName(step.op)) ||
        (step.action === 'given' || step.action === 'result') && !types().known(resolveType(step.type)) ||
        step.action === 'state' && !states.has(step.state))) continue;
      yield {section:'scenarios', target:id, causes};
    }
  }

  // Здесь только цели с точным именем в исходном графе влияния.
  if (enabled('impact')) for (const {id, cause} of partial.blockedImpactTargets ?? []) {
    yield {section:'impact', target:id, causes:[cause]};
  }
}
