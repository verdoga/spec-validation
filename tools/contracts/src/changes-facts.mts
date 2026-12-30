import type { ChangesMeter, Entries, Formula, Term } from './changes-expression.mjs';
import type { Rule } from './model.mjs';

export interface ChangesEvidence { rule: Rule; at: string }
type Support = ReadonlySet<ChangesEvidence>;
export interface Relation { left: string; right: string; basis: Support; withTypes?: true }
interface EntryRelation { left: Entries; right: Entries; basis: Support }
export interface Assignment { path: string; basis: Support }
export interface Frame extends Relation { excluded: readonly string[] }
export interface ChangesFacts {
  equal: Relation[];
  frames: Frame[];
  assigned: Assignment[];
  changed: Assignment[];
  historyPaths: Set<string>;
  split?: string;
  impossible: boolean;
}

export interface ProjectedRule { rule: Rule; term: Term }
type Known = { value: boolean; basis: Support };
const noBasis: Support = new Set();
const known = (value: boolean, basis = noBasis): Known => ({ value, basis });

function union(left: Support, right: Support): Support {
  if (!left.size || left === right) return right;
  if (!right.size) return left;
  return new Set([...left, ...right]);
}

function identity(entries: Entries) {
  return JSON.stringify([entries.ref.path, entries.excluded]);
}

/** Факты выводятся только из частей, обязательных в рассматриваемой ветви. */
export function changesFacts(rules: readonly ProjectedRule[], guards: ReadonlyMap<string, boolean>,
    isBoolean: (path: string) => boolean, meter: ChangesMeter): ChangesFacts {
  const values = new Map([...guards].map(([path, value]) => [path, known(value)]));
  const sources = new Map<Rule, Map<string, ChangesEvidence>>();
  let changed: boolean;
  let facts: ChangesFacts;
  let cardinality: Map<string, EntryRelation>;
  let subsets: Map<string, EntryRelation>;
  let truths: Map<Term, Known | undefined>;

  do {
    changed = false;
    facts = { equal: [], frames: [], assigned: [], changed: [], historyPaths: new Set(), impossible: false };
    cardinality = new Map();
    subsets = new Map();
    truths = new Map();
    for (const { rule, term } of rules) {
      const seen = new Map<Term, boolean>();
      require(term, true, rule, noBasis, seen);
      if (facts.impossible || meter.limited) return facts;
    }
  } while (changed);

  for (const [key, subset] of subsets) {
    if (!meter.spend()) break;
    const count = cardinality.get(key);
    if (!count) continue;
    const { left, right } = subset;
    // entries даёт не более одной пары на ключ. Включение и равная мощность
    // устанавливают равенство каждой оставленной пары, включая её наличие.
    facts.frames.push({ left: left.ref.path, right: right.ref.path, excluded: left.excluded,
      basis: union(subset.basis, count.basis) });
  }
  return facts;

  function evidence(rule: Rule, at: string, inherited: Support): Support {
    let paths = sources.get(rule);
    if (!paths) sources.set(rule, paths = new Map());
    let source = paths.get(at);
    if (!source) paths.set(at, source = { rule, at });
    return inherited.has(source) ? inherited : union(inherited, new Set([source]));
  }

  function truth(term: Term, depth = 0): Known | undefined {
    if (truths.has(term)) return truths.get(term);
    if (depth > meter.depth) meter.limit();
    if (!meter.spend()) return;
    const computed = evaluate();
    truths.set(term, computed);
    return computed;

    function evaluate(): Known | undefined {
      if (term.kind === 'constant' && typeof term.value === 'boolean') return known(term.value);
      if (term.kind === 'ref') return values.get(term.path);
      if (term.kind !== 'formula') return;
      const [first, second, third] = term.terms;
      const read = (input: Term) => truth(input, depth + 1);
      const invert = (input: Known | undefined) => input && known(!input.value, input.basis);
      switch (term.op) {
        case 'not': return invert(read(first));
        case 'if': {
          const test = read(first);
          if (!test) return;
          const branch = read(test.value ? second : third);
          return branch && known(branch.value, union(test.basis, branch.basis));
        }
        case 'implies': {
          const guard = read(first);
          if (guard?.value === false) return known(true, guard.basis);
          const right = read(second);
          if (right?.value) return right;
          return guard?.value && right ? known(false, union(guard.basis, right.basis)) : undefined;
        }
        case 'eq': case 'ne': {
          const left = read(first), right = read(second);
          return left && right ? known((left.value === right.value) === (term.op === 'eq'),
            union(left.basis, right.basis)) : undefined;
        }
        case 'and': case 'or': {
          const neutral = term.op === 'and';
          let all = true, basis = noBasis;
          for (const child of term.terms) {
            const bit = read(child);
            if (bit?.value === !neutral) return bit;
            all &&= bit !== undefined;
            if (bit) basis = union(basis, bit.basis);
          }
          return all ? known(neutral, basis) : undefined;
        }
      }
    }
  }

  function splitOn(term: Term) {
    if (term.kind === 'formula' && term.op === 'not') { splitOn(term.terms[0]); return; }
    if (term.kind === 'formula' && (term.op === 'eq' || term.op === 'ne')) {
      const [left, right] = term.terms;
      if (truth(left)) splitOn(right);
      else if (truth(right)) splitOn(left);
    }
    if (term.kind === 'ref' && /^(arg\.|old\.data\.)/.test(term.path) && isBoolean(term.path) && !values.has(term.path)) {
      facts.split ??= term.path;
    }
  }

  function require(term: Term, desired: boolean, rule: Rule, inherited: Support, seen: Map<Term, boolean>, depth = 0) {
    if (depth > meter.depth) meter.limit();
    if (!meter.spend() || facts.impossible) return;
    if (term.kind === 'unknown') return;
    const previous = seen.get(term);
    if (previous === desired) return;
    if (previous !== undefined) { facts.impossible = true; return; }
    seen.set(term, desired);
    const answer = truth(term);
    if (answer?.value === !desired) { facts.impossible = true; return; }
    if (term.kind === 'ref') {
      if (!answer && isBoolean(term.path) && (rule.kind !== 'requires' || /^(arg\.|old\.data\.)/.test(term.path))) {
        values.set(term.path, known(desired, evidence(rule, '$', inherited)));
        changed = true;
        truths.clear();
      }
      return;
    }
    if (term.kind !== 'formula') return;

    const [left, right, other] = term.terms;
    const basis = evidence(rule, term.at, inherited);
    const enforce = (input: Term, expect = desired, context = basis) =>
      require(input, expect, rule, context, seen, depth + 1);
    switch (term.op) {
      case 'and': case 'or': {
        if (desired === (term.op === 'and')) {
          for (const child of term.terms) enforce(child);
        } else {
          let remaining: Term | undefined, prior = basis;
          for (const child of term.terms) {
            const bit = truth(child);
            if (bit?.value === desired) return;
            if (bit) prior = union(prior, bit.basis);
            else if (!remaining || remaining === child) remaining = child;
            else return;
          }
          if (remaining) enforce(remaining, desired, prior);
        }
        return;
      }
      case 'not': enforce(left, !desired); return;
      case 'if': {
        const guard = truth(left);
        if (guard) enforce(guard.value ? right : other, desired, union(basis, guard.basis));
        else splitOn(left);
        return;
      }
      case 'implies': {
        const guard = truth(left);
        if (!desired) {
          enforce(left, true);
          enforce(right, false);
        } else if (guard?.value) enforce(right, true, union(basis, guard.basis));
        else if (!guard) {
          const consequence = truth(right);
          if (consequence?.value === false) enforce(left, false, union(basis, consequence.basis));
          else if (!consequence) splitOn(left);
        }
        return;
      }
      case 'eq': case 'ne': {
        const l = truth(left), r = truth(right), equal = desired === (term.op === 'eq');
        if (l && !r) enforce(right, l.value === equal, union(basis, l.basis));
        if (r && !l) enforce(left, r.value === equal, union(basis, r.basis));
        if (!equal || rule.kind !== 'ensures' || term.op !== 'eq' || !desired) return;
        if (left.kind === 'count' && right.kind === 'count') remember(cardinality, left.entries, right.entries, basis);
        else if (left.kind === 'entries' && right.kind === 'entries') {
          remember(cardinality, left, right, basis);
          remember(subsets, left, right, basis);
        } else if (left.kind === 'ref' && right.kind === 'ref') {
          facts.equal.push({ left: left.path, right: right.path, basis });
        }
        assign(left, right, basis);
        assign(right, left, basis);
        return;
      }
      case 'changed': case 'unchanged':
        if ((rule.kind === 'ensures' || rule.kind === 'atomic') && left.kind === 'ref' && right.kind === 'ref' &&
            (right.path === 'new.data' || right.path.startsWith('new.data.'))) {
          if (term.op === 'changed' || !desired) facts.historyPaths.add(right.path);
          if (desired === (term.op === 'unchanged')) facts.equal.push({
            left: left.path, right: right.path, basis, withTypes: true,
          });
          else facts.changed.push({ path: right.path, basis });
        }
        return;
      case 'exists': case 'absent':
        if (rule.kind === 'ensures' && desired === (term.op === 'absent') && left.kind === 'ref' && writable(left.path)) {
          facts.assigned.push({ path: left.path, basis });
        }
        return;
      case 'subset':
        if (desired && rule.kind === 'ensures' && left.kind === 'entries' && right.kind === 'entries') {
          remember(subsets, left, right, basis);
        }
    }
  }

  function remember(store: Map<string, EntryRelation>, left: Entries, right: Entries, basis: Support) {
    if (left.ref.path === right.ref.path || left.excluded.length !== right.excluded.length ||
        !meter.spend(left.excluded.length + 1) || left.excluded.some((key, i) => key !== right.excluded[i])) return;
    const key = JSON.stringify([identity(left), identity(right)].sort());
    store.set(key, { left, right, basis });
  }

  function assign(target: Term, value: Term, basis: Support) {
    if (target.kind === 'ref' && writable(target.path) && (value.kind === 'constant' ||
        value.kind === 'empty-object' || value.kind === 'ref' && value.path.startsWith('arg.'))) {
      facts.assigned.push({ path: target.path, basis });
    }
  }
}

function writable(path: string) {
  return path === 'new.data' || path.startsWith('new.data.') || path === 'result' || path.startsWith('result.');
}
