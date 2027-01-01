import { collectionExpr, repeating, type CallOptions } from './iterations.mjs';
import { validFieldPath } from './field-bindings.mjs';
import { predicate } from './rule-predicate.mjs';

import type { Operation, ReportRule, Rule } from './model.mjs';
import type { TypeIndex } from './trace-types.mjs';

type AvailableOutcomeIndex = 'anyOutcome' | 'lastOutcome';
type PositionIndex = number | 'last' | 'firstOutcome';
export type ReturnIndex = PositionIndex | AvailableOutcomeIndex;

interface Flow {
  origin: string;
  target: string;
  producer: string;
  consumer: string;
  field?: string;
  targetField?: string;
  each?: boolean;
  result?: string;
  index?: ReturnIndex;
}
interface Context extends Pick<TypeIndex, 'flowTypes' | 'targetTypes' | 'accepts'> {
  ops: ReadonlyMap<string, Operation>;
  lookup(site: string): Rule | undefined;
  report: ReportRule;
  link(site: string, details: Flow): void;
}

export const parentFlow = (kind: string) => kind === 'inputFlow' || kind === 'returnFlow';
export const parameterName = (id: string) => id.split('::parameters.').at(-1)!;
export const projection = (options?: { field?: string }) => options?.field ? '.' + options.field : '';

export function returnDestinations(report: ReportRule) {
  const declarations = new Map<string, Map<string, Rule>>();
  return (rule: Rule, field = '') => {
    if (predicate(rule) !== undefined) return true;
    const key = JSON.stringify([rule.owner, rule.args[2]]);
    if (!declarations.has(key)) declarations.set(key, new Map());
    const fields = declarations.get(key)!;
    for (const [previous, other] of fields) {
      if (!field && !previous) continue;
      if (field && previous && field !== previous && !field.startsWith(previous + '.') && !previous.startsWith(field + '.')) continue;
      report(rule, 'flow.target-conflict', 'Пересекаются пути назначения result' + (field ? '.' + field : '') +
        ' и result' + (previous ? '.' + previous : ''), 'error', { otherRule: other.id });
      return false;
    }
    fields.set(field, rule);
    return true;
  };
}

export const availableOutcomeIndex = (index: unknown): index is AvailableOutcomeIndex =>
  index === 'anyOutcome' || index === 'lastOutcome';

export const dynamicReturnIndex = (index: unknown): index is Exclude<ReturnIndex, number> =>
  index === 'last' || index === 'firstOutcome' || availableOutcomeIndex(index);

export function validReturnIndex(index: unknown, call?: CallOptions) {
  if (index === undefined) return !repeating(call);
  if (dynamicReturnIndex(index)) return true;
  return typeof index === 'number' && Number.isSafeInteger(index) && index >= 0 && index < 0xffffffff &&
    (call?.forEach !== undefined || call?.sequence !== undefined || index < (call?.count ?? 1));
}

export function returnPosition(index: PositionIndex | undefined, count: number, first?: number) {
  const position = index === 'last' ? count - 1 : index === 'firstOutcome' ? first : index ?? 0;
  if (typeof position === 'number' && Number.isSafeInteger(position) && position >= 0 && position < count) return position;
}

export function inputElements(rule: Rule, call: Rule) {
  const [source, , target, options] = rule.args;
  const { forEach, parameter } = call.args[2] ?? {};
  return options?.each === true || parameter === target &&
    collectionExpr(forEach)?.path === 'arg.' + parameterName(source) + projection(options);
}

export function checkParentFlow(rule: Rule, { ops, lookup, flowTypes, targetTypes, accepts, report, link }: Context) {
  const { kind, owner, args } = rule;
  const [a, b, c, options = {}] = args;
  const input = kind === 'inputFlow', name = input ? b : a;
  const call = lookup(name);
  const parent = ops.get(owner), child = call && ops.get(call.args[1]);
  const fail = (code: string, message: string) => report(rule, 'flow.' + code, message);
  if (!parent || !child || !call) return fail('site', 'Неизвестный шаг ' + name);
  const field = options.field;
  if (field !== undefined && typeof field !== 'string') return fail('field', 'В field нужен путь в виде строки');
  if (field !== undefined && !validFieldPath(field)) {
    return fail('field', 'Неизвестный путь ' + field);
  }
  const parameter = (op: Operation, key: string) => op.parameters.find(p => op.id + '::parameters.' + p.name === key);
  let provided: string, expected: string, optional: boolean | undefined, each = false;
  const targetField = input ? undefined : options.targetField;
  if (input) {
    const source = parameter(parent, a), target = parameter(child, c);
    if (!source || !target) return fail('parameter', 'Проверьте параметры родителя и шага ' + name);
    provided = source.type;
    optional = source.optional;
    expected = target.type;
    each = inputElements(rule, call);
    if (options.each !== undefined && typeof options.each !== 'boolean') {
      return fail('index', 'В each нужно логическое значение');
    }
    if (each && (options.each === false || !repeating(call.args[2]))) {
      return fail('index', 'Нужен повторный вызов с передачей элементов');
    }
  } else {
    if (!child.returns.includes(b) || !parent.returns.includes(c) || b === 'void' || c === 'void') {
      return fail('result', 'Проверьте исходы родителя и шага ' + name);
    }
    if (!validReturnIndex(options.index, call.args[2])) {
      return fail('index', 'Укажите номер вызова ' + name + ' с нуля, "last", "firstOutcome", "anyOutcome" или "lastOutcome"');
    }
    provided = b;
    expected = c;
  }
  const targets = targetField === undefined ? [expected] : validFieldPath(targetField) ? targetTypes(expected, targetField) : undefined;
  if (!targets?.length) return fail('target-field', 'Неизвестный путь назначения ' + String(targetField) + ' в ' + expected);
  const sources = flowTypes(provided, field, { parent: true, each, optional });
  if (!sources && field === undefined) return fail('type', 'Нет вариантов для передачи из ' + provided);
  if (!sources) return fail('field', 'Неизвестный или необязательный путь ' + field);
  if (!sources.length) return fail('type', 'Для each нужен массив');
  if (!sources.every(id => targets.every(target => accepts(target, id)))) {
    return fail('type', 'Нельзя передать ' + sources.join(' | ') + ' в ' + expected + (targetField === undefined ? '' : '.' + targetField));
  }
  link(name, input
    ? { origin: a, target: c, producer: owner, consumer: child.id, field, each }
    : { origin: child.id + '::result:' + b, target: owner + '::result:' + c, producer: child.id,
      consumer: owner, field, ...(targetField !== undefined && { targetField }), result: b, index: options.index ?? 0 });
}
