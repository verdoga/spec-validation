import { prepareCondition } from './expression-run.mjs';
import { visitOperators } from './exploration-values.mjs';
import { feasibilityCaps, feasibilityDiagnosis, type FeasibilityLimitCode } from './feasibility-diagnosis.mjs';
import { fixtureBuilder } from './feasibility-fixtures.mjs';
import { feasibilitySamples } from './feasibility-samples.mjs';
import { findWitness, statePath, valueChecker, type Check } from './feasibility-search.mjs';
import { predicate } from './rule-predicate.mjs';
import { invariantIndex } from './value-invariants.mjs';
import type { Operation, Rule, Spec } from './model.mjs';
import type { TypeIndex } from './trace-types.mjs';

export interface EntryProtocol {
  rule: Rule;
  terminal: ReadonlySet<string>;
  snapshot?: Rule;
  receiver?: Rule;
}

interface EntrySearch {
  state?: string;
  limit?: 'work' | FeasibilityLimitCode;
}

function distinct<T>(samples: T[]) {
  return [...new Map(samples.map(sample => [JSON.stringify(sample), sample])).values()];
}

export function entryWitness(index: TypeIndex, spec: Pick<Spec, 'rules' | 'types'>) {
  const fixtures = fixtureBuilder(index);
  const cache = new WeakMap<Operation, Map<string, EntrySearch>>();
  const dataProtocol = spec.rules.some(rule => rule.kind === 'protocol' && /^data(?:\.|$)/.test(rule.owner));
  let checkValue: ReturnType<typeof valueChecker> | undefined;

  return function find(operation: Operation, name: string, protocol: EntryProtocol, states: string[], before: Rule[], limit: number) {
    if (!cache.has(operation)) cache.set(operation, new Map());
    const known = cache.get(operation)!;
    const saved = known.get(name);
    if (saved) return { ...saved, used: 0 };

    let left = limit;
    function spend(count = 1) {
      if (count > left) return false;
      left -= count;
      return true;
    }
    function search(): EntrySearch {
      if (operation.parameters.length > feasibilityCaps.parameters) return { limit: 'operation-parameters' };
      if (!spend(before.length + operation.parameters.length)) return { limit: 'work' };
      const members: string[] = [];
      for (const state of states) {
        if (!spend()) return { limit: 'work' };
        if (!protocol.terminal.has(state)) members.push(state);
        if (members.length > feasibilityCaps.attempts) break;
      }
      if (!members.length) return {};

      const { rule, snapshot, receiver } = protocol;
      const conditions = new Map<Rule, Check>();
      for (const rule of before) {
        const expr = predicate(rule);
        let visits = 0, incomplete = false;
        if (!visitOperators(expr, (operator, arg) => {
          visits++;
          const read = statePath(operator, arg);
          if (read === undefined) {
            incomplete ||= operator === 'path' && (arg === 'state' || arg === 'old' || arg === 'new');
          } else if (read !== name) {
            // Представление содержит только этот протокол и снимок, если он объявлен.
            const readsSnapshot = snapshot && !dataProtocol && /^data(?:\.|$)/.test(read) &&
              (operator === 'old' || operator === 'new' || operator === 'changed' || operator === 'unchanged' ||
                operator === 'path' && typeof arg === 'string' && /^(?:old|new)\./.test(arg));
            incomplete ||= !readsSnapshot;
          }
        }, left) || !spend(visits)) return { limit: 'work' };
        if (incomplete) return {};
        conditions.set(rule, prepareCondition(expr));
      }
      const samples = feasibilitySamples(operation, spec.types, index, before, [], snapshot, fixtures, receiver);
      // Построитель добавляет базовый пример и перебранные варианты.
      // Одинаковые фикстуры не должны расходовать попытки на каждом состоянии.
      samples.args = distinct(samples.args);
      samples.old = distinct(samples.old);
      samples.new = distinct(samples.new);
      checkValue ??= valueChecker(spec, index, invariantIndex(spec, index));
      let limited = false;
      const diagnosis = feasibilityDiagnosis();
      const witness = findWitness(operation, 'void', {
        protocols: [{ rule, name, members, known: new Set(members), controlled: false, states: new Map() }],
        conditions, before, after: [], additional: [], snapshot, receiver,
      }, samples, [members], [undefined], index, checkValue, spend, reason => { limited ||= reason === 'limit'; },
      () => {}, diagnosis, { remainingWork: () => left });
      if (limited && left === 0) return { limit: 'work' };
      if (witness && !limited) return { state: witness.states?.[name] };
      const observed = diagnosis.finish(limited ? 'limit' : 'no-witness').limits?.[0];
      if (observed || limited) return { limit: observed?.code ?? 'work' };
      const sampleLimit = samples.limitsFor('void').next();
      return sampleLimit.done ? {} : { limit: sampleLimit.value.code };
    }

    const result = search();
    known.set(name, result);
    return { ...result, used: limit - left };
  };
}
