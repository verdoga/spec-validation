import { predicate } from './coverage.mjs';
import { primitive, record } from './expression-values.mjs';
import { boundedOutcomeTypeTests, checkOutcomeConditions } from './outcome-conditions.mjs';
import { feasibilityLimitThreshold, type FeasibilityLimitCode } from './feasibility-diagnosis.mjs';
import { currentLimits, recordOutcome } from './compute-limits.mjs';
import { protocolOf } from './termination.mjs';
import { entryWitness, type EntryProtocol } from './transition-entry.mjs';
import type { TypeIndex } from './trace-types.mjs';
import type { Operation, ReportRule, Rule, Spec } from './model.mjs';

export interface TransitionOutcome {
  operation: string;
  protocol: string;
  state: string;
  outcome: string;
  rule: string;
  applicable: boolean;
  status: 'forbidden' | 'allowed' | 'unknown' | 'contradiction';
  reason: 'contract-excludes-outcome' | 'declared-forbidden' | 'declared-allowed' |
    'requires-excludes-state' | 'no-proof' | 'limit' | 'invalid-condition' | 'inconsistent-contract' | 'conflicting-outcome';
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
  const states = new Set<string>(), visited = new WeakSet<object>();
  const pending: Record<string, unknown>[] = [];
  function enqueue(expr: unknown) {
    if (!record(expr) || visited.has(expr)) return;
    visited.add(expr);
    pending.push(expr);
  }
  enqueue(predicate(rule));
  for (const expr of pending) {
    if (typeof expr.inState === 'string') states.add(expr.inState);
    else if (Array.isArray(expr.and)) {
      if (visited.has(expr.and)) continue;
      visited.add(expr.and);
      for (const item of expr.and) enqueue(item);
    } else if (Array.isArray(expr.eq)) {
      const [a, b] = expr.eq;
      const [path, value] = typeof a === 'string' ? [b, a] : [a, b];
      if (typeof value !== 'string' || !record(path)) continue;
      const name = typeof path.old === 'string' ? path.old :
        typeof path.path === 'string' ? /^(?:old|state)\.(.+)$/.exec(path.path)?.[1] : undefined;
      if (name) states.add(name + '.' + value);
    }
  }
  return [...states];
}

interface Context {
  operation: Operation;
  state: string;
  states: string[];
  anchor: Rule;
  applicable: boolean;
  declarations: Rule[];
  annotations: Rule[];
  entryConditions?: Rule[];
  entryProtocol?: EntryProtocol;
  invalid: Rule[];
  contradictory: Rule[];
  transitions: Rule[];
  declaredTransitions: Rule[];
  limit?: boolean;
  outcome?: string;
  report: ReportRule;
}

type IsBoolean = (rule: Rule, path: string, outcome: string) => boolean;
type Proof = ReturnType<typeof checkOutcomeConditions>;
type LimitReason = Extract<Proof, { status: 'limit' }>['reason'];
type OutcomeWork = { used: number; reason?: LimitReason; entryLimit?: FeasibilityLimitCode; edge?: Rule };

const entryLimitDetails: Partial<Record<FeasibilityLimitCode, string>> = {
  'operation-parameters': 'число параметров при поиске допустимого входа',
  'fixture-items': 'число элементов в образце допустимого входа',
  'candidate-combinations': 'число проверенных сочетаний при поиске допустимого входа',
  'condition-evaluation-exact-scale': 'число дробных разрядов при вычислении условия входа',
};

function needsGuardProof(edge: Rule) {
  const guard = predicate(edge);
  if (guard === undefined || guard === true) return false;
  if (!record(guard)) return true;
  // Простое равенство на вход не зависит от исхода или состояния.
  // Для отдельных значений его уже проверяет индекс охран.
  if (Array.isArray(guard.eq) && guard.eq.length === 2) {
    const [a, b] = guard.eq;
    const [path, value] = primitive(a) ? [b, a] : [a, b];
    if (primitive(value) && record(path) && typeof path.path === 'string' && /^arg\.[^.]+$/.test(path.path)) return false;
  }
  return true;
}

export function outcomeCheck(index: TypeIndex, isBoolean: IsBoolean, spec: Pick<Spec, 'rules' | 'types'> = { rules: [], types: [] }) {
  const testResult = boundedOutcomeTypeTests(index);
  const witness = entryWitness(index, spec);
  const signatures = new Map<Operation, Set<string>>();

  return function check({ operation, state, states, anchor, applicable, declarations, annotations,
    entryConditions = [], entryProtocol, invalid, contradictory, transitions, declaredTransitions, limit, outcome: selected, report }: Context) {
    const rows: TransitionOutcome[] = [], rejected = new Set<Rule>();
    if (!signatures.has(operation)) signatures.set(operation, new Set(operation.returns));
    const signature = signatures.get(operation)!;
    if (selected !== undefined && !signature.has(selected)) return { rows, rejected };

    const protocol = protocolOf(state), group = { operation: operation.id, protocol, state };
    const maxWork = currentLimits()['outcome-work'];
    const compact = signature.size > 256 || !!limit;
    const summarize = compact && selected === undefined;
    const canProve = !invalid.length && !contradictory.length;
    const skippedProof = summarize && canProve && annotations.length > 0;
    const before = annotations.filter(r => r.kind !== 'ensures'), after = annotations.filter(r => r.kind !== 'requires');
    const byOutcome = (rules: Rule[]) => Map.groupBy(
      selected === undefined ? rules : rules.filter(rule => rule.args[2] === selected), rule => String(rule.args[2]));
    const outgoing = byOutcome(transitions), declared = byOutcome(declaredTransitions);
    const policies = new Map<string, { allow?: Rule; forbid?: Rule }>();
    const forbids: Rule[] = [];
    let forbiddenCount = 0;
    for (const rule of declarations) {
      const { outcome, mode } = outcomePolicy(rule)!;
      if (!signature.has(outcome)) continue;
      if (!policies.has(outcome)) policies.set(outcome, {});
      const policy = policies.get(outcome)!;
      if (mode === 'allowed') policy.allow ??= rule;
      else {
        if (!policy.forbid) forbiddenCount++;
        policy.forbid ??= rule;
        forbids.push(rule);
      }
    }
    const proofs = new Map<string, Proof>();
    const possibleTargets = new Map<string, string>();
    const usage = new Map<string, OutcomeWork>();

    function solve(outcome: string, query: Parameters<typeof checkOutcomeConditions>[0]): Proof {
      if (!usage.has(outcome)) usage.set(outcome, { used: 0 });
      const work = usage.get(outcome)!;
      if (work.reason) return { status: 'limit', reason: work.reason };
      function spend(count = 1) {
        if (work.used + count > maxWork) return false;
        work.used += count;
        return true;
      }
      const proof = checkOutcomeConditions(query,
        (rule, path) => (query.outcome !== undefined || !/^result(?:\.|$)/.test(path)) && isBoolean(rule, path, outcome),
        testResult, spend);
      if (proof.status === 'limit') Object.assign(work, { reason: proof.reason, edge: query.guard });
      return proof;
    }

    function independently(outcome: string): Proof {
      if (!annotations.length) return { status: 'possible' };
      const rules = new Set<Rule>();
      for (const to of states) {
        const answer = solve(outcome, { protocol, from: state, to, outcome, before, after });
        if (answer.status === 'possible') possibleTargets.set(outcome, to);
        if (answer.status !== 'impossible') return answer;
        for (const rule of answer.rules) rules.add(rule);
      }
      return { status: 'impossible', rules };
    }

    function proofFor(outcome: string) {
      if (!canProve || skippedProof || policies.get(outcome)?.forbid) return;
      if (!proofs.has(outcome)) proofs.set(outcome, independently(outcome));
      return proofs.get(outcome)!;
    }

    function show(rules: Iterable<Rule>) {
      return [...new Set(Array.from(rules, rule => rule.id))];
    }

    function reportLimit(outcome: string, { edge, reason, entryLimit, used }: OutcomeWork, forGroup = false) {
      const detail = entryLimit ? (entryLimitDetails[entryLimit] ?? 'поиск допустимого входа') + ' (' + entryLimit + ')'
        : { work: 'число шагов', depth: 'глубина условий', 'type-index': 'размер индекса меток типов' }[reason!];
      const limit = entryLimit ? feasibilityLimitThreshold(entryLimit, currentLimits()) : reason === 'work' ? maxWork : undefined;
      report(edge ?? anchor, 'transition.outcome-limit',
        'Анализ исхода ' + outcome + ' из ' + state + ' достиг предела' +
          (forGroup ? ' при проверке всей сигнатуры' : '') + '. Ограничение — ' + detail, 'warning',
        { ...group, value: forGroup ? selected : outcome, reason: 'limit', ...(limit !== undefined && { limit }), checked: used });
    }

    function excludedSignature(): Rule[] | undefined {
      if (!canProve || !signature.size) return;
      if (forbiddenCount === signature.size) return forbids;
      // Для точечной проверки сначала проверяем интересующий исход. Остальные
      // вычисляем только при необходимости доказать конфликт всей сигнатуры.
      const proof = selected !== undefined ? proofFor(selected) : undefined;
      if (selected !== undefined && !policies.get(selected)?.forbid && proof?.status !== 'impossible') return;
      if (compact) {
        if (forbiddenCount + 1 === signature.size && proof?.status === 'impossible') return [...proof.rules, ...forbids];
        return;
      }
      const evidence = new Set<Rule>();
      for (const outcome of signature) {
        if (policies.get(outcome)?.forbid) continue;
        const answer = proofFor(outcome);
        if (answer?.status !== 'impossible') return;
        for (const rule of answer.rules) evidence.add(rule);
      }
      return [...evidence, ...forbids];
    }

    const excluded = contradictory.length ? contradictory : excludedSignature();
    const declaration = forbids.find(rule => rule.args[1] === selected) ?? forbids[0];
    function entryExclusion() {
      if (!excluded || !canProve || !declaration || applicable || declaredTransitions.length || !entryProtocol || !entryConditions.length) return;
      const outcome = String(declaration.args[1]);
      const before = entryConditions.filter(rule => rule.kind === 'requires');
      const proof = solve(outcome, { protocol, from: state, to: state, before, after: [] });
      if (proof.status !== 'impossible') return;
      const work = usage.get(outcome)!;
      // Один и тот же предел поиска для операции и протокола при полном и
      // точечном запуске. Остаток бюджета относится к доказательству запрета.
      const allowance = Math.floor(maxWork / 2);
      if (work.used + allowance > maxWork) { work.reason = 'work'; return; }
      const other = witness(operation, protocol, entryProtocol, states, entryConditions, allowance);
      work.used += other.used;
      if (other.limit === 'work') work.reason = 'work';
      else work.entryLimit = other.limit;
      if (other.state && other.state !== state) return { rules: proof.rules, state: other.state };
    }
    const entry = entryExclusion();
    const entryIds = entry && show(entry.rules);
    const common = entry ? undefined : excluded;
    const commonIds = common && show(common);
    // Для общей причины строке достаточно ссылки на одно исходное правило.
    // Все причины для пропущенных переходов перечисляются в общей диагностике.
    const invalidReference = invalid.length ? [invalid[0].id] : [];
    if (entry && declaration) {
      const rules = show([...forbids, ...entry.rules]);
      report(declaration, 'transition.outcome-redundant',
        'Запрет исходов из ' + state + ' избыточен. Предусловия исключают вызов из этого состояния. ' +
          'Допустимый вход найден из ' + entry.state,
        'warning', { ...group, rules, reason: 'requires-excludes-state' });
    } else if (common && !contradictory.length) {
      // Если исчезли все исходы, запрет отдельного исхода ничего не объясняет.
      report(common[0] ?? anchor, 'transition.outcome-conflict',
        'Из ' + state + ' условия и декларации исключают все исходы. Основания — ' + commonIds!.join(', '),
        'error', { ...group, rules: commonIds, reason: 'inconsistent-contract' });
    }

    const candidates = selected !== undefined ? [selected] : summarize ? policies.keys() : signature;
    const missing: TransitionOutcome[] = [];
    let skippedCovered = false;
    for (const outcome of candidates) {
      const policy = policies.get(outcome);
      if (!applicable && !policy && selected === undefined) continue;
      const { allow, forbid } = policy ?? {};
      const proof = proofFor(outcome);
      const edges = declared.get(outcome) ?? [], valid = outgoing.get(outcome) ?? [];
      const skippedGuards = summarize && canProve && !forbid && !skippedProof && valid.some(needsGuardProof);
      const row: TransitionOutcome = { ...group, outcome, status: 'unknown', reason: 'no-proof', rules: [], rule: anchor.id, applicable };
      const conflictRules = new Set<string>();
      function set(status: TransitionOutcome['status'], reason: TransitionOutcome['reason'], rules: Iterable<Rule> = []) {
        Object.assign(row, { status, reason, rules: show(rules) });
      }
      function conflict(rule: Rule, explanation: string, evidence: Iterable<Rule>) {
        const rules = show([...evidence, rule]);
        row.status = 'contradiction';
        row.reason = 'conflicting-outcome';
        for (const id of rules) conflictRules.add(id);
        report(rule, 'transition.outcome-conflict',
          'Исход ' + outcome + ' из ' + state + ' ' + explanation + '. Основания — ' + rules.join(', '),
          'error', { ...group, rules, value: outcome, otherRule: rules.find(id => id !== rule.id), reason: row.reason });
      }

      if (allow && forbid) conflict(allow, 'одновременно разрешён и запрещён', [forbid]);
      if (forbid) for (const edge of edges) {
        conflict(edge, 'запрещён декларацией @outcome', [forbid]);
        rejected.add(edge);
      }
      if (proof?.status === 'impossible') {
        if (allow) conflict(allow, 'разрешён декларацией @outcome и исключён условиями', proof.rules);
        if (!common) for (const edge of valid) {
          conflict(edge, 'объявлен переходом и исключён условиями', proof.rules);
          rejected.add(edge);
        }
      }
      if (proof?.status === 'possible' && !common && !summarize) {
        const unguarded = new Map<string, Proof>();
        for (const edge of valid) {
          const to = edge.args[1], guard = predicate(edge);
          const noGuard = guard === undefined || guard === true;
          if (!annotations.length && !needsGuardProof(edge) || noGuard && possibleTargets.get(outcome) === to) continue;
          const answer = (noGuard ? unguarded.get(to) : undefined) ??
            solve(outcome, { protocol, from: state, to, outcome, before, after, guard: edge });
          if (answer.status === 'limit') break;
          if (noGuard) unguarded.set(to, answer);
          if (answer.status === 'impossible') {
            conflict(edge, 'несовместим с условиями для перехода в ' + to, answer.rules);
            rejected.add(edge);
          }
        }
      }

      const work = usage.get(outcome);
      if (row.status === 'contradiction') row.rules = [...conflictRules];
      else {
        if (entryIds) Object.assign(row, { status: 'forbidden', reason: 'requires-excludes-state',
          rules: summarize ? entryIds.slice(0, 1) : entryIds });
        else if (commonIds) Object.assign(row, { status: 'contradiction', reason: 'inconsistent-contract',
          rules: summarize ? [forbid?.id ?? commonIds[0]].filter(Boolean) : commonIds });
        else if (invalid.length) Object.assign(row, { reason: 'invalid-condition', rules: invalidReference });
        else if (forbid) set('forbidden', 'declared-forbidden', [forbid]);
        else if (proof?.status === 'impossible') set('forbidden', 'contract-excludes-outcome', proof.rules);
        else if (work?.reason || skippedProof || skippedGuards) set('unknown', 'limit', allow ? [allow] : []);
        else if (allow) set('allowed', 'declared-allowed', [allow]);
      }
      const transition = valid.find(edge => !rejected.has(edge));
      if (transition) row.transition = transition.id;
      const isMissing = !transition && applicable && row.status !== 'forbidden';
      if (isMissing) missing.push(row);
      if ((work?.reason || work?.entryLimit) && (!isMissing || row.reason !== 'limit')) {
        reportLimit(outcome, work);
      }
      skippedCovered ||= (skippedProof || skippedGuards) && !!transition && row.reason === 'limit';
      // Обычный объявленный переход уже находится в графе. Сюда попадают
      // пары с отдельным выводом, декларацией, ограничением или пропуском.
      if (selected !== undefined || row.reason === 'limit' || row.status !== 'unknown' || !transition || policy) rows.push(row);
    }
    for (const [outcome, work] of usage) {
      const limited = !!(work.reason || work.entryLimit);
      if (limited && selected !== undefined && outcome !== selected) reportLimit(outcome, work, true);
      recordOutcome({ operation: operation.id, state, outcome, used: work.used, limited });
    }

    const transitionMissing = { total: missing.length, allowed: 0, unknown: 0, limited: 0 };
    const missingRules = new Set<string>(), countedRules = new Set<string[]>();
    let invalidMissing = false;
    for (const row of missing) {
      if (row.status === 'allowed') transitionMissing.allowed++;
      else if (row.reason === 'no-proof') transitionMissing.unknown++;
      else if (row.reason === 'limit') transitionMissing.limited++;
      else if (row.reason === 'invalid-condition') invalidMissing = true;
      if (countedRules.has(row.rules)) continue;
      countedRules.add(row.rules);
      for (const rule of row.rules) missingRules.add(rule);
    }
    const examples = missing.slice(0, 12).map(row => row.outcome);
    if (summarize && applicable) {
      let implicitMissing = signature.size - policies.size;
      for (const [outcome, edges] of outgoing) if (!policies.has(outcome)) {
        implicitMissing--;
        skippedCovered ||= skippedProof || canProve && edges.some(needsGuardProof);
      }
      transitionMissing.total += implicitMissing;
      if (skippedProof) transitionMissing.limited += implicitMissing;
      else if (!common) {
        if (invalid.length) invalidMissing ||= implicitMissing > 0;
        else transitionMissing.unknown += implicitMissing;
      }
      examples.length = 0;
      const explicitMissing = new Set(missing.map(row => row.outcome));
      for (const outcome of signature) {
        if (examples.length === Math.min(12, transitionMissing.total)) break;
        if (policies.has(outcome)) {
          if (explicitMissing.has(outcome)) examples.push(outcome);
        } else if (!outgoing.has(outcome)) {
          examples.push(outcome);
          rows.push({ ...group, outcome, rule: anchor.id, applicable, status: common ? 'contradiction' : 'unknown',
            reason: common ? 'inconsistent-contract' : invalid.length ? 'invalid-condition' : skippedProof ? 'limit' : 'no-proof',
            rules: commonIds ? commonIds.slice(0, 1) : invalidReference });
        }
      }
    }
    if (skippedCovered) {
      report(anchor, 'transition.outcome-limit', 'Анализ исходов с переходами из ' + state + ' ограничен размером группы',
        'warning', { ...group, reason: 'limit' });
    }
    if (transitionMissing.total) {
      const { total, limited } = transitionMissing;
      if (invalidMissing) for (const rule of invalid) missingRules.add(rule.id);
      report(anchor, 'transition.missing',
        'Нет явного перехода из ' + state + ' для ' + examples.join(', ') +
        (total > examples.length ? ' и ещё ' + (total - examples.length) : '') +
        (limited ? '. Достигнут предел анализа условий' : ''),
        'warning', { ...group, rules: [...missingRules],
          transitionMissing, ...(limited > 0 && { reason: 'limit' }) });
    }
    return { rows, rejected };
  };
}
