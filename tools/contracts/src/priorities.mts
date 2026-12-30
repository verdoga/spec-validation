import { solePartialCauses } from './partial-causes.mjs';
import { priorityTargets } from './priorities-targets.mjs';
import { graphPlan } from './stages.mjs';
import type { Diagnostic, Spec } from './model.mjs';
import type { PartialAnalysisReport } from './partial-validation.mjs';
import type { ValidationReport } from './validation-report.mjs';

export interface PriorityTarget { section: string; target: string }

export interface PriorityCause {
  code: string;
  severity: Diagnostic['severity'];
  source?: Diagnostic['source'];
  /** Исходные сообщения и явно связанные с ними вторичные диагностики. */
  diagnosticIndices: number[];
  affectedOperations: string[];
  blockedChecks: number;
  unlockedChecks: number;
  /** Примеры однозначно разблокируемых проверок. */
  examples: PriorityTarget[];
  /** Примеры проверок, для которых одной правки недостаточно. */
  blockedExamples: PriorityTarget[];
}

export type PrioritiesReport =
  | { status: 'evaluated'; causes: PriorityCause[] }
  | { status: 'partial' | 'not-evaluated'; reason: string; causes: PriorityCause[] };

interface CauseSet { groups: ReadonlySet<number>; sole?: number }
const noCauses: CauseSet = { groups: new Set() };
const exampleLimit = 5;
const uncertainCodes = new Set(['condition.limit', 'transition.limit', 'transition.outcome-limit', 'TIMEOUT']);

function primaryCauses(ir: Spec, {diagnostics, conditionGroups = []}: ValidationReport, spend: () => boolean) {
  const operations = new Set(ir.operations.map(op => op.id));
  const owners = new Map(ir.rules.map(rule => [rule.id, rule.owner]));
  const groupByDiagnostic = new Map<number, number>();
  for (const {diagnosticIndices} of conditionGroups) for (const index of diagnosticIndices) {
    if (diagnostics[index] && !diagnostics[index].dependsOn?.length) {
      groupByDiagnostic.set(index, diagnosticIndices[0]);
    }
  }
  const groups = new Map<number, { row: PriorityCause; operations: Set<string> }>();
  const byId = new Map<string, number | undefined>();
  for (const [index, item] of diagnostics.entries()) if (item.id) {
    byId.set(item.id, byId.has(item.id) ? undefined : index);
  }
  const decisive = new Map<number, number>();
  const roots: Set<number>[] = diagnostics.map(() => new Set());
  const dependents: number[][] = diagnostics.map(() => []);
  const unresolved = new Set<number>();
  const remaining: number[] = [];
  const ready: number[] = [];

  for (const [index, item] of diagnostics.entries()) {
    const dependencies = new Set(item.dependsOn?.map(id => byId.get(id)));
    if (item.dependsOn?.length) {
      if (dependencies.delete(undefined)) unresolved.add(index);
      for (const dependency of dependencies) dependents[dependency!].push(index);
    } else {
      const id = groupByDiagnostic.get(index) ?? index;
      roots[index].add(id);
      if (!groups.has(id)) {
        const source = item.conditionOrigin?.definition ?? item.source;
        groups.set(id, {operations:new Set(), row:{code:item.code, severity:item.severity,
          ...(source && {source}), diagnosticIndices:[], affectedOperations:[], blockedChecks:0, unlockedChecks:0,
          examples:[], blockedExamples:[]}});
      }
      if (uncertainCodes.has(item.code) || item.conditionLimit) unresolved.add(index);
    }
    remaining[index] = dependencies.size;
    if (!dependencies.size) ready.push(index);
  }

  propagate: for (const index of ready) {
    const causes = roots[index];
    if (causes.size === 1 && !unresolved.has(index)) decisive.set(index, causes.values().next().value!);
    for (const dependent of dependents[index]) {
      for (const id of causes) {
        if (!spend()) break propagate;
        roots[dependent].add(id);
      }
      if (unresolved.has(index)) unresolved.add(dependent);
      if (--remaining[dependent] === 0) ready.push(dependent);
    }
  }

  for (const [index, item] of diagnostics.entries()) {
    const named = [item.operation, item.owner];
    for (const rule of [item.rule, item.otherRule, ...(item.rules ?? [])]) {
      if (rule !== undefined) named.push(owners.get(rule));
    }
    for (const id of roots[index]) {
      if (item.dependsOn?.length && !spend()) break;
      const cause = groups.get(id)!;
      cause.row.diagnosticIndices.push(index);
      for (const operation of named) {
        if (operation !== undefined && operations.has(operation)) cause.operations.add(operation);
      }
    }
  }
  return {groups, roots, decisive, unresolved:unresolved.size > 0 || ready.length !== diagnostics.length};
}

function causeLookup(plan: PartialAnalysisReport, {roots, decisive}: ReturnType<typeof primaryCauses>, spend: () => boolean) {
  const {causes, scope} = plan;
  const sole = scope === 'local' ? solePartialCauses(causes, decisive) : new Map<number, number>();
  const cache = new Map<number, CauseSet>();
  function resolve(id: number): CauseSet {
    if (scope === 'unknown') return noCauses;
    const existing = cache.get(id);
    if (existing) return existing;
    const single = sole.get(id);
    if (single !== undefined) {
      const result = {groups:new Set([single]), sole:single};
      cache.set(id, result);
      return result;
    }
    // Несколько ветвей графа могут ссылаться на одну и ту же причину.
    const groups = new Set<number>(), visited = new Set([id]);
    walk: for (const cursor of visited) {
      if (!spend()) break;
      const known = cache.get(cursor), one = sole.get(cursor), cause = causes[cursor];
      if (known) {
        for (const group of known.groups) {
          if (!spend()) break walk;
          groups.add(group);
        }
      } else if (one !== undefined) groups.add(one);
      else if (cause) {
        for (const index of cause.diagnosticIndices) {
          for (const group of roots[index] ?? []) {
            if (!spend()) break walk;
            groups.add(group);
          }
        }
        for (const child of cause.dependencies) {
          if (!spend()) break walk;
          visited.add(child);
        }
      }
    }
    const result = {groups};
    cache.set(id, result);
    return result;
  }
  function combined(ids: readonly number[]): CauseSet {
    if (ids.length === 1) return resolve(ids[0]);
    const groups = new Set<number>();
    let single = ids.length ? sole.get(ids[0]) : undefined;
    for (const id of ids) {
      if (sole.get(id) !== single) single = undefined;
      for (const group of resolve(id).groups) {
        if (!spend()) return noCauses;
        groups.add(group);
      }
    }
    return {groups, sole:single};
  }
  const incomplete = scope === 'unknown' || causes.some(({unknown, diagnosticIndices, dependencies}, id) =>
    unknown || diagnosticIndices.some(index => !roots[index]?.size) || dependencies.some(child => child < 0 || child >= id));
  return {resolve, combined, incomplete};
}

/** Нижняя оценка по фактически исключённым целям с известными зависимостями. */
export function analyzePriorities(ir: Spec | undefined, report: ValidationReport): PrioritiesReport {
  const unavailable = (reason: string): PrioritiesReport => ({status:'not-evaluated', reason, causes:[]});
  if (report.focus || report.requestedFocus) return unavailable('focus');
  if (report.stage === 'gherkin' || report.stage === 'clear-cache' ||
      graphPlan(report.stage, report.formalization?.required).compileOnly) return unavailable('stage');
  if (!ir || ir.diagnostics.some(item => item.severity === 'error')) return unavailable('compile-error');

  const {partialAnalysis} = report;
  let limited = false, preparationLimited = false, remaining = 2_000_000;
  function spend() {
    if (remaining > 0) { remaining--; return true; }
    limited = true;
    return false;
  }
  const primary = primaryCauses(ir, report, spend);
  let incomplete = primary.unresolved;
  if (partialAnalysis && !limited) {
    const localPlan = partialAnalysis.local ?? partialAnalysis;
    const connected = causeLookup(partialAnalysis, primary, spend);
    const local = localPlan === partialAnalysis ? connected : causeLookup(localPlan, primary, spend);
    incomplete ||= connected.incomplete || local.incomplete;
    function recordOperations(plan: PartialAnalysisReport, lookup: typeof connected) {
      for (const {id, cause} of plan.blockedOperations) {
        const resolved = lookup.resolve(cause);
        incomplete ||= !resolved.groups.size;
        for (const group of resolved.groups) {
          if (!spend()) return;
          primary.groups.get(group)!.operations.add(id);
        }
        if (limited) return;
      }
    }
    recordOperations(partialAnalysis, connected);
    if (!limited && local !== connected) recordOperations(localPlan, local);

    // Уникальные цели поступают по одной. Не храним пары из всех причин и всех проверок.
    const targets = priorityTargets(ir, report, partialAnalysis, localPlan, () => { preparationLimited = true; });
    for (const {section, target, local: isLocal, causes} of targets) {
      if (!spend()) break;
      const {groups, sole} = (isLocal ? local : connected).combined(causes);
      if (limited) break;
      incomplete ||= !groups.size;
      for (const group of groups) {
        if (!spend()) break;
        const {row} = primary.groups.get(group)!;
        row.blockedChecks++;
        const unlocked = group === sole;
        if (unlocked) row.unlockedChecks++;
        const examples = unlocked ? row.examples : row.blockedExamples;
        if (examples.length < exampleLimit) examples.push({section, target});
      }
    }
  }

  const causes = [...primary.groups.values()].map(({row, operations}) => {
    row.affectedOperations = [...operations].sort();
    return row;
  }).sort((a, b) => b.unlockedChecks - a.unlockedChecks || a.diagnosticIndices[0] - b.diagnosticIndices[0]);
  if (limited || preparationLimited) return {status:'partial', reason:'limit', causes};
  return incomplete ? {status:'partial', reason:'unknown-dependencies', causes} : {status:'evaluated', causes};
}
