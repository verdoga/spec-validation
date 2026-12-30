import type { SourceLocation, Spec, SpecType } from './model.mjs';

export interface Field {
  name: string;
  type: string;
  source?: SourceLocation;
}

interface Shape {
  composite: boolean;
  opaque?: boolean;
  limited?: boolean;
  fields?: ReadonlyMap<string, Field>;
  element?: string;
  tuple?: readonly string[];
  schema?: SpecType;
}

interface Selection {
  targets: readonly string[];
  normalized: string;
  source?: SourceLocation;
  opaque?: boolean;
  limited?: 'work' | 'inheritance';
  steps?: number;
}

export const inheritanceLimit = 64;

const literal = /^(?:true|false|null|-?\d+(?:\.\d+)?|"(?:[^"\\]|\\.)*")$/;
const primitive = /^(?:TypeSpec\.)?(?:string|boolean|bytes|numeric|integer|safeint|u?int\d+|float\d*|decimal\d*|plainDate|plainTime|utcDateTime|offsetDateTime|null|void|never)$/;
const index = (part: string) => /^(?:0|[1-9]\d*)$/.test(part) && Number(part) < 0xffffffff;

export function inputShapes(ir: Spec) {
  const types = new Map(ir.types.map(t => [t.id, t]));
  const properties = new Map<string, { fields: Map<string, Field>; limited: boolean }>();
  const selections = new WeakMap<readonly string[], Map<string, Selection>>();
  const single = new Map<string, Map<string, Selection>>();
  const structuralSource = (key: string) => ir.structural?.hasNode(key) ? ir.structural.getNodeAttribute(key, 'source') : undefined;

  function describe(type: string): Shape {
    const schema = types.get(type);
    const fieldSource = (name: string) => structuralSource(type + '.' + name) ?? schema?.source;
    if (schema?.kind === 'Array') return { composite: true, element: schema.element, schema };
    if (schema?.kind === 'Tuple') return { composite: true, tuple: schema.elements, schema };
    if (schema?.kind === 'Union') return { composite: true, opaque: true, schema };
    if (schema?.kind === 'Model' || schema?.kind === 'Record') {
      let model = properties.get(type);
      if (!model) {
        const fields = new Map<string, Field>(), seen = new Set<string>();
        let current: SpecType | undefined = schema, limited = false;
        // IR компилятора уже содержит унаследованные поля. У переданных
        // напрямую описаний свойств может не быть, если задан только base.
        while (current?.properties) {
          if (seen.size >= inheritanceLimit || seen.has(current.id)) { limited = true; break; }
          seen.add(current.id);
          for (const field of current.properties) if (!fields.has(field.name)) {
            fields.set(field.name, { name: field.name, type: field.type, source: fieldSource(field.name) ?? current.source });
          }
          if (current.properties.some(p => p.inherited)) break;
          current = current.base === undefined ? undefined : types.get(current.base);
        }
        properties.set(type, model = { fields, limited });
      }
      return { composite: true, fields: model.fields, limited: model.limited, schema,
        ...(schema.kind === 'Record' && { element: schema.element, opaque: true }) };
    }
    const opaque = schema?.kind === 'Interface' || /^(?:TypeSpec\.)?unknown$/.test(type) ||
      !schema && !primitive.test(type) && !literal.test(type) &&
      types.get(type.slice(0, type.lastIndexOf('.')))?.kind !== 'Enum';
    return { composite: !!opaque, opaque, schema };
  }

  function select(ids: readonly string[], part: string, spend: (steps?: number) => boolean): Selection {
    const cache = ids.length === 1 ? single.get(ids[0]) : selections.get(ids);
    const known = cache?.get(part);
    const work: Selection = { targets: [], normalized: part, limited: 'work' };
    if (known) return spend(known.steps) ? known : work;
    const queue = new Set(ids), targets = new Set<string>();
    let normalized = part, source: SourceLocation | undefined, opaque = false, isArray = false, other = false;
    let steps = 0;
    const advance = () => { steps++; return spend(); };
    for (const type of queue) {
      if (!advance()) return work;
      const shape = describe(type);
      if (shape.schema?.kind === 'Union') {
        for (const variant of shape.schema.variants) {
          if (!advance()) return work;
          queue.add(variant);
        }
        opaque = true;
        continue;
      }
      if (shape.limited) return { targets: [], normalized: part, limited: 'inheritance' };
      opaque ||= !!shape.opaque;
      const field = shape.fields?.get(part);
      if (field) { targets.add(field.type); source ??= field.source; other = true; }
      else if (shape.tuple && part === '*') {
        for (const type of shape.tuple) {
          if (!advance()) return work;
          targets.add(type);
        }
        other = true;
      } else if (shape.tuple && index(part) && shape.tuple[Number(part)] !== undefined) {
        targets.add(shape.tuple[Number(part)]);
        other = true;
      } else if (shape.element && (shape.schema?.kind === 'Array' ? part === '*' || index(part) : true)) {
        targets.add(shape.element);
        if (shape.schema?.kind === 'Array') isArray = true;
        else other = true;
      }
    }
    if (isArray && !other) normalized = '*';
    const selected = { targets: [...targets], normalized, source, opaque, steps };
    const next = cache ?? new Map<string, Selection>();
    if (!cache) {
      if (ids.length === 1) single.set(ids[0], next);
      else selections.set(ids, next);
    }
    if (next.size < 128) next.set(part, selected);
    return selected;
  }

  function* children(ids: readonly string[]): Generator<Field> {
    if (ids.length !== 1) return;
    const shape = describe(ids[0]);
    if (shape.fields) yield* shape.fields.values();
    if (shape.tuple) for (let i = 0; i < shape.tuple.length; i++) yield { name: String(i), type: shape.tuple[i] };
    if (shape.element && shape.schema?.kind === 'Array') yield { name: '*', type: shape.element };
  }

  return { types, structuralSource, describe, select, children };
}
