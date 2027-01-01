import { arrayTypeDelimiters, hashedTypeId, maxTypeId } from './type-ids.mjs';
import type { Spec, SpecType } from './model.mjs';
import type { Scenario } from './scenario-model.mjs';

export function scenarioTypeResolver(ir: Pick<Spec, 'typeAliases' | 'types'>, types?: ReadonlyMap<string, SpecType>) {
  const aliases = ir.typeAliases;
  let enumMembers: Set<string> | undefined;
  function isEnumMember(name: string) {
    if (!name.includes('.')) return false;
    if (!enumMembers) {
      enumMembers = new Set();
      for (const type of ir.types) if (type.kind === 'Enum') {
        for (const member of type.members) enumMembers.add(member);
      }
    }
    return enumMembers.has(name);
  }
  return (name: string) => {
    if (!aliases || name.length > maxTypeId) return name;
    let end = name.length, dimensions = 0;
    while (name.endsWith('[]', end)) {
      end -= 2;
      if (++dimensions > 256) return name;
    }
    const base = name.slice(0, end);
    if (!Object.hasOwn(aliases, base)) return name;
    types ??= new Map(ir.types.map(type => [type.id, type]));
    // Имя с [] может принадлежать объявленному типу или элементу перечисления.
    if (types.has(name) || isEnumMember(name)) return name;
    let id = aliases[base];
    if (!dimensions) return id;

    const element = types.get(id);
    const wrap = element?.kind === 'Union' && element.anonymous === true;
    for (let i = 0; i < dimensions; i++) {
      const [prefix, suffix] = arrayTypeDelimiters(wrap && i === 0);
      const shortened = prefix.length + id.length + suffix.length > maxTypeId;
      const candidate = shortened ? hashedTypeId('Model', [id], '', prefix, suffix) : prefix + id + suffix;
      const array = types.get(candidate);
      if (isEnumMember(candidate) || (array ? array.kind !== 'Array' || array.element !== id : shortened)) return name;
      id = candidate;
    }
    return id;
  };
}

export function canonicalScenarioTypes(item: Scenario, resolve: ReturnType<typeof scenarioTypeResolver>): Scenario {
  let steps: Scenario['steps'] | undefined;
  const rewritten = new WeakMap<object, object>();
  function typed<T extends { type?: string }>(step: T): T {
    if (step.type === undefined) return step;
    const known = rewritten.get(step) as T | undefined;
    if (known) return known;
    const type = resolve(step.type);
    if (step.type === type) return step;
    const result = { ...step, type };
    rewritten.set(step, result);
    return result;
  }
  for (let i = 0; i < item.steps.length; i++) {
    const step = item.steps[i];
    let result = step;
    if (step.action === 'given' || step.action === 'result') result = typed(step);
    else if (step.action === 'call' && step.expected) {
      const expected = typed(step.expected);
      if (expected !== step.expected) result = { ...step, expected };
    }
    if (result !== step && !steps) steps = item.steps.slice(0, i);
    steps?.push(result);
  }
  return steps ? { ...item, steps } : item;
}
