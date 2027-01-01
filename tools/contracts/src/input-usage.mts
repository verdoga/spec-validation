import { receiverRules } from './receiver.mjs';
import { expressionReferences, type ExpressionBound, type Reference, type Use } from './input-usage-expressions.mjs';
import { inheritanceLimit, inputShapes } from './input-usage-shapes.mjs';
import { validPath } from './expression-values.mjs';
import { collectionExpr, repeating, sitePath } from './iterations.mjs';
import { inputElements } from './parent-flow.mjs';
import { predicate } from './rule-predicate.mjs';
import { timingPolicy } from './timing.mjs';
import type { Operation, Parameter, Rule, SourceLocation, Spec } from './model.mjs';

export interface InputUsageEvidence {
  rule: string;
  kind: string;
  source: SourceLocation;
  expressionPath?: string;
}

export type InputUsageReason = 'no-input-evidence' | 'expression' | 'invalid-path' | 'temporal-context' |
  'open-type' | 'whole-value' | 'computed-selector' | 'indexed-element' | 'nested-invariant' | 'limit';
export type InputPathStatus = 'used' | 'candidate' | 'whole' | 'dynamic' | 'insufficient';

export interface InputPathUsage {
  path: string;
  depth: number;
  status: InputPathStatus;
  type?: string;
  source?: SourceLocation;
  evidence?: InputUsageEvidence;
  reason?: InputUsageReason;
}

export interface InputUsageLimit {
  kind: ExpressionBound['kind'] | 'projection-depth' | 'invariant-work' | 'evidence-paths' |
    'invariant-catalog' | 'inheritance' | 'report-depth' | 'report-paths' | 'path-length';
  maximum?: number;
  evidence?: InputUsageEvidence;
}

export interface InputParameterUsage {
  name: string;
  type: string;
  paths: InputPathUsage[];
  external?: InputPathUsage[];
  externalTruncated?: true;
  truncated?: true;
  truncation?: InputUsageLimit;
}

export interface InputOperationUsage {
  operation: string;
  source?: SourceLocation;
  parameters: InputParameterUsage[];
}

export interface InputUsageReport {
  status: 'evaluated' | 'partial';
  operations: InputOperationUsage[];
}

type Mark = Pick<InputPathUsage, 'status' | 'reason' | 'evidence'> & { limit?: InputUsageLimit };
interface Point {
  types: readonly string[];
  source?: SourceLocation;
  children: Map<string, Point>;
  mark?: Mark;
  issue?: Mark;
  invariantsReviewed?: boolean;
}

interface Input {
  parameter: Parameter;
  root: Point;
  indices: Map<string, InputPathUsage>;
  external: Map<string, InputPathUsage>;
  report: InputParameterUsage;
  directRemaining: number;
  nestedRemaining: number;
}

interface Scope {
  operation: Operation;
  reported: boolean;
  inputs: Map<string, Input>;
  keys: Map<string, Input[]>;
  sites: Map<string, Rule | null>;
  localEvidence: boolean;
  issue?: Mark;
  remaining: number;
  budget: number;
}

interface Invariant {
  rule: Rule;
  facts: { fields: readonly string[]; mode: Use; source: InputUsageEvidence }[];
  issue?: Mark;
}

const pathBudget = 32_000;
const pointLimit = 256;
const reportDepth = 12;
const refDepth = 64;
const ruleWork = 8192;
const operationWork = 100_000;
const invariantCatalogLimit = 64;
const invariantProjectionWork = 8192;
const priority: Record<InputPathStatus, number> = { candidate: 0, insufficient: 1, used: 2, dynamic: 3, whole: 4 };
const point = (types: readonly string[], source?: SourceLocation): Point => ({ types, source, children: new Map() });
const evidence = (rule: Rule, expressionPath?: string): InputUsageEvidence =>
  ({ rule: rule.id, kind: rule.kind, source: rule.source, ...(expressionPath && { expressionPath }) });
const label = (parent: string, field: string) => field === '*' || (validPath(field) && !field.includes('.'))
  ? parent + '.' + field : parent + '[' + JSON.stringify(field) + ']';

function stronger<T extends Mark>(old: T | undefined, next: T): T {
  return old && priority[old.status] >= priority[next.status] ? old : next;
}

/** Индекс формальных обращений. Кандидат означает, что в рассмотренных
 *  правилах не найдено обращения к указанной части сигнатуры. */
export function analyzeInputUsage(ir: Spec, { supportOperations = [] }: { supportOperations?: readonly Operation[] } = {}): InputUsageReport {
  const shapes = inputShapes(ir), scopes = new Map<string, Scope>(), receivers = receiverRules(ir.rules);
  const invariants = new Map<string, Invariant[]>(), parameterInvariants = new Map<string, Invariant[]>();
  const invariantTypes = new Set<string>(), subtypeInvariants = new Set<string>();
  const protocols = new Map<string, { type: string; multiple: boolean }>();
  const protocolPrefixes = new Map<string, Set<string>>(), snapshots = new Set<string>();
  let partial = false;
  function addOperation(operation: Operation, reported: boolean) {
    if (scopes.has(operation.id)) return;
    const inputs = new Map<string, Input>(), keys = new Map<string, Input[]>();
    for (const parameter of operation.parameters) {
      const source = shapes.structuralSource(operation.id + '::parameters.' + parameter.name) ?? operation.source;
      const input: Input = { parameter, root: point([parameter.type], source), indices: new Map(), external: new Map(),
        report: { name: parameter.name, type: parameter.type, paths: [] }, directRemaining: pointLimit, nestedRemaining: pointLimit };
      inputs.set(parameter.name, input);
      if (!keys.has(parameter.type)) keys.set(parameter.type, []);
      keys.get(parameter.type)!.push(input);
    }
    scopes.set(operation.id, { operation, reported, inputs, keys, sites: new Map(), localEvidence: false, remaining: 0, budget: 0 });
  }
  for (const operation of ir.operations) addOperation(operation, true);
  for (const operation of supportOperations) addOperation(operation, false);
  for (const rule of ir.rules) {
    const [name, type, options] = rule.args;
    if (rule.kind === 'protocol' && typeof type === 'string') {
      const multiple = options?.instances === true;
      protocols.set(rule.owner, { type, multiple });
      if (multiple) for (let end = rule.owner.lastIndexOf('.'); end > 0; end = rule.owner.lastIndexOf('.', end - 1)) {
        const prefix = rule.owner.slice(0, end);
        if (!protocolPrefixes.has(prefix)) protocolPrefixes.set(prefix, new Set());
        protocolPrefixes.get(prefix)!.add(type);
      }
    }
    const scope = scopes.get(rule.owner);
    if (!scope?.reported || rule.subject) continue;
    scope.remaining = scope.budget = Math.min(operationWork, scope.budget + ruleWork);
    if (rule.kind === 'call' && typeof name === 'string') scope.sites.set(name, scope.sites.has(name) ? null : rule);
    if (rule.kind === 'snapshot') snapshots.add(rule.owner);
  }

  function uncertain(target: { issue?: Mark }, reason: InputUsageReason, source?: InputUsageEvidence,
      bound?: Omit<InputUsageLimit, 'evidence'>) {
    if (reason === 'limit') partial = true;
    if (!target.issue || target.issue.reason !== 'limit' && reason === 'limit') {
      target.issue = { status: 'insufficient', reason, evidence: source, limit: bound && { ...bound, evidence: source } };
    }
  }

  function truncate(input: Input, bound: InputUsageLimit) {
    input.report.truncated = true;
    input.report.truncation ??= bound;
    partial = true;
  }

  function record(scope: Scope, input: Input, start: Point, fields: readonly string[], use: Use,
      source: InputUsageEvidence, spend: (steps?: number) => boolean, work: Omit<InputUsageLimit, 'evidence'> =
        { kind: 'operation-work', maximum: scope.budget }) {
    const touch = (target: Point, mark: Mark) => { target.mark = stronger(target.mark, mark); };
    const cut = (target: Point, bound: Omit<InputUsageLimit, 'evidence'>) => {
      uncertain(target, 'limit', source, bound);
      truncate(input, { ...bound, evidence: source });
    };
    if (fields.length > refDepth) { cut(start, { kind: 'projection-depth', maximum: refDepth }); return; }
    let current = start, path = label('arg', input.parameter.name), indexed = false;
    const ancestors: Point[] = [];
    for (const field of fields) {
      if (!spend()) { cut(current, work); return; }
      const next = shapes.select(current.types, field, spend);
      if (next.limited) {
        cut(current, next.limited === 'inheritance' ? { kind: 'inheritance', maximum: inheritanceLimit } : work);
        return;
      }
      if (!next.targets.length) {
        if (next.opaque) touch(current, { status: 'dynamic', reason: 'open-type', evidence: source });
        else uncertain(current, 'invalid-path', source);
        return;
      }
      indexed ||= next.normalized !== field;
      path = label(path, field);
      ancestors.push(current);
      let child = current.children.get(next.normalized);
      if (!child) {
        const budget = ancestors.length === 1 ? 'directRemaining' : 'nestedRemaining';
        if (input[budget] === 0) { cut(current, { kind: 'evidence-paths', maximum: pointLimit }); return; }
        input[budget]--;
        child = point(next.targets, next.source);
        current.children.set(next.normalized, child);
      } else {
        const previous = child.types;
        if (next.targets.some(type => !previous.includes(type))) child.types = [...new Set([...previous, ...next.targets])];
      }
      current = child;
    }
    const composite = current.types.length !== 1 || shapes.describe(current.types[0]).composite;
    const mark: Mark = use === 'dynamic' ? { status: 'dynamic', reason: 'computed-selector', evidence: source }
      : use === 'value' && composite ? { status: 'whole', reason: 'whole-value', evidence: source }
        : { status: 'used', evidence: source };
    scope.localEvidence = true;
    for (const ancestor of ancestors) touch(ancestor, { status: 'used', evidence: source });
    touch(current, indexed && mark.status === 'whole' ? { ...mark, status: 'dynamic', reason: 'indexed-element' } : mark);
    if (indexed) {
      if (!input.indices.has(path)) {
        if (input.nestedRemaining === 0) { cut(current, { kind: 'evidence-paths', maximum: pointLimit }); return; }
        input.nestedRemaining--;
      }
      input.indices.set(path, stronger(input.indices.get(path), { path, depth: fields.length, ...mark,
        type: current.types.length === 1 ? current.types[0] : undefined, source: current.source }));
    }
  }

  function external(input: Input, fields: readonly string[], use: Use, source: InputUsageEvidence) {
    if (fields.length > refDepth) { input.report.externalTruncated = true; return; }
    let path = label('arg', input.parameter.name);
    for (const field of fields) path = label(path, field);
    const previous = input.external.get(path);
    if (!previous && (input.external.size >= 8 || path.length > 2048)) { input.report.externalTruncated = true; return; }
    if (previous && (previous.status === 'whole' || use === 'access')) return;
    let types = input.root.types, remaining = 128;
    const spend = (steps = 1) => (remaining -= steps) >= 0;
    for (const field of fields) {
      const selection = shapes.select(types, field, spend);
      if (selection.limited) input.report.externalTruncated = true;
      if (!selection.targets.length) return;
      types = selection.targets;
    }
    const type = types.length === 1 ? types[0] : undefined;
    const composite = type === undefined || shapes.describe(type).composite;
    const status = use === 'dynamic' ? 'dynamic' : use === 'value' && composite ? 'whole' : 'used';
    input.external.set(path, stronger(previous, { path, depth: fields.length, status, type, evidence: source }));
  }

  function resolve(scope: Scope, reference: Reference, use: Use, rule: Rule, spend: (steps?: number) => boolean) {
    let [root, ...fields] = reference.parts;
    const source = evidence(rule, reference.expressionPath);
    if (reference.shifted) { uncertain(scope, 'temporal-context', source); return; }
    const owner = scope;
    if (root === 'steps' || root === 'history') {
      const site = sitePath(reference.parts.join('.'), name => scope.sites.has(name));
      const call = site && scope.sites.get(site.site);
      const child = call && scopes.get(call.args[1]);
      if (!site || !child) { uncertain(scope, 'invalid-path', source); return; }
      const parts = site.root === 'history' ? site.parts.slice(1) : site.parts;
      if (!parts.length) {
        if (use === 'access') return;
        root = 'arg';
        fields = [];
        use = 'dynamic';
      } else [root, ...fields] = parts;
      scope = child;
    }
    if (root !== 'arg') return;
    const note = (input: Input, rest: readonly string[]) => {
      if (scope === owner) record(scope, input, input.root, rest, use, source, spend);
      else if (scope.reported) external(input, rest, use, source);
    };
    if (!fields.length) {
      if (!scope.reported) return;
      for (const input of scope.inputs.values()) {
        if (!spend()) { uncertain(owner, 'limit', source, { kind: 'operation-work', maximum: owner.budget }); break; }
        note(input, []);
      }
      return;
    }
    const [name, ...rest] = fields;
    const input = scope.inputs.get(name);
    if (input) note(input, rest);
    else uncertain(owner, 'invalid-path', source);
  }

  function scanRules() {
    for (const rule of ir.rules) {
      if (rule.subject) {
        const target = rule.subject.model ?? rule.subject.type;
        const invariant: Invariant = { rule, facts: [] };
        const maximum = ruleWork;
        let remaining = maximum;
        expressionReferences(rule.args[0], '$', (ref, mode) => {
          if (ref.parts[0] !== 'self' || ref.shifted) return;
          invariant.facts.push({ fields: ref.parts.slice(1), mode, source: evidence(rule, ref.expressionPath) });
        }, (reason, bound?: ExpressionBound) => uncertain(invariant, reason, evidence(rule), bound?.kind === 'operation-work'
          ? { kind: 'invariant-work', maximum } : bound), () => --remaining >= 0);
        const parameter = target.endsWith('::parameters') && rule.subject.name !== undefined;
        if (!invariant.facts.length && !invariant.issue) continue;
        const catalog = parameter ? parameterInvariants : invariants;
        const key = parameter ? target + '.' + rule.subject.name : target;
        if (!catalog.has(key)) catalog.set(key, []);
        catalog.get(key)!.push(invariant);
        continue;
      }
      const scope = scopes.get(rule.owner);
      if (!scope?.reported || !scope.inputs.size && !scope.sites.size) continue;
      const spend = (steps = 1) => (scope.remaining -= steps) >= 0;
      const key = (type: string, at?: string, required = true) => {
        if (required && receivers.get(rule.owner)?.args[0] === type) return;
        const source = evidence(rule, at), inputs = scope.keys.get(type) ?? [];
        if (required && (inputs.length !== 1 || inputs[0].parameter.optional)) {
          uncertain(scope, 'invalid-path', source);
          return;
        }
        for (const input of inputs) {
          if (!spend()) { uncertain(scope, 'limit', source, { kind: 'operation-work', maximum: scope.budget }); break; }
          record(scope, input, input.root, [], 'value', source, spend);
        }
      };
      const stateKeys = new Set<string>();
      const state = (name: string, at?: string, mayBeSnapshot?: boolean) => {
        if (mayBeSnapshot && snapshots.has(scope.operation.id) || stateKeys.has(name)) return;
        const exact = protocols.get(name);
        if (exact && !exact.multiple && at !== undefined) return;
        stateKeys.add(name);
        if (exact) key(exact.type, at, exact.multiple);
        else if (at !== undefined) for (const type of protocolPrefixes.get(name) ?? []) {
          if (!spend()) { uncertain(scope, 'limit', evidence(rule, at), { kind: 'operation-work', maximum: scope.budget }); break; }
          key(type, at);
        }
      };
      const read = (expr: unknown, at: string, mode: Use | 'element' = 'value') => {
        if (expr === undefined) return;
        expressionReferences(expr, at, (ref, use) => resolve(scope, ref, use, rule, spend),
          (reason, bound?: ExpressionBound) => uncertain(scope, reason, evidence(rule, at), bound?.kind === 'operation-work'
            ? { ...bound, maximum: scope.budget } : bound), spend, mode, state);
      };
      const path = (selector: unknown, at: string) => {
        if (validPath(selector)) resolve(scope, { parts: selector.split('.'), expressionPath: at }, 'value', rule, spend);
        else uncertain(scope, 'invalid-path', evidence(rule, at));
      };
      const [a, b, c, d] = rule.args;
      read(timingPolicy(rule.kind) ? a : predicate(rule), '$');
      if (rule.kind === 'inputFlow') {
        const call = scope.sites.get(b), target = call && scopes.get(call.args[1]);
        const parentPrefix = rule.owner + '::parameters.', childPrefix = target && target.operation.id + '::parameters.';
        const input = typeof a === 'string' && a.startsWith(parentPrefix) ? scope.inputs.get(a.slice(parentPrefix.length)) : undefined;
        if (!call || !target || !childPrefix || !input || typeof c !== 'string' || !c.startsWith(childPrefix) ||
            !target.inputs.has(c.slice(childPrefix.length)) || d?.field !== undefined && !validPath(d.field) ||
            d?.each !== undefined && typeof d.each !== 'boolean') {
          uncertain(scope, 'invalid-path', evidence(rule));
          continue;
        }
        const fields: string[] = d?.field?.split('.') ?? [];
        if (inputElements(rule, call)) {
          if (d?.each === false || !repeating(call.args[2])) { uncertain(scope, 'invalid-path', evidence(rule)); continue; }
          fields.push('*');
        }
        record(scope, input, input.root, fields, 'value', evidence(rule, d?.field === undefined ? undefined : '$.field'), spend);
      } else if (rule.kind === 'call') {
        read(collectionExpr(c?.forEach), '$.forEach', 'element');
        if (c?.sequence !== undefined) path(c.sequence, '$.sequence');
      } else if (rule.kind === 'stateFlow') {
        if (a?.mode === 'close') path(a.value, '$.value');
        if (Array.isArray(a?.key)) for (let i = 0; i < a.key.length; i++) {
          if (!spend()) { uncertain(scope, 'limit', evidence(rule), { kind: 'operation-work', maximum: scope.budget }); break; }
          if (a.key[i] !== 'receiver' || !receivers.has(rule.owner)) path(a.key[i], '$.key[' + i + ']');
        }
      } else if (rule.kind === 'snapshot' && typeof b === 'string') key(b);
      else if ((rule.kind === 'transition' || rule.kind === 'outcome') && typeof a === 'string') {
        state(a.slice(0, a.lastIndexOf('.')));
      }
    }
  }

  scanRules();

  const catalogs = new Map<string, Invariant[] | null>();
  function applicable(type: string): Invariant[] | null {
    if (!invariantTypes.has(type)) return [];
    if (catalogs.has(type)) return catalogs.get(type)!;
    const direct: Invariant[] = [], ancestry = new Set([type]);
    for (const id of ancestry) {
      const shape = shapes.types.get(id), rules = invariants.get(id) ?? [];
      if (ancestry.size > invariantCatalogLimit || direct.length + rules.length > invariantCatalogLimit) {
        catalogs.set(type, null);
        return null;
      }
      if (shape?.base) ancestry.add(shape.base);
      for (const intersection of shape?.intersections ?? []) {
        if (ancestry.size > invariantCatalogLimit) break;
        ancestry.add(intersection);
      }
      direct.push(...rules);
    }
    catalogs.set(type, direct);
    return direct;
  }

  function applyInvariants() {
    if (!invariants.size && !parameterInvariants.size) return;
    const parents = new Map<string, Set<string>>();
    for (const type of invariants.keys()) invariantTypes.add(type);
    for (const type of shapes.types.values()) {
      for (const child of [type.base, type.element, ...type.elements ?? [], ...type.variants ?? [],
        ...type.intersections ?? [], ...type.properties?.map(p => p.type) ?? []]) {
        if (child === undefined) continue;
        if (!parents.has(child)) parents.set(child, new Set());
        parents.get(child)!.add(type.id);
      }
    }
    // В фикстурах модель базового типа может быть представлена подтипом.
    // Помечаем такие базы отдельно от прямых правил, чтобы не засчитывать
    // возможные инварианты подтипа как чтение на каждом входе базы.
    const possible = new Set(invariants.keys());
    for (const type of possible) {
      const base = shapes.types.get(type);
      if (base?.kind === 'Model' && base.base) {
        subtypeInvariants.add(base.base);
        possible.add(base.base);
      }
    }
    for (const type of subtypeInvariants) invariantTypes.add(type);
    for (const type of invariantTypes) for (const parent of parents.get(type) ?? []) invariantTypes.add(parent);

    for (const scope of scopes.values()) for (const input of scope.inputs.values()) {
      if (!scope.reported) continue;
      // Выражения инвариантов разобраны один раз. Отдельный предел
      // ограничивает привязку их фактов к адресам каждого параметра.
      const maximum = invariantProjectionWork;
      let remaining = maximum;
      const spend = (steps = 1) => (remaining -= steps) >= 0;
      const work = { kind: 'invariant-work' as const, maximum };
      const run = (invariant: Invariant, prefix: readonly string[], node = input.root) => {
        if (invariant.issue) uncertain(node, invariant.issue.reason!, invariant.issue.evidence, invariant.issue.limit);
        for (const fact of invariant.facts) {
          if (!spend()) { uncertain(node, 'limit', fact.source, work); break; }
          record(scope, input, input.root, [...prefix, ...fact.fields], fact.mode, fact.source, spend, work);
        }
      };
      for (const invariant of parameterInvariants.get(scope.operation.id + '::parameters.' + input.parameter.name) ?? []) {
        if (!spend()) { uncertain(input.root, 'limit', evidence(invariant.rule), work); break; }
        run(invariant, []);
      }
      if (!invariantTypes.has(input.parameter.type)) continue;
      const visit = (types: readonly string[], prefix: string[], parent?: Point, field?: string) => {
        if (types.length !== 1 || !invariantTypes.has(types[0]) || prefix.length >= reportDepth) return;
        let node = field === undefined ? input.root : parent?.children.get(field);
        const direct = applicable(types[0]);
        if (!direct) {
          if (node) uncertain(node, 'limit', undefined, { kind: 'invariant-catalog', maximum: invariantCatalogLimit });
          return;
        }
        if (!spend()) {
          if (node && direct.length) uncertain(node, 'limit', evidence(direct[0].rule), work);
          return;
        }
        // Продолжаем только по адресам, найденным в правилах. Типы,
        // достижимые под остальными полями, помечаются при выдаче.
        for (const invariant of direct) {
          if (!spend()) { if (node) uncertain(node, 'limit', evidence(invariant.rule), work); break; }
          const property = invariant.rule.subject?.name;
          run(invariant, property === undefined ? prefix : [...prefix, property], node);
        }
        if (field !== undefined) node = parent?.children.get(field);
        if (node && remaining >= 0) node.invariantsReviewed = true;
        const children = new Map(node?.children);
        for (const [name, child] of children) visit(child.types, [...prefix, name], node, name);
        if (prefix.length === 0) for (const field of shapes.children(types)) {
          if (!spend()) break;
          if (!children.has(field.name) && applicable(field.type)?.length) {
            visit([field.type], [field.name], node, field.name);
          }
        }
      };
      visit(input.root.types, []);
    }
  }

  applyInvariants();

  const operations: InputOperationUsage[] = [], primary: Generator<void>[] = [], nested: Generator<void>[] = [];
  let output = pathBudget;
  function emit(input: Input, result: InputPathUsage) {
    if (output <= 0) { truncate(input, { kind: 'report-paths', maximum: pathBudget }); return false; }
    if (result.path.length > 2048) { truncate(input, { kind: 'path-length', maximum: 2048 }); return false; }
    input.report.paths.push(result);
    output--;
    return true;
  }

  function describe(scope: Scope, node: Point, path: string, depth: number, blocked?: Mark): InputPathUsage {
    const type = node.types.length === 1 ? node.types[0] : undefined;
    const shape = type === undefined ? undefined : shapes.describe(type);
    const issue = node.issue ?? blocked ?? scope.issue;
    let mark = node.mark;
    if (mark?.status !== 'whole' && mark?.status !== 'dynamic') {
      if (issue?.reason === 'limit' && !mark) mark = issue;
      else if (!scope.localEvidence && !mark) mark = issue ?? { status: 'insufficient', reason: 'no-input-evidence' };
      else if (type === undefined || shape?.opaque) mark = { ...mark, status: 'dynamic', reason: 'open-type' };
      else if (shape?.limited) { partial = true; mark = { ...mark, status: 'insufficient', reason: 'limit' }; }
      else if (!mark) mark = issue ? { ...issue, status: 'insufficient' }
        : type !== undefined && invariantTypes.has(type) ? { status: 'insufficient', reason: 'nested-invariant' }
          : { status: 'candidate' };
      else if (node.issue) mark = { ...mark, reason: node.issue.reason };
    }
    const final: Mark = mark ?? { status: 'insufficient' };
    const { status, reason, evidence } = final;
    return { path, depth, type, source: node.source, status, reason, evidence };
  }

  function* children(scope: Scope, input: Input, node: Point, path: string, depth: number,
      ancestorIssue?: Mark): Generator<void> {
    const pending = node.types.some(type => {
      if (subtypeInvariants.has(type)) return true;
      if (!invariantTypes.has(type)) return false;
      // При проекции объединения несколько вариантов могут дать один тип
      // потомка. Инвариант исходного варианта всё ещё может читать его поля.
      if (node.types.length !== 1 || shapes.describe(type).opaque) return true;
      if (node.invariantsReviewed) return false;
      const direct = applicable(type);
      return direct === null || direct.length > 0;
    });
    const ownIssue: Mark | undefined = pending ? { status: 'insufficient', reason: 'nested-invariant' } : undefined;
    const issue = node.issue ?? (node.mark?.status === 'whole' || node.mark?.status === 'dynamic' ? node.mark : ancestorIssue ?? ownIssue);
    function* entries(): Generator<[string, Point]> {
      yield* node.children;
      if (depth === 1 || !issue || issue.status === 'insufficient') {
        for (const field of shapes.children(node.types)) if (!node.children.has(field.name)) {
          yield [field.name, point([field.type], field.source)];
        }
      }
    }
    // Раскрываем подтверждённые ветви. Кандидат на уровне объекта
    // включает всю неупомянутую ветвь; перечислять её потомков не нужно.
    const wildcard = node.types.length === 1 && shapes.describe(node.types[0]).tuple && node.children.get('*');
    for (const [field, child] of entries()) {
      const blocked = !issue && wildcard && field !== '*'
        ? { status: 'insufficient' as const, reason: 'computed-selector' as const, evidence: wildcard.mark?.evidence } : issue;
      const at = label(path, field), item = describe(scope, child, at, depth, blocked);
      if (!emit(input, item)) return;
      if (item.reason === 'limit') truncate(input, child.issue?.limit ?? scope.issue?.limit ??
        { kind: 'inheritance', maximum: 64 });
      if (child.children.size || child.mark?.status === 'used' && item.status === 'used') {
        if (depth >= reportDepth) {
          if (child.children.size || !shapes.children(child.types).next().done) {
            truncate(input, { kind: 'report-depth', maximum: reportDepth, evidence: child.mark?.evidence });
          }
        } else nested.push(children(scope, input, child, at, depth + 1, blocked));
      }
      yield;
    }
  }

  function* indexed(input: Input): Generator<void> {
    for (const item of input.indices.values()) {
      if (item.depth > reportDepth) { truncate(input, { kind: 'report-depth', maximum: reportDepth, evidence: item.evidence }); continue; }
      if (!emit(input, item)) return;
      yield;
    }
  }

  for (const scope of scopes.values()) {
    if (!scope.reported) continue;
    const parameters: InputParameterUsage[] = [];
    operations.push({ operation: scope.operation.id, source: scope.operation.source, parameters });
    for (const input of scope.inputs.values()) {
      parameters.push(input.report);
      if (input.external.size) input.report.external = [...input.external.values()];
      const path = label('arg', input.parameter.name), root = describe(scope, input.root, path, 0);
      if (root.reason === 'limit' || scope.issue?.reason === 'limit') {
        truncate(input, input.root.issue?.limit ?? scope.issue?.limit ?? { kind: 'inheritance', maximum: 64 });
      }
      if (!emit(input, root)) continue;
      primary.push(children(scope, input, input.root, path, 1));
      if (input.indices.size) nested.push(indexed(input));
    }
  }

  function render(pending: Generator<void>[]) {
    // Каждый проход выдаёт по одному пути на ветвь, прежде чем вернуться
    // к первой. Широкая ранняя операция не забирает бюджет соседей.
    let cursor = 0;
    while (cursor < pending.length) {
      const task = pending[cursor++];
      if (!task.next().done) pending.push(task);
    }
  }
  render(primary);
  render(nested);
  return { status: partial ? 'partial' : 'evaluated', operations };
}
