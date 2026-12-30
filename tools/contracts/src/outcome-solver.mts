import { compatibleComparisons, type Restriction } from './conditions.mjs';
import type { Rule } from './model.mjs';

export type Compound = { op: 'and' | 'or' | 'not'; terms: Formula[] };
export type Formula = boolean | number | Compound;
export type Clause = { formula: Formula; rule: Rule };
export type AtomRestriction = { path: string; yes: Restriction; no: Restriction };
export type Spend = (count?: number) => boolean;
export type SolverAnswer = { status: 'possible' } | { status: 'limit'; reason: 'work' } |
  { status: 'impossible'; rules: Set<Rule> };

export function solveOutcomeClauses(clauses: Clause[], restrictions: Map<number, AtomRestriction>, tick: Spend): SolverAnswer {
  let limited = false;
  function spend(count = 1) {
    if (!limited && !tick(count)) limited = true;
    return !limited;
  }
  const limit = () => ({ status: 'limit', reason: 'work' } as const);
  // В каждой ветви задачи атомы обозначают неизвестные булевы наблюдения.
  // Успех перебора означает совместимость приближения, а не существование трассы.
  const values = new Map<number, boolean>();
  const forced = new Map<number, Rule>();
  const bounds = new Map<string, { restriction: Restriction; rule: Rule }[]>();
  if (!spend(clauses.length)) return limit();
  for (const { rule, formula } of clauses) if (typeof formula === 'number') {
    const id = Math.abs(formula), value = formula > 0;
    if (values.get(id) === value) continue;
    if (values.has(id)) {
      return { status: 'impossible', rules: new Set([forced.get(id)!, rule]) };
    }
    values.set(id, value);
    forced.set(id, rule);
    const restriction = restrictions.get(id);
    if (restriction) {
      if (!bounds.has(restriction.path)) bounds.set(restriction.path, []);
      bounds.get(restriction.path)!.push({ restriction: value ? restriction.yes : restriction.no, rule });
    }
  }
  for (const same of bounds.values()) {
    if (!spend(same.length)) return limit();
    if (!compatibleComparisons(same.map(item => item.restriction))) {
      return { status: 'impossible', rules: new Set(same.map(item => item.rule)) };
    }
  }
  let candidate = 0;
  const consulted = new Set<Rule>();
  function evaluateClause(formula: Formula): boolean | undefined {
    candidate = 0;
    consulted.clear();
    // Подстановки let могут дать более глубокую формулу, чем исходный AST.
    // Стек хранит только путь до вычисляемого терма, memo обслуживает все
    // обращения к общей подформуле в пределах проверки одного правила.
    type Frame = { formula: Compound; next: number; answer: boolean | undefined };
    const stack: Frame[] = [];
    const memo = new WeakMap<Compound, boolean | undefined>();
    while (true) {
      if (!spend()) return;
      let answer: boolean | undefined;
      if (typeof formula === 'boolean') answer = formula;
      else if (typeof formula === 'number') {
        const id = Math.abs(formula), value = values.get(id);
        if (value === undefined) candidate ||= id;
        else {
          const rule = forced.get(id);
          if (rule) consulted.add(rule);
          answer = formula > 0 ? value : !value;
        }
      } else if (memo.has(formula)) answer = memo.get(formula);
      else {
        stack.push({ formula, next: 1, answer: formula.op !== 'or' });
        formula = formula.terms[0];
        continue;
      }

      let frame: Frame | undefined;
      while ((frame = stack.at(-1))) {
        const { op, terms } = frame.formula;
        if (op === 'not') answer = answer === undefined ? undefined : !answer;
        else if (answer !== (op === 'or')) {
          if (answer === undefined) frame.answer = undefined;
          if (frame.next < terms.length) break;
          answer = frame.answer;
        }
        memo.set(frame.formula, answer);
        stack.pop();
      }
      if (!frame) return answer;
      formula = frame.formula.terms[frame.next++];
    }
  }
  function evidence(rule: Rule) {
    return new Set([...consulted, rule]);
  }

  const unresolved: { formula: Compound; rule: Rule; candidate: number }[] = [];
  if (!spend(clauses.length)) return limit();
  for (const { formula, rule } of clauses) {
    if (typeof formula === 'number') continue;
    const answer = evaluateClause(formula);
    if (limited) return limit();
    if (answer === false) return { status: 'impossible', rules: evidence(rule) };
    if (answer === undefined && typeof formula === 'object') unresolved.push({ formula, rule, candidate });
  }
  if (!unresolved.length) return { status: 'possible' };

  // Храним непосредственные ссылки в DAG формул. Общая подформула занимает
  // один узел, даже если входит в несколько правил.
  type Dependency = { parents: Dependency[]; clauses: number[] };
  const dependencies = new Map<Formula, Dependency>();
  function dependency(formula: Formula) {
    if (typeof formula === 'number') formula = Math.abs(formula);
    let node = dependencies.get(formula);
    if (!node) dependencies.set(formula, node = { parents: [], clauses: [] });
    return node;
  }
  const compounds = new Set<Compound>();
  for (const [index, { formula }] of unresolved.entries()) {
    if (!spend()) return limit();
    compounds.add(formula);
    dependency(formula).clauses.push(index);
  }
  for (const formula of compounds) {
    if (!spend(formula.terms.length + 1)) return limit();
    const parent = dependency(formula);
    for (const term of formula.terms) {
      if (typeof term === 'object') compounds.add(term);
      else if (typeof term === 'boolean' || values.has(Math.abs(term))) continue;
      dependency(term).parents.push(parent);
    }
  }
  compounds.clear();

  function affectedClauses(atom: number) {
    const affected: number[] = [], origin = dependencies.get(atom)!;
    const pending = new Set([origin]);
    for (const { parents, clauses } of pending) {
      if (!spend(1 + parents.length + clauses.length)) return affected;
      for (const index of clauses) {
        // При добавлении присваиваний истинная формула останется истинной.
        if (unresolved[index].candidate) affected.push(index);
      }
      for (const parent of parents) pending.add(parent);
    }
    // Как и при полном обходе, используем первое найденное противоречие.
    if (affected.length > 1 && spend(affected.length * Math.ceil(Math.log2(affected.length)))) {
      affected.sort((a, b) => a - b);
    }
    return affected;
  }

  type Decision = { atom: number; first: number; checkpoint: number; negative: boolean };
  const decisions: Decision[] = [];
  const changes: { index: number; candidate: number }[] = [];
  const failures = new Set<Rule>();
  let first = 0;
  let affected: number[] = [];
  while (true) {
    let failure: Set<Rule> | undefined;
    for (const index of affected) {
      const clause = unresolved[index];
      const answer = evaluateClause(clause.formula);
      if (limited) return limit();
      if (answer === false) { failure = evidence(clause.rule); break; }
      const next = answer === undefined ? candidate : 0;
      if (next === clause.candidate) continue;
      changes.push({ index, candidate: clause.candidate });
      clause.candidate = next;
    }

    let decision: Decision;
    if (!failure) {
      while (first < unresolved.length && !unresolved[first].candidate) {
        if (!spend()) return limit();
        first++;
      }
      if (first === unresolved.length) return { status: 'possible' };
      decision = { atom: unresolved[first].candidate, first, checkpoint: changes.length, negative: false };
    } else {
      // Отрицательная ветвь предшествует положительной в итоговых
      // основаниях. Сохраняем обратный порядок по мере обхода листьев.
      if (!spend(failure.size)) return limit();
      for (const rule of [...failure].reverse()) {
        failures.delete(rule);
        failures.add(rule);
      }
      let previous = decisions.pop();
      while (previous?.negative) {
        if (!spend()) return limit();
        values.delete(previous.atom);
        previous = decisions.pop();
      }
      if (!previous) {
        if (!spend(failures.size)) return limit();
        return { status: 'impossible', rules: new Set([...failures].reverse()) };
      }
      if (!spend(changes.length - previous.checkpoint)) return limit();
      while (changes.length > previous.checkpoint) {
        const change = changes.pop()!;
        unresolved[change.index].candidate = change.candidate;
      }
      first = previous.first;
      decision = { ...previous, negative: true };
    }
    decisions.push(decision);
    values.set(decision.atom, !decision.negative);
    affected = affectedClauses(decision.atom);
    if (limited) return limit();
  }
}
