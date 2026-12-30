import { isDeepStrictEqual } from 'node:util';
import { conditionDag } from './condition-dag.mjs';
import { conditionOrigin } from './condition-origin.mjs';
import { record } from './expression-values.mjs';
import { outcomeTypeTests } from './outcome-conditions.mjs';
import { predicate } from './rule-predicate.mjs';
import { stateFlow } from './state-flow.mjs';
import type { AssertionInspection, AssertionTruth } from './expression-check-dag.mjs';
import type { ConditionOrigin, ConditionSource, Operation, Parameter, Rule, SourceLocation, SpecType } from './model.mjs';

export type FormalizationRuleStatus = 'checkable' | 'declared' | 'inapplicable' | 'rejected' | 'unchecked';

export interface FormalizationWitness {
  rule: string;
  source: SourceLocation;
  kind: string;
  status: FormalizationRuleStatus;
  operator?: string;
  target?: string;
  outcome?: string;
  from?: string;
  site?: string;
  after?: string;
  on?: string | boolean;
  conditional?: boolean;
  expressionPath?: string;
  conditionOrigin?: ConditionOrigin;
  dependsOn?: readonly string[];
}

export interface FormalizationFacet {
  status: 'specified' | 'conditional' | 'unknown';
  evidence: FormalizationWitness[];
}

export interface OperationFormalization {
  id: string;
  source?: SourceLocation;
  inputs: { parameters: Parameter[]; requirements: FormalizationFacet };
  success: { types: string[]; typeRules: FormalizationFacet; composition: FormalizationFacet };
  rejections: { types: string[]; conditions: FormalizationFacet };
  dataChanges: FormalizationFacet;
  sideEffects: FormalizationFacet;
  otherRules: FormalizationWitness[];
}

type RuleDetail = Pick<FormalizationWitness, 'operator' | 'target' | 'outcome' | 'from' | 'site' | 'after' | 'on' |
  'conditional' | 'expressionPath'>;
const dataRules = new Set(['snapshot', 'writes', 'creates', 'invalidates', 'atomic', 'consumes', 'stateFlow', 'recoveryPlan']);
const effectRules = new Set(['reads', 'writes', 'creates', 'invalidates', 'consumes', 'acquires', 'releases', 'exclusive', 'atomic',
  'emits', 'handles', 'trigger', 'forbids', 'finally', 'compensates', 'waitsFor', 'delivers', 'parallel', 'join',
  'async', 'idempotent', 'cancellable', 'timeout', 'retry', 'scheduled', 'recoveryPlan']);
const comparison = new Set(['eq', 'ne', 'lt', 'le', 'gt', 'ge', 'exists', 'absent', 'isNull', 'contains', 'subset']);
const facet = (): FormalizationFacet => ({ status: 'unknown', evidence: [] });
const string = (value: unknown) => typeof value === 'string' ? value : undefined;
const literal = (value: unknown) => record(value) && Object.hasOwn(value, 'literal') ? value.literal : value;
const under = (path: string | undefined, base: string) => path !== undefined && (path === base || path.startsWith(base + '.'));

function pathOf(value: unknown): string | undefined {
  if (!record(value)) return;
  if (typeof value.path === 'string') return value.path;
  if (typeof value.old === 'string') return 'old.' + value.old;
  if (typeof value.new === 'string') return 'new.' + value.new;
}

function typeTest(value: unknown): { op: 'is' | 'isAssignable'; type: string; positive: boolean } | undefined {
  let positive = true;
  for (let depth = 0; record(value) && depth <= 64; depth++) {
    const names = Object.keys(value);
    if (names.length !== 1) return;
    const [op] = names, operand = value[op];
    if (op === 'not') {
      positive = !positive;
      value = operand;
      continue;
    }
    if ((op === 'is' || op === 'isAssignable') && Array.isArray(operand) && pathOf(operand[0]) === 'result') {
      const type = string(literal(operand[1]));
      if (type !== undefined) return { op, type, positive };
    }
    return;
  }
}

export function operationFormalization(operation: Operation, types: ReadonlyMap<string, SpecType>,
    sources: readonly ConditionSource[] | undefined, testOutcome: ReturnType<typeof outcomeTypeTests>) {
  const row: OperationFormalization = {
    id: operation.id, source: operation.source,
    inputs: { parameters: operation.parameters, requirements: facet() },
    success: { types: [], typeRules: facet(), composition: facet() },
    rejections: { types: [], conditions: facet() },
    dataChanges: facet(), sideEffects: facet(), otherRules: [],
  };
  for (const type of operation.returns) {
    if (types.get(type)?.error) row.rejections.types.push(type);
    else if (type !== 'never') row.success.types.push(type);
  }
  const errorTypes = new Set(row.rejections.types), resultTypes = new Set(row.success.types);
  function scope(candidates: string[]) {
    return { candidates, success: candidates.some(type => !errorTypes.has(type)),
      rejection: candidates.some(type => errorTypes.has(type)) };
  }
  const unrestricted = scope([...resultTypes, ...errorTypes]);

  function add(rule: Rule, status: FormalizationRuleStatus, dependsOn: readonly string[],
      fixedTruths: WeakMap<object, boolean | null>, parameter?: Parameter, assertion?: AssertionInspection) {
    const expression = predicate(rule);
    const base = { rule: rule.id, source: rule.source, kind: rule.kind, status, ...(dependsOn.length && { dependsOn }) };
    let placed = false;
    function witness(section: FormalizationFacet | undefined, detail: RuleDetail = {}) {
      placed = true;
      const at = detail.expressionPath ?? (expression === undefined ? undefined : '$');
      const origin = at === undefined ? undefined : conditionOrigin(sources, rule, at);
      (section?.evidence ?? row.otherRules).push({ ...base, ...detail, ...(at !== undefined && { expressionPath: at }),
        ...(origin && { conditionOrigin: origin }) });
      if (section && status === 'checkable' && section.status !== 'specified') {
        section.status = detail.conditional ? 'conditional' : 'specified';
      }
    }

    if (parameter) {
      witness(row.inputs.requirements, { target: 'arg.' + parameter.name, conditional: parameter.optional });
      return;
    }
    const [a, b, c] = rule.args ?? [];
    switch (rule.kind) {
      case 'requires':
      case 'inputFlow':
      case 'authorizedBy':
        witness(row.inputs.requirements, { target: string(a), conditional: rule.kind !== 'requires' && expression !== undefined });
        break;
      case 'ensures':
      case 'invariant':
        assertions(expression, witness, fixedTruths, assertion);
        break;
      case 'call': {
        const options = record(c) ? c : {};
        const after = string(options.after);
        const on = typeof options.on === 'boolean' ? options.on : string(options.on);
        witness(row.sideEffects, { target: string(b), site: string(a), after, on,
          conditional: expression !== undefined || after !== undefined || on !== undefined || options.forEach !== undefined });
        break;
      }
      case 'returnFlow': {
        const outcome = string(c);
        witness(outcome && errorTypes.has(outcome) ? row.rejections.conditions : row.success.composition,
          { target: string(a), outcome, conditional: true });
        break;
      }
      case 'outcome':
      case 'transition': {
        const transition = rule.kind === 'transition';
        const outcome = string(transition ? c : b), from = string(a);
        const detail = { outcome, from, conditional: true, operator: transition ? undefined : string(c) };
        if (outcome && errorTypes.has(outcome)) witness(row.rejections.conditions, detail);
        else if (outcome && resultTypes.has(outcome)) witness(row.success.typeRules, detail);
        if (transition) witness(row.dataChanges, { ...detail, target: string(b) });
        break;
      }
    }
    const guarded = expression !== undefined || rule.kind === 'atomic';
    if (dataRules.has(rule.kind)) witness(row.dataChanges,
      { target: rule.kind === 'stateFlow' ? stateFlow(rule)?.state : string(a), conditional: guarded });
    if (effectRules.has(rule.kind)) witness(row.sideEffects,
      { target: string(a), conditional: guarded });
    if (!placed) witness(undefined);
  }

  function assertions(root: unknown, witness: (section: FormalizationFacet | undefined, detail: RuleDetail) => void,
      fixedTruths: WeakMap<object, boolean | null>, assertion?: AssertionInspection) {
    type Scope = ReturnType<typeof scope>;
    interface Context { expr: unknown; path: string; conditional: boolean; outcomes: Scope; truth?: AssertionTruth }
    const pending: (Context | Iterator<Context>)[] = [
      { expr: root, path: '$', conditional: false, outcomes: unrestricted, truth: assertion?.root },
    ];
    // Проверенный синтаксис уже ограничен бюджетом inspect, а развёрнутый
    // размер доверенного DAG — бюджетом нормализации. У произвольного
    // непроверенного входа сохраняется прежний предел обхода.
    const boundedSyntax = !!(assertion?.checked || conditionDag(root));
    let slots = boundedSyntax ? Infinity : 2047;
    const witnessable = new WeakMap<object, boolean>();
    function canWitness(expr: unknown): boolean {
      if (!record(expr)) return false;
      if (!conditionDag(expr)) return true;
      const cached = witnessable.get(expr);
      if (cached !== undefined) return cached;
      const names = Object.keys(expr);
      const [op] = names, value = expr[op];
      let possible = false;
      if (names.length === 1) {
        if (op === 'and' && Array.isArray(value)) possible = value.some(canWitness);
        else if (op === 'let' && Array.isArray(value)) possible = canWitness(value[2]);
        else if ((op === 'define' || op === 'implies') && Array.isArray(value)) possible = canWitness(value[1]);
        else if (op === 'if' && Array.isArray(value)) possible = canWitness(value[1]) || canWitness(value[2]);
        else if (op === 'changed' || op === 'unchanged' || op === 'entered' || op === 'exited' || typeTest(expr)) possible = true;
        else if (op === 'path' || comparison.has(op)) {
          const args = op === 'path' ? [expr] : Array.isArray(value) ? value.slice(0, 2) : [value];
          possible = args.some(arg => {
            const target = pathOf(arg);
            return under(target, 'result') || !!target?.startsWith('new.');
          });
        }
      }
      witnessable.set(expr, possible);
      return possible;
    }
    const known = (test: unknown, truth?: AssertionTruth) =>
      (truth ? truth.test : record(test) ? fixedTruths.get(test) : undefined) ?? literal(test);
    function narrow(outcomes: Scope, guard: unknown, positive: boolean) {
      // Открытые варианты остаются возможными. На длинной сигнатуре
      // сохраняем общую область, ограничивая работу на один фрагмент.
      if (outcomes.candidates.length > 128) return outcomes;
      const test = typeTest(guard);
      if (!test) return outcomes;
      const excluded = test.positive !== positive;
      const candidates = outcomes.candidates.filter(outcome =>
        testOutcome(outcome, test.type, test.op) !== excluded);
      return candidates.length === outcomes.candidates.length ? outcomes : scope(candidates);
    }
    while (pending.length) {
      const item = pending.pop()!;
      if ('next' in item) {
        const next = item.next();
        if (!next.done) pending.push(item, next.value);
        continue;
      }
      const { expr, path, conditional, outcomes, truth } = item;
      if (!record(expr)) continue;
      const names = Object.keys(expr);
      if (names.length !== 1) continue;
      const [op] = names, value = expr[op];
      const detail = { expressionPath: path, conditional, operator: op,
        ...(outcomes.candidates.length === 1 && { outcome: outcomes.candidates[0] }) };
      const child = (expr: unknown, index: number, scoped: boolean, variants: Scope): Context =>
        ({ expr, path: path + '.' + op + '[' + index + ']', conditional: scoped, outcomes: variants,
          truth: truth?.children?.get(index) });
      const push = (expr: unknown, index: number, scoped = conditional, variants = outcomes) => {
        if (slots > 0 && (!boundedSyntax || canWitness(expr))) {
          slots--;
          pending.push(child(expr, index, scoped, variants));
        }
      };
      if (op === 'and' && Array.isArray(value)) {
        const length = Math.min(slots, value.length);
        let intersection = outcomes;
        for (let i = 0; i < length; i++) intersection = narrow(intersection, value[i], true);
        // Каждый операнд and является следствием всего утверждения.
        if (boundedSyntax) {
          function* conjuncts(args: readonly unknown[]) {
            for (let i = 0; i < args.length; i++) if (canWitness(args[i])) yield child(args[i], i, conditional, intersection);
          }
          pending.push(conjuncts(value));
        } else {
          for (let i = length - 1; i >= 0; i--) push(value[i], i, conditional, intersection);
        }
        continue;
      }
      if (Array.isArray(value) && (op === 'let' || op === 'define')) {
        const index = op === 'let' ? 2 : 1;
        push(value[index], index);
        continue;
      }
      if (op === 'if' && Array.isArray(value)) {
        const test = known(value[0], conditionDag(expr) ? truth : undefined);
        if (test !== true) push(value[2], 2, conditional || test !== false, narrow(outcomes, value[0], false));
        if (test !== false) push(value[1], 1, conditional || test !== true, narrow(outcomes, value[0], true));
        continue;
      }
      if (op === 'implies' && Array.isArray(value)) {
        const test = known(value[0], conditionDag(expr) ? truth : undefined);
        if (test !== false) push(value[1], 1, conditional || test !== true, narrow(outcomes, value[0], true));
        continue;
      }
      const type = typeTest(expr);
      if (type && (errorTypes.has(type.type) || resultTypes.has(type.type))) {
        witness(errorTypes.has(type.type) ? row.rejections.conditions : row.success.typeRules,
          { ...detail, operator: type.positive ? type.op : 'not-' + type.op, outcome: type.type, target: 'result' });
        continue;
      }
      if ((op === 'unchanged' || op === 'changed') && typeof value === 'string') {
        witness(row.dataChanges, { ...detail, target: value });
        continue;
      }
      if (op === 'entered' || op === 'exited') {
        witness(row.dataChanges, { ...detail, target: string(value) });
        continue;
      }
      const operands = op === 'path' ? [expr] : comparison.has(op) && Array.isArray(value) ? value.slice(0, 2) : [value];
      if (!(op === 'path' || comparison.has(op)) || operands.length === 2 && isDeepStrictEqual(operands[0], operands[1])) continue;
      const observed = new Set(operands.map(pathOf));
      for (const target of observed) {
        if (under(target, 'result')) {
          const section = outcomes.success === outcomes.rejection ? undefined
            : outcomes.rejection ? row.rejections.conditions : row.success.composition;
          witness(section, { ...detail, target });
        }
        if (target?.startsWith('new.')) {
          const other = literal(operands.find(operand => pathOf(operand) !== target));
          const empty = op === 'eq' && Array.isArray(other) && other.length === 0;
          witness(row.dataChanges, { ...detail, target, operator: empty ? 'empty' : op });
        }
      }
    }
  }

  return { row, add };
}

const statusLabels: Record<FormalizationFacet['status'], string> = {
  specified: 'есть правило', conditional: 'по условию', unknown: 'не установлено',
};

export function formalizationMatrixLines(matrix: readonly OperationFormalization[]) {
  const lines = ['Свидетельства по операциям — ' + matrix.length];
  const signature = (types: string[]) => types.join(' | ') || 'нет объявлений';
  for (const row of matrix.slice(0, 5)) {
    const { id, inputs, success, rejections, dataChanges, sideEffects } = row;
    lines.push('  ' + id + ' — входы ' + signature(inputs.parameters.map(p => p.name + (p.optional ? '?' : '') + ' ' + p.type)) +
      ', требования — ' + statusLabels[inputs.requirements.status] +
      ', тип успеха ' + signature(success.types) + ', состав — ' + statusLabels[success.composition.status] +
      ', отказы ' + signature(rejections.types) + ', условия — ' + statusLabels[rejections.conditions.status] +
      ', изменения — ' + statusLabels[dataChanges.status] + ', эффекты — ' + statusLabels[sideEffects.status]);
  }
  if (matrix.length) lines.push('  Все свидетельства и координаты правил — --format json');
  return lines;
}
