import { predicate } from './coverage.mjs';
import { record } from './expression-values.mjs';
import { checkOutcomeConditions, outcomeSpend, outcomeTypeTests } from './outcome-conditions.mjs';
import { protocolOf } from './termination.mjs';
import type { TypeIndex } from './trace-types.mjs';
import type { Operation, ReportRule, Rule } from './model.mjs';

export interface TransitionOutcome {
  operation: string;
  protocol: string;
  state: string;
  outcome: string;
  rule: string;
  applicable: boolean;
  status: 'forbidden' | 'allowed' | 'unknown' | 'contradiction';
  reason: 'contract-excludes-outcome' | 'declared-forbidden' | 'declared-allowed' |
    'no-proof' | 'limit' | 'invalid-condition' | 'inconsistent-contract' | 'conflicting-outcome';
  rules: string[];
  transition?: string;
}

export function outcomePolicy(rule: Rule) {
  const [state, outcome, mode] = rule.args;
  if (rule.kind === 'outcome' && rule.args.length === 3 && typeof state === 'string' &&
      typeof outcome === 'string' && (mode === 'allowed' || mode === 'forbidden')) {
    return { state, outcome, mode: mode as 'allowed' | 'forbidden' };
  }
}

// Только прямое положительное требование задаёт область проверки независимо
// от переходов. Упоминание чужого состояния в постусловии или охране этого не делает.
export function requiredStates(rule: Rule): string[] {
  if (rule.kind !== 'requires') return [];
  const states: string[] = [], pending: unknown[] = [predicate(rule)];
  for (const expr of pending) {
    if (!record(expr)) continue;
    if (typeof expr.inState === 'string') states.push(expr.inState);
    else if (Array.isArray(expr.and)) for (const item of expr.and) pending.push(item);
    else if (Array.isArray(expr.eq)) {
      const [a, b] = expr.eq;
      const [path, value] = typeof a === 'string' ? [b, a] : [a, b];
      if (typeof value !== 'string' || !record(path)) continue;
      const name = typeof path.old === 'string' ? path.old :
        typeof path.path === 'string' ? /^(?:old|state)\.(.+)$/.exec(path.path)?.[1] : undefined;
      if (name) states.push(name + '.' + value);
    }
  }
  return states;
}

interface Context {
  operation: Operation;
  state: string;
  states: string[];
  anchor: Rule;
  applicable: boolean;
  declarations: Rule[];
  annotations: Rule[];
  invalid: Rule[];
  contradictory: Rule[];
  transitions: Rule[];
  declaredTransitions: Rule[];
  limit?: boolean;
  report: ReportRule;
}

type IsBoolean = (rule: Rule, path: string, outcome: string) => boolean;
type Incompatible = { status: 'impossible'; rules: Set<Rule> };
type Potential = { status: 'possible' | 'limit' };

export function outcomeCheck(index: TypeIndex, isBoolean: IsBoolean) {
  const testResult = outcomeTypeTests(index);
  const signatures = new Map<Operation, Set<string>>();

  return function check({ operation, state, states, anchor, applicable, declarations, annotations,
    invalid, contradictory, transitions, declaredTransitions, limit, report }: Context) {
    const spend = outcomeSpend();
    const before = annotations.filter(r => r.kind !== 'ensures'), after = annotations.filter(r => r.kind !== 'requires');
    const protocol = protocolOf(state);
    const outgoing = Map.groupBy(transitions, rule => String(rule.args[2]));
    const declared = Map.groupBy(declaredTransitions, rule => String(rule.args[2]));
    const policies = Map.groupBy(declarations, rule => outcomePolicy(rule)!.outcome);
    if (!signatures.has(operation)) signatures.set(operation, new Set(operation.returns));
    const signature = signatures.get(operation)!;
    const needsProof = annotations.length > 0 || declarations.length > 0 || invalid.length > 0 || contradictory.length > 0;
    const compact = signature.size > 256 || !!limit;
    const candidates = compact ? new Set(policies.keys()) : signature;
    const unconditionallyForbidden = new Map<string, Incompatible | Potential>();
    const solve = (outcome: string, to: string, guard?: Rule) => checkOutcomeConditions(
      { protocol, from: state, to, outcome, before, after, guard },
      (rule, path) => isBoolean(rule, path, outcome), testResult, spend);

    function independently(outcome: string): Incompatible | Potential {
      if (!annotations.length) return { status: 'possible' };
      const rules = new Set<Rule>();
      for (const to of states) {
        const answer = solve(outcome, to);
        if (answer.status !== 'impossible') return answer;
        for (const rule of answer.rules) rules.add(rule);
      }
      return { status: 'impossible', rules };
    }
    function show(rules: Iterable<Rule>) {
      return [...new Set([...rules].map(r => r.id))];
    }
    if (!compact && !invalid.length && !contradictory.length) {
      for (const outcome of signature) unconditionallyForbidden.set(outcome, independently(outcome));
    }
    const exhausted = (compact && needsProof) || [...unconditionallyForbidden.values()].some(proof => proof.status === 'limit');
    const possible = [...unconditionallyForbidden].flatMap(([outcome, proof]) => proof.status === 'possible' ? [outcome] : []);
    const available = possible.filter(outcome => !policies.get(outcome)?.some(rule => outcomePolicy(rule)?.mode === 'forbidden'));
    const impossible = [...unconditionallyForbidden.values()].flatMap(proof => proof.status === 'impossible' ? [...proof.rules] : []);
    const forbidden = declarations.filter(rule => outcomePolicy(rule)?.mode === 'forbidden');
    const inconsistent = contradictory.length > 0 || signature.size > 0 && !compact && !invalid.length && !exhausted && !available.length;
    const common = contradictory.length ? contradictory : [...impossible, ...forbidden];
    if (inconsistent && !contradictory.length) {
      // Если исчезли все исходы, запрет отдельного исхода ничего не объясняет.
      const rules = show(common);
      report(common[0] ?? anchor, 'transition.outcome-conflict',
        'Из ' + state + ' условия и декларации исключают все исходы. Основания — ' + rules.join(', '),
        'error', { operation: operation.id, protocol, state, rules, reason: 'inconsistent-contract' });
    }

    const rows: TransitionOutcome[] = [], missing: TransitionOutcome[] = [];
    const rejected = new Set<Rule>();
    for (const outcome of candidates) {
      const rules = policies.get(outcome) ?? [];
      if (!applicable && !rules.length) continue;
      const allow = rules.find(r => outcomePolicy(r)?.mode === 'allowed');
      const forbid = rules.find(r => outcomePolicy(r)?.mode === 'forbidden');
      const proof = unconditionallyForbidden.get(outcome);
      const edges = declared.get(outcome) ?? [], valid = outgoing.get(outcome) ?? [];
      const row: TransitionOutcome = { operation: operation.id, protocol, state, outcome, status: 'unknown',
        reason: 'no-proof', rules: [], rule: anchor.id, applicable };
      function set(status: TransitionOutcome['status'], reason: TransitionOutcome['reason'], rules: Iterable<Rule> = []) {
        Object.assign(row, { status, reason, rules: show(rules) });
      }
      function conflict(rule: Rule, explanation: string, evidence: Iterable<Rule>) {
        set('contradiction', 'conflicting-outcome', [...evidence, rule]);
        report(rule, 'transition.outcome-conflict',
          'Исход ' + outcome + ' из ' + state + ' ' + explanation + '. Основания — ' + row.rules.join(', '),
          'error', { operation: operation.id, protocol, state, rules: row.rules, value: outcome,
            otherRule: row.rules.find(id => id !== rule.id), reason: row.reason });
      }

      if (allow && forbid) conflict(allow, 'одновременно разрешён и запрещён', [forbid]);
      if (forbid) for (const edge of edges) {
        conflict(edge, 'запрещён декларацией @outcome', [forbid]);
        rejected.add(edge);
      }
      if (proof?.status === 'impossible') {
        if (allow && !forbid) conflict(allow, 'разрешён декларацией @outcome и исключён условиями', proof.rules);
        if (!forbid && !inconsistent) for (const edge of valid) {
          conflict(edge, 'объявлен переходом и исключён условиями', proof.rules);
          rejected.add(edge);
        }
      }
      if (!forbid && proof?.status === 'possible' && !inconsistent) for (const edge of valid) {
        if (!annotations.length) break;
        const answer = solve(outcome, edge.args[1], edge);
        if (answer.status === 'impossible') {
          conflict(edge, 'несовместим с условиями для перехода в ' + edge.args[1], answer.rules);
          rejected.add(edge);
        }
      }

      if (row.status !== 'contradiction') {
        if (inconsistent) set('contradiction', 'inconsistent-contract', common);
        else if (invalid.length) set('unknown', 'invalid-condition', invalid);
        else if (exhausted) set('unknown', 'limit');
        else if (forbid) set('forbidden', 'declared-forbidden', [forbid]);
        else if (proof?.status === 'impossible') set('forbidden', 'contract-excludes-outcome', proof.rules);
        else if (allow) set('allowed', 'declared-allowed', [allow]);
      }
      const transition = valid.find(edge => !rejected.has(edge));
      if (transition) row.transition = transition.id;
      if (!transition && applicable && row.status !== 'forbidden') missing.push(row);
      // Обычный объявленный переход уже находится в графе. Сюда попадают
      // пары с отдельным выводом, декларацией или пропуском.
      if (row.status !== 'unknown' || !transition || rules.length) rows.push(row);
    }
    let count = missing.length;
    const examples = missing.slice(0, 12).map(row => row.outcome);
    if (compact && applicable) {
      let covered = outgoing.size;
      for (const row of rows) if (!row.transition && outgoing.has(row.outcome)) covered--;
      count = signature.size - covered;
      examples.length = 0;
      const rejectedOutcomes = new Set(rows.filter(row => !row.transition).map(row => row.outcome));
      for (const type of signature) {
        if (examples.length === Math.min(12, count)) break;
        if (!outgoing.has(type) || rejectedOutcomes.has(type)) examples.push(type);
      }
      for (const outcome of examples) if (!policies.has(outcome)) {
        rows.push({ operation: operation.id, protocol, state, outcome, rule: anchor.id, applicable,
          status: 'unknown', reason: exhausted ? 'limit' : 'no-proof', rules: [] });
      }
    }
    if (count) {
      const withoutRows = count - missing.length;
      const transitionMissing = { total: count, allowed: 0,
        unknown: !exhausted && !inconsistent && !invalid.length ? withoutRows : 0,
        limited: exhausted ? withoutRows : 0 };
      for (const row of missing) {
        if (row.status === 'allowed') transitionMissing.allowed++;
        else if (row.reason === 'no-proof') transitionMissing.unknown++;
        else if (row.reason === 'limit') transitionMissing.limited++;
      }
      report(anchor, 'transition.missing',
        'Нет явного перехода из ' + state + ' для ' + examples.join(', ') +
        (count > examples.length ? ' и ещё ' + (count - examples.length) : '') +
        (exhausted ? '. Достигнут предел анализа условий' : ''),
        'warning', { operation: operation.id, protocol, state, rules: [...new Set(missing.flatMap(row => row.rules))],
          transitionMissing, ...(exhausted && { reason: 'limit' }) });
    }
    return { rows, rejected };
  };
}
