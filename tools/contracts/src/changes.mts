import { currentLimits } from './compute-limits.mjs';
import { conditionOrigin } from './condition-origin.mjs';
import { literalOutcome, projectChanges, type ChangesMeter, type Formula } from './changes-expression.mjs';
import { changesFacts, type ChangesEvidence, type ChangesFacts, type ProjectedRule } from './changes-facts.mjs';
import { changesPaths } from './changes-paths.mjs';
import { collectChanges, type ChangesCompactOperation, type ChangesTables } from './changes-report.mjs';
import { validPath } from './expression-values.mjs';
import { boundedOutcomeTypeTests } from './outcome-conditions.mjs';
import { predicate } from './rule-predicate.mjs';
import { arrayType, typeIndex } from './trace-types.mjs';
import type { ConditionOrigin, Diagnostic, Operation, Rule, SourceLocation, Spec } from './model.mjs';

export { expandChanges } from './changes-report.mjs';
export type { ChangesCompactOperation, ChangesTables } from './changes-report.mjs';

export interface ChangesBasis {
  rule: string;
  source: SourceLocation;
  expressionPath: string;
  origin?: ConditionOrigin;
}

export interface ChangesBranch {
  outcome: string;
  guards: { path: string; value: boolean }[];
}

export interface ChangesResult {
  operation: string;
  branch: ChangesBranch;
  oldPath: string;
  newPath: string;
  optional: boolean;
  status: 'preserved' | 'allowed' | 'unknown';
  reason: 'equality' | 'atomic-error' | 'explicit-write-or-exclusion' | 'no-preservation-proof' | 'analysis-limit';
  source?: SourceLocation;
  basis: ChangesBasis[];
  omittedBasis?: number;
}

interface ChangesSummary {
  status: 'evaluated' | 'partial' | 'not-evaluated';
  reason: 'snapshot-conditions' | 'no-snapshots' | 'invalid-spec' | 'unsupported-snapshot' | 'analysis-limit' |
    'no-applicable-branches';
  totals: {
    operations: number;
    snapshots: number;
    branches: number;
    excludedBranches: number;
    limitedOperations: number;
    fields: number;
    preserved: number;
    allowed: number;
    unknown: number;
  };
  diagnostics: Diagnostic[];
}

export type ChangesReport = ChangesSummary & (
  | { mode: 'detailed'; results: ChangesResult[] }
  | { mode: 'compact'; results: ChangesCompactOperation[]; tables: ChangesTables }
);

/** Полный компактный формат можно запросить и для небольшого отчёта. */
export interface ChangesOptions { compact?: boolean }

interface Field { name: string; optional: boolean; sensitive: boolean }
interface SnapshotFields { fields: Field[]; containers: Map<string, Field> }
type Row = Omit<ChangesResult, 'operation' | 'branch'>;
type Index = ReturnType<typeof typeIndex>;
const branchLimit = 32;
const workLimit = 20_000_000;
const basisLimit = 12;
const originLimit = 2048;
const unknownDiagnosticLimit = 3072;
const operationDiagnosticLimit = 16;
const limitDiagnosticLimit = 1024;

function createMeter(work: number, depth = currentLimits()['condition-depth']): ChangesMeter & { used(): number } {
  let remaining = work;
  return {
    depth,
    limited: false,
    limit() { this.limited = true; },
    used: () => work - Math.max(0, remaining),
    spend(amount = 1) {
      if (this.limited) return false;
      remaining -= amount;
      if (remaining < 0) this.limit();
      return !this.limited;
    },
  };
}

function variants(types: Index['types'], ids: Iterable<string>, meter: ChangesMeter): Set<string> {
  const pending = new Set(ids), leaves = new Set<string>();
  for (const id of pending) {
    if (!meter.spend()) break;
    const type = types.get(id);
    if (type?.kind !== 'Union') leaves.add(id);
    else {
      if (!meter.spend(type.variants.length)) break;
      for (const member of type.variants) pending.add(member);
    }
  }
  return leaves;
}

function snapshotFields(index: Index, snapshot: string, meter: ChangesMeter, subtyped: ReadonlySet<string>,
    collect = true): SnapshotFields {
  const fields: Field[] = [];
  const containers = new Map<string, Field>();
  const sensitiveTypes = new Map<string, boolean>();

  function mayChangeTag(types: ReadonlySet<string>) {
    return [...types].some(id => subtyped.has(id) || types.size > 1 && index.types.get(id)?.kind === 'Model');
  }

  function sensitive(types: Set<string>): boolean {
    if (mayChangeTag(types)) return true;
    const key = JSON.stringify([...types]);
    const cached = sensitiveTypes.get(key);
    if (cached !== undefined) return cached;
    const result = inspect();
    if (!meter.limited) sensitiveTypes.set(key, result);
    return result;

    function inspect() {
      const pending: [id: string, alternative: boolean][] = [];
      const visited = [new Set<string>(), new Set<string>()];
      for (const id of types) enqueue(id, types.size > 1);
      // Альтернативы контейнера могут по-разному типизировать один и тот же элемент.
      // Обходим каждую форму один раз в каждом контексте, не сравнивая варианты попарно.
      for (const [id, alternative] of pending) {
        if (!meter.spend()) return true;
        const type = index.types.get(id);
        if (type?.kind === 'Union') {
          if (!type.variants.length || !meter.spend(type.variants.length)) return true;
          for (const member of type.variants) enqueue(member, alternative || type.variants.length > 1);
          continue;
        }
        if (subtyped.has(id) || alternative && type?.kind === 'Model' || !index.known(id) ||
            id === 'unknown' || id === 'TypeSpec.unknown' || type?.kind === 'Interface') return true;
        if (!meter.spend((type?.elements?.length ?? 0) + (type?.properties?.length ?? 0))) return true;
        const element = type?.element ?? arrayType(id);
        if (element) enqueue(element, alternative);
        for (const item of type?.elements ?? []) enqueue(item, alternative);
        for (const property of type?.properties ?? []) enqueue(property.type, alternative);
      }
      return false;

      function enqueue(id: string, alternative: boolean) {
        const seen = visited[alternative ? 1 : 0];
        if (seen.has(id)) return;
        seen.add(id);
        pending.push([id, alternative]);
      }
    }
  }

  function field(path: string, optional: boolean, types: Set<string>) {
    const tagged = !types.size || sensitive(types);
    if (collect) fields.push({ name:path, optional, sensitive:tagged });
  }

  function visit(ids: Set<string>, path: string, optional: boolean, ancestors: ReadonlySet<string>) {
    if (ancestors.size > meter.depth || path.length > 2048) meter.limit();
    if (!meter.spend()) return;
    const types = variants(index.types, ids, meter);
    if (!types.size || [...types].some(type => index.types.get(type)?.kind !== 'Model' || ancestors.has(type))) {
      field(path, optional, types);
      return;
    }
    const children = new Map<string, { found: number; optional: boolean; types: Set<string> }>();
    for (const type of types) {
      const properties = index.properties(type);
      if (!meter.spend(properties.size)) return;
      for (const property of properties.values()) {
        if (!validPath(property.name) || property.name.includes('.')) {
          field(path, optional, types);
          return;
        }
        let info = children.get(property.name);
        if (!info) children.set(property.name, info = { found: 0, optional: false, types: new Set() });
        info.found++;
        info.optional ||= property.optional;
        info.types.add(property.type);
      }
    }
    if (!children.size || mayChangeTag(types)) field(path, optional, types);
    else if (collect) containers.set('new.' + path, { name: path, optional, sensitive: true });
    const nested = new Set([...ancestors, ...types]);
    for (const [name, info] of children) {
      visit(info.types, path + '.' + name, optional || info.optional || info.found < types.size, nested);
    }
  }
  visit(new Set([snapshot]), 'data', false, new Set());
  return { fields, containers };
}

function snapshotSubtypes(index: Index) {
  const subtyped = new Set<string>();
  for (const type of index.types.values()) if (type.kind === 'Model' && type.base) subtyped.add(type.base);
  return subtyped;
}

/** Подготовка схемы и первого исхода без анализа условий и полей ветви. */
export function changesReadyOperations(ir: Spec, requested: ReadonlySet<string>, available: ReadonlySet<string>,
    limits: Pick<ReturnType<typeof currentLimits>, 'outcome-work' | 'condition-depth'>) {
  const ready = new Set<string>();
  const snapshots = new Map<string, string | undefined>();
  for (const rule of ir.rules) if (rule.kind === 'snapshot') {
    const snapshot: unknown = rule.args[0];
    snapshots.set(rule.owner, !snapshots.has(rule.owner) && typeof snapshot === 'string' && snapshot !== 'unknown'
      ? snapshot : undefined);
  }
  const needed = new Set([...requested].map(id => snapshots.get(id)).filter(snapshot => snapshot !== undefined));
  if (!needed.size) return {ready, limited:false};

  const index = typeIndex(ir), subtyped = snapshotSubtypes(index);
  const operations = ir.operations.filter(op => snapshots.has(op.id));
  // Деление общего бюджета на оставшиеся операции не уменьшает начальную квоту.
  const quota = Math.min(limits['outcome-work'], Math.floor(workLimit / operations.length));
  const costBySnapshot = new Map<string, number | undefined>(), warm = new Set<string>();
  let remaining = 250_000, limited = false;
  function measure(budget: number, evaluate: (meter: ChangesMeter) => void) {
    const allowance = Math.min(budget, remaining);
    const meter = createMeter(allowance, limits['condition-depth']);
    evaluate(meter);
    remaining -= meter.used();
    limited ||= meter.limited && allowance < budget;
    return meter.limited ? undefined : meter.used();
  }

  for (const op of operations) {
    const snapshot = snapshots.get(op.id);
    if (snapshot === undefined || !needed.has(snapshot) || !index.known(snapshot) ||
        !available.has(op.id) && !requested.has(op.id)) continue;
    if (!costBySnapshot.has(snapshot)) {
      costBySnapshot.set(snapshot, measure(quota, meter => { snapshotFields(index, snapshot, meter, subtyped, false); }));
    }
    const preparation = warm.has(snapshot) ? 0 : costBySnapshot.get(snapshot);
    if (preparation !== undefined && requested.has(op.id) && op.returns.length) {
      const dispatch = measure(quota - preparation, meter => {
        const outcomes = variants(index.types, op.returns, meter);
        const first = outcomes.values().next().value;
        if (first === undefined) meter.limit();
        else literalOutcome(first, meter);
      });
      if (dispatch !== undefined) ready.add(op.id);
    }
    if (available.has(op.id) && preparation !== undefined) warm.add(snapshot);
    if (limited) break;
  }
  return {ready, limited};
}

function booleanPaths(index: Index, operation: Operation, snapshot: string, outcome: string, meter: ChangesMeter) {
  const cache = new Map<string, boolean>();
  return (path: string): boolean => {
    const previous = cache.get(path);
    if (previous !== undefined) return previous;
    const [root, first, ...rest] = path.split('.');
    let type: string | undefined;
    let parts = rest;
    if (root === 'arg') {
      const parameter = operation.parameters.find(p => p.name === first);
      if (parameter && !parameter.optional) type = parameter.type;
    } else if ((root === 'old' || root === 'new') && first === 'data') type = snapshot;
    else if (root === 'result') {
      type = outcome;
      parts = first === undefined ? [] : [first, ...rest];
    }
    let candidates = type === undefined ? new Set<string>() : variants(index.types, [type], meter);
    for (const segment of parts) {
      if (!meter.spend(candidates.size + 1) || !candidates.size) return false;
      const properties = [...candidates].map(name => index.properties(name).get(segment));
      if (properties.some(property => property === undefined || property.optional)) {
        candidates.clear();
        break;
      }
      candidates = variants(index.types, properties.map(property => property!.type), meter);
    }
    const result = candidates.size > 0 && [...candidates].every(name => index.valueKind(name) === 'boolean');
    cache.set(path, result);
    return result;
  };
}

function factKey({ equal, frames, assigned, changed, historyPaths }: ChangesFacts) {
  const evidence = (basis: ReadonlySet<ChangesEvidence>) => [...basis].map(({ rule, at }) => [rule.id, at]);
  return JSON.stringify([
    equal.map(({ left, right, basis, withTypes }) => [left, right, withTypes, evidence(basis)]),
    frames.map(({ left, right, excluded, basis }) => [left, right, excluded, evidence(basis)]),
    assigned.map(({ path, basis }) => [path, evidence(basis)]),
    changed.map(({ path, basis }) => [path, evidence(basis)]),
    [...historyPaths],
  ]);
}

function* changeBranches(projected: ProjectedRule[], boolean: (path: string) => boolean, meter: ChangesMeter) {
  const pending = [new Map<string, boolean>()];
  let splits = 1;
  for (const guards of pending) {
    const facts = changesFacts(projected, guards, boolean, meter);
    if (!meter.limited && !facts.impossible && facts.split && splits < branchLimit) {
      pending.push(new Map(guards).set(facts.split, true), new Map(guards).set(facts.split, false));
      splits++;
    } else yield { guards, facts, cutoff: facts.split !== undefined };
    if (meter.limited) break;
  }
}

/** Проверяет, какие значения снимка ограничены условиями каждой ветви операции.
 * Компактный формат применяется после 2048 строк. Бюджет проверки не зависит от формата вывода.
 */
export function analyzeChanges(ir: Spec, options: ChangesOptions = {}): ChangesReport {
  const packed = collectChanges(options.compact ?? false);
  const report: ChangesSummary = {
    status: 'not-evaluated', reason: 'no-snapshots',
    totals: { operations: ir.operations.length, snapshots: 0, branches: 0, excludedBranches: 0, limitedOperations: 0, fields: 0,
      preserved: 0, allowed: 0, unknown: 0 },
    diagnostics: [],
  };
  const finish = (): ChangesReport => ({ ...report, ...packed.finish() });
  const rules = new Map<string, Rule[]>();
  for (const rule of ir.rules) {
    if (rule.kind !== 'snapshot' && rule.kind !== 'ensures' && rule.kind !== 'requires' && rule.kind !== 'atomic') continue;
    const items = rules.get(rule.owner);
    if (items) items.push(rule);
    else rules.set(rule.owner, [rule]);
  }
  const operations = ir.operations.filter(op => rules.get(op.id)?.some(rule => rule.kind === 'snapshot'));
  report.totals.snapshots = operations.length;
  if (ir.diagnostics.some(diagnostic => diagnostic.severity === 'error')) {
    report.reason = 'invalid-spec';
    return finish();
  }
  if (!operations.length) return finish();

  const index = typeIndex(ir), testResult = boundedOutcomeTypeTests(index);
  const locations = new Map<Rule, Map<string, ChangesBasis>>();
  const schemas = new Map<string, SnapshotFields>();
  const subtyped = snapshotSubtypes(index);
  let unsupported = false, limited = false;
  let remainingWork = workLimit, origins = originLimit;
  let unknownDiagnostics = 0, limitDiagnostics = 0, omittedDiagnostics = 0;

  for (const [position, operation] of operations.entries()) {
    const contract = rules.get(operation.id)!;
    const snapshots = contract.filter(rule => rule.kind === 'snapshot');
    const snapshot: unknown = snapshots[0].args[0];
    if (snapshots.length !== 1 || typeof snapshot !== 'string' || !index.known(snapshot) || snapshot === 'unknown') {
      unsupported = true;
      diagnose({ code: 'changes.snapshot', severity: 'warning', operation: operation.id,
        reason: 'unsupported-snapshot', source: snapshots[0].source, message: 'Не определён тип снимка для анализа изменений' });
      continue;
    }
    const remainingOperations = operations.length - position;
    const meter = createMeter(Math.min(currentLimits()['outcome-work'], Math.floor(remainingWork / remainingOperations)));
    const publish = packed.operation(operation.id), profiles = new Map<string, Row[]>();
    let schema = schemas.get(snapshot);
    if (!schema) {
      schema = snapshotFields(index, snapshot, meter, subtyped);
      if (!meter.limited) schemas.set(snapshot, schema);
    }
    const { fields, containers } = schema;
    const outcomes = variants(index.types, operation.returns, meter);
    const conditions = contract.filter(rule => rule.kind === 'ensures' || rule.kind === 'requires');
    const atomic = contract.filter(rule => rule.kind === 'atomic' && rule.args[0] === snapshot);
    const source = operation.source ?? snapshots[0].source;
    const unknowns = new Map<string, { branch: ChangesBranch; branches: number }>();
    let branchLimited = false;

    for (const outcome of outcomes) {
      if (meter.limited) break;
      const result = literalOutcome(outcome, meter);
      const boolean = booleanPaths(index, operation, snapshot, outcome, meter);
      const active = index.types.get(outcome)?.error ? [...conditions, ...atomic] : conditions;
      const projected: ProjectedRule[] = [];
      for (const rule of active) {
        if (!meter.spend()) break;
        const condition = predicate(rule);
        const term = projectChanges(condition, meter, (target, op) => {
          if (rule.kind === 'requires') return;
          const answer = testResult(outcome, target, op, amount => meter.spend(amount));
          if (typeof answer === 'symbol') { meter.limit(); return; }
          return answer;
        }, rule.kind === 'requires', result);
        if (rule.kind === 'atomic') {
          const unchanged: Formula = { kind: 'formula', op: 'unchanged', at: '$',
            terms: [{ kind: 'ref', path: 'old.data' }, { kind: 'ref', path: 'new.data' }] };
          projected.push({ rule, term: condition === undefined ? unchanged :
            { kind: 'formula', op: 'implies', at: '$', terms: [term, unchanged] } });
        } else projected.push({ rule, term });
      }
      for (const { guards, facts, cutoff } of changeBranches(projected, boolean, meter)) {
        if (!meter.limited && facts.impossible) { report.totals.excludedBranches++; continue; }
        branchLimited ||= cutoff;
        report.totals.branches++;
        const branch = { outcome, guards: [...guards].map(([path, value]) => ({ path, value })) };
        const extra = [...facts.historyPaths].flatMap(path => {
          const field = containers.get(path);
          return field ? [field] : [];
        });
        meter.spend(fields.length + extra.length);
        const key = meter.limited ? undefined : factKey(facts);
        let results = key === undefined ? undefined : profiles.get(key);
        if (results === undefined) {
          const proof = changesPaths(facts, meter);
          results = (extra.length ? [...fields, ...extra] : fields).map(({ name, optional, sensitive }): Row => {
            const oldPath = 'old.' + name, newPath = 'new.' + name;
            const row = { oldPath, newPath, optional, source };
            const verdict = proof.classify(oldPath, newPath, sensitive);
            if (verdict.status === 'unknown') return { ...row, status: 'unknown', reason: 'no-preservation-proof', basis: [] };
            const basis = [...verdict.basis].slice(-basisLimit).map(location);
            const omittedBasis = verdict.basis.size - basis.length;
            const reason = verdict.status === 'allowed' ? 'explicit-write-or-exclusion' :
              [...verdict.basis].some(({ rule }) => rule.kind === 'atomic') ? 'atomic-error' : 'equality';
            return { ...row, status: verdict.status, basis, source: basis[0]?.origin?.definition ?? basis[0]?.source ?? row.source,
              reason, ...(omittedBasis && { omittedBasis }) };
          });
          if (!meter.limited && key !== undefined && profiles.size < 64) profiles.set(key, results);
        }
        if (meter.limited || cutoff && results.some(result => result.status === 'unknown')) {
          results = results.map(result => {
            if (!meter.limited && result.status !== 'unknown') return result;
            const { oldPath, newPath, optional } = result;
            return { oldPath, newPath, optional, source, status: 'unknown', reason: 'analysis-limit', basis: [] };
          });
        }
        for (const result of results) {
          report.totals[result.status]++;
          if (result.status === 'unknown' && result.reason !== 'analysis-limit') {
            const prior = unknowns.get(result.newPath);
            if (prior) prior.branches++;
            else unknowns.set(result.newPath, { branch, branches: 1 });
          }
        }
        report.totals.fields += results.length;
        publish(branch, results, fields.length);
        if (meter.limited) break;
      }
    }
    remainingWork -= meter.used();
    let operationDiagnostics = 0;
    for (const [path, { branch, branches }] of unknowns) {
      if (operationDiagnostics++ >= operationDiagnosticLimit) continue;
      diagnose({ code: 'changes.unknown', severity: 'warning', operation: operation.id, source,
        path, reason: 'no-preservation-proof', value: { ...branch, branches }, message: 'Не установлена сохранность поля ' + path });
    }
    if (unknowns.size > operationDiagnosticLimit) {
      diagnose({ code: 'changes.unknown-fields', severity: 'warning', operation: operation.id, source: operation.source,
        reason: 'no-preservation-proof', value: unknowns.size - operationDiagnosticLimit,
        message: 'Другие поля без доказательства сохранности перечислены в результатах по ветвям' });
    }
    if (meter.limited || branchLimited) {
      limited = true;
      report.totals.limitedOperations++;
      diagnose({ code: 'changes.limit', severity: 'warning', operation: operation.id,
        source, reason: 'analysis-limit',
        message: 'Достигнут предел анализа изменений снимка' });
    }
  }
  if (omittedDiagnostics) report.diagnostics.push({ code: 'changes.diagnostics-limit', severity: 'warning',
    reason: 'output-limit', value: omittedDiagnostics, message: 'Достигнут предел числа диагностик анализа изменений' });

  if (limited) { report.status = 'partial'; report.reason = 'analysis-limit'; }
  else if (unsupported) { report.status = report.totals.branches ? 'partial' : 'not-evaluated'; report.reason = 'unsupported-snapshot'; }
  else if (!report.totals.branches) report.reason = 'no-applicable-branches';
  else { report.status = 'evaluated'; report.reason = 'snapshot-conditions'; }
  return finish();

  function diagnose(diagnostic: Diagnostic) {
    const unknown = diagnostic.code === 'changes.unknown' || diagnostic.code === 'changes.unknown-fields';
    const available = unknown ? unknownDiagnostics++ < unknownDiagnosticLimit : limitDiagnostics++ < limitDiagnosticLimit;
    if (available) report.diagnostics.push(diagnostic);
    else omittedDiagnostics++;
  }

  function location({ rule, at }: ChangesEvidence): ChangesBasis {
    let paths = locations.get(rule);
    if (!paths) locations.set(rule, paths = new Map());
    let basis = paths.get(at);
    if (!basis) {
      const origin = origins-- > 0 ? conditionOrigin(ir.conditionSources, rule, at) : undefined;
      paths.set(at, basis = { rule: rule.id, source: rule.source, expressionPath: at, ...(origin && { origin }) });
    }
    return basis;
  }
}
