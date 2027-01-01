import { inheritanceRanges, type AncestorTable } from './ancestry.mjs';
import type { Parameter, SpecType } from './model.mjs';

type Discriminator = (type: string) => string | number | boolean | null | undefined;
type Spend = (count: number) => boolean;
type Candidate = { position: number; id: string };

const negativeZero = Symbol();
export const discriminatorKey = (value: unknown) => Object.is(value, -0) ? negativeZero : value;

function firstAfter(candidates: readonly Candidate[], position: number) {
  let first = 0, end = candidates.length;
  while (first < end) {
    const middle = first + Math.floor((end - first) / 2);
    if (candidates[middle].position <= position) first = middle + 1;
    else end = middle;
  }
  return first;
}

export function fixtureSubtypes(types: ReadonlyMap<string, SpecType>, ancestry: AncestorTable,
    discriminator: Discriminator, isLiteral: (type: string) => boolean, cap: number) {
  const fields = new Map<string, Map<unknown, Candidate[]>>();
  const tagAsData = new Set<string>();
  let ready: boolean | undefined;
  function prepare() {
    if (ready !== undefined) return ready;
    let remaining = cap - types.size;
    if (remaining < 0) return ready = false;
    // Позиции обхода дерева группируют потомков. Каждый обязательный
    // литерал хранится один раз на модель независимо от числа предков.
    for (const [id, { start: position }] of inheritanceRanges(ancestry)) {
      const model = types.get(id);
      if (model?.kind !== 'Model' || !model.base || model.anonymous || model.template) continue;
      if ((remaining -= model.properties?.length ?? 0) < 0) {
        fields.clear();
        tagAsData.clear();
        return ready = false;
      }
      const row = { position, id };
      for (const property of model.properties ?? []) {
        if (property.name === '$type') {
          tagAsData.add(id);
          continue;
        }
        if (property.optional) continue;
        const expected = discriminator(property.type);
        if (expected === undefined) continue;
        let byValue = fields.get(property.name);
        if (!byValue) fields.set(property.name, byValue = new Map());
        function add(key: unknown) {
          let candidates = byValue!.get(key);
          if (!candidates) byValue!.set(key, candidates = []);
          candidates.push(row);
        }
        if (expected === 0 && !isLiteral(property.type)) {
          add(0);
          add(negativeZero);
        } else add(discriminatorKey(expected));
      }
    }
    return ready = true;
  }

  return (base: string, properties: ReadonlyMap<string, Parameter>, value: Record<string, unknown>,
      spend: Spend) => {
    if (properties.has('$type') || Object.hasOwn(value, '$type')) return;
    if (!prepare()) {
      spend(cap + 1);
      return;
    }
    const range = inheritanceRanges(ancestry).get(base);
    if (!range || range.end <= range.start + 1 || !fields.size) return;
    const keys = Object.keys(value);
    if (!spend(keys.length)) return;
    let selected: string | undefined;
    for (const field of keys) {
      const prop = properties.get(field);
      // Совпадение с уже фиксированным полем базы не различает подтипы.
      if (!prop || discriminator(prop.type) !== undefined) continue;
      const candidates = fields.get(field)?.get(discriminatorKey(value[field]));
      if (!candidates) continue;
      if (!spend(Math.ceil(Math.log2(candidates.length + 1)))) return;
      const first = firstAfter(candidates, range.start);
      const match = candidates[first];
      if (!match || match.position >= range.end) continue;
      if ((candidates[first + 1]?.position ?? Infinity) < range.end || selected && selected !== match.id) return;
      selected = match.id;
    }
    if (selected && !tagAsData.has(selected)) return selected;
  };
}
