import { acceptsOutcome, type CallOutcome } from './call-outcomes.mjs';
import type { Operation, Rule, Spec } from './model.mjs';
import { typeIndex, type TypeIndex } from './trace-types.mjs';

export function flowOutcomes(index: TypeIndex, rule: Rule, returned?: ReadonlySet<string>) {
  const type: unknown = rule.args[1];
  if (typeof type !== 'string') return;
  const grouped = rule.kind === 'flow' && index.types.get(type)?.kind === 'Union';
  const variants = grouped ? index.flowTypes(type) : [type];
  if (!variants || variants.some(id => id === 'void' || returned && !returned.has(id))) return;
  return { grouped, outcomes: new Set(variants), partial: grouped && returned !== undefined && variants.length < returned.size };
}

export function flowOutcomeIndex(ir: Pick<Spec, 'types'>) {
  let index: TypeIndex | undefined;
  const returned = new Map<Operation, Set<string>>();
  return (rule: Rule, source: Operation) => {
    let outcomes = returned.get(source);
    if (!outcomes) returned.set(source, outcomes = new Set(source.returns));
    return flowOutcomes(index ??= typeIndex(ir), rule, outcomes);
  };
}

export function flowSelector(source: string, call: Rule | undefined): CallOutcome | undefined {
  const options = call?.args[2];
  return options?.after === source ? options.on : undefined;
}

export function acceptsFlowOutcomes(on: CallOutcome | undefined, outcomes: ReadonlySet<string>) {
  if (on === undefined) return true;
  for (const outcome of outcomes) if (!acceptsOutcome(on, outcome)) return false;
  return true;
}
