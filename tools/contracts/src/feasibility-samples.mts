import { inputs, visitOperators } from './exploration-values.mjs';
import { predicate } from './rule-predicate.mjs';
import { own, primitive } from './expression-values.mjs';
import type { fixtureBuilder } from './feasibility-fixtures.mjs';
import type { Operation, Rule, Spec } from './model.mjs';
import type { TypeIndex } from './trace-types.mjs';
import type { Outcome, SearchLimit } from './exploration-model.mjs';

const comparisons = new Set(['eq', 'ne', 'lt', 'le', 'gt', 'ge']);
const date = /^\d{4}-\d{2}-\d{2}/;
const time = /^\d{2}:\d{2}:\d{2}/;
const clock = ['1999-12-31', '2000-01-01', '2000-01-02',
  '1999-12-31T12:00:00Z', '2000-01-01T12:00:00Z', '2000-01-02T12:00:00Z',
  '1999-12-31T12:00:00+01:00', '2000-01-01T12:00:00+01:00', '2000-01-02T12:00:00+01:00',
  '11:59:59', '12:00:00', '12:00:01'];

function neighbors(value: string): string[] {
  const prefix = date.exec(value)?.[0];
  if (prefix) {
    const day = Date.parse(prefix + 'T00:00:00Z');
    if (!Number.isFinite(day)) return [];
    return [-1, 1].map(step => new Date(day + step * 86_400_000).toISOString().slice(0, 10) + value.slice(10));
  }
  const hours = time.exec(value)?.[0];
  if (hours) {
    const moment = Date.parse('2000-01-01T' + hours + 'Z');
    if (!Number.isFinite(moment)) return [];
    return [-1, 1].map(step => new Date(moment + step * 1000).toISOString().slice(11, 19) + value.slice(8));
  }
  return [];
}

const readPath = (value: unknown) => {
  if (own(value, 'path') && typeof value.path === 'string') return value.path;
  for (const slot of ['old', 'new'] as const) {
    if (own(value, slot) && typeof value[slot] === 'string') return slot + '.' + value[slot];
  }
};
const literal = (value: unknown) => own(value, 'literal') ? value.literal : value;
export interface Transfer { from: string; to: string[] }

export function feasibilitySamples(operation: Operation, types: Spec['types'], index: TypeIndex,
    rules: readonly Rule[], outcomes: string[], snapshot: Rule | undefined, fixtures: ReturnType<typeof fixtureBuilder>) {
  const before = operation.id + '\0old', after = operation.id + '\0new';
  const limits = new Set<SearchLimit>();
  const hints = new Map<string, Map<string, Set<unknown>>>();
  const transfers = new Map<string, Transfer>();
  let limited = false;
  const hitLimit = () => { limited = true; };
  const limitedOutcomes = new Set<string>();
  function offer(path: string, value: unknown) {
    const alias = path === 'old.data' || path.startsWith('old.data.') ? before
      : path === 'new.data' || path.startsWith('new.data.') || path.startsWith('state.data.') ? after
      : path === 'state.data' ? after : operation.id;
    if (alias !== operation.id) path = 'arg.data' + path.slice(path.indexOf('.data') + 5);
    if (path !== 'result' && !path.startsWith('result.') && !path.startsWith('arg.')) return;
    if (!hints.has(alias)) hints.set(alias, new Map());
    const paths = hints.get(alias)!;
    if (!paths.has(path)) {
      if (paths.size >= 96) { limits.add('values'); return; }
      paths.set(path, new Set());
    }
    const values = paths.get(path)!;
    if (values.size < 24) values.add(value);
    else if (!values.has(value)) limits.add('values');
  }
  for (const rule of rules) {
    visitOperators(predicate(rule), (operator, args) => {
      if (!comparisons.has(operator) || !Array.isArray(args)) return;
      const [left, right]: unknown[] = args;
      const a = readPath(left), b = readPath(right);
      if (a && b) {
        if (rule.kind === 'ensures' && operator === 'eq') {
          const [to, from] = a.startsWith('result.') ? [a, b] : [b, a];
          if (to.startsWith('result.') && /^(?:arg|old\.data|new\.data)\./.test(from)) {
            const key = to + '\0' + from;
            if (transfers.size < 16) transfers.set(key, { from, to: to.slice(7).split('.') });
            else if (!transfers.has(key)) hitLimit();
          }
        }
        if (operator !== 'eq' && operator !== 'ne') for (const point of clock) {
          offer(a, point);
          offer(b, point);
        }
        return;
      }
      const path = a ?? b, value = literal(a ? right : left);
      if (!path || !primitive(value)) return;
      offer(path, value);
      if (typeof value === 'string' && operator !== 'eq' && operator !== 'ne') {
        for (const point of neighbors(value)) offer(path, point);
      }
    });
  }

  const baseFields: [string, unknown][] = [];
  let complete = true;
  for (const field of operation.parameters) {
    if (field.optional) continue;
    const value = fixtures.build(field.type, field, hitLimit);
    if (value === undefined) { complete = false; break; }
    baseFields.push([field.name, value]);
  }
  const baseArg = Object.fromEntries(baseFields);
  const args = complete ? [baseArg] : [];
  if (complete) for (const field of operation.parameters) {
    const values = hints.get(operation.id)?.get('arg.' + field.name) ?? [];
    const distinct = new Set([...values, ...fixtures.neighbors(field)]);
    if (field.optional && !distinct.size) distinct.add(fixtures.build(field.type, field, hitLimit));
    for (const value of distinct) {
      if (value === undefined || value === baseArg[field.name]) continue;
      if (args.length >= 24) { hitLimit(); break; }
      args.push({ ...baseArg, [field.name]: value });
    }
  }
  const result = outcomes.flatMap<Outcome>(type => {
    if (type === 'void') return [{ type, value: undefined }];
    const value = fixtures.build(type, undefined, () => { limitedOutcomes.add(type); });
    return value === undefined ? [] : [{ type, value }];
  });
  const data = snapshot ? fixtures.build(snapshot.args[0], undefined, hitLimit) : undefined;
  const old: unknown[] = data === undefined ? [] : [data], next = [...old];
  const sample = { args, outcomes: result, old, new: next, limits, limited, limitedOutcomes, transfers: [...transfers.values()] };
  const small = operation.parameters.length <= 6 && outcomes.length <= 12 &&
    operation.parameters.every(p => !p.pattern && (p.minItems ?? 0) <= 4 && fixtures.simple(p.type)) &&
    outcomes.every(fixtures.simple) && (!snapshot || fixtures.simple(snapshot.args[0]));
  if (!small) return sample;

  // Для малых типов сохраняем поиск по границам и комбинациям полей.
  const examples: Rule[] = [];
  for (const [owner, paths] of hints) for (const [path, values] of paths) for (const value of values) {
    examples.push({ ...rules[0], owner, kind: 'ensures', args: [{ eq: [{ path }, { literal: value }] }] });
  }
  const generate = inputs({ types, rules: examples, operations: [operation], operationAliases: {},
    formalizationExceptions: [], diagnostics: [] }, undefined, false, limits, undefined, [], index);
  const expanded = generate({ ...operation, returns: outcomes.filter(type => type !== 'void') });
  args.push(...expanded.args);
  result.push(...expanded.outcomes.filter(row => row.value !== undefined).map(({ type, value }) => ({ type, value })));

  function snapshots(id: string) {
    if (!snapshot) return [];
    const { args } = generate({ id, parameters: [{ name: 'data', type: snapshot.args[0], optional: false }], returns: ['null'] });
    return args.map(row => row.data);
  }
  old.push(...snapshots(before));
  next.push(...snapshots(after));
  return sample;
}
