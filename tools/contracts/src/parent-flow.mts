import { collectionExpr, repeating, type CallOptions } from './iterations.mjs';
import { validPath } from './expression-values.mjs';

import type { Operation, ReportRule, Rule } from './model.mjs';
import type { TypeIndex } from './trace-types.mjs';

export type ReturnIndex = number | 'last' | 'firstOutcome';

interface Flow {
  origin: string;
  target: string;
  producer: string;
  consumer: string;
  field?: string;
  each?: boolean;
  result?: string;
  index?: ReturnIndex;
}
interface Context extends Pick<TypeIndex, 'flowTypes' | 'accepts'> {
  ops: ReadonlyMap<string, Operation>;
  lookup(site: string): Rule | undefined;
  report: ReportRule;
  link(site: string, details: Flow): void;
}

export const parentFlow = (kind: string) => kind === 'inputFlow' || kind === 'returnFlow';
export const parameterName = (id: string) => id.split('::parameters.').at(-1)!;
export const projection = (options?: { field?: string }) => options?.field ? '.' + options.field : '';

export const dynamicReturnIndex = (index: unknown): index is 'last' | 'firstOutcome' =>
  index === 'last' || index === 'firstOutcome';

export function validReturnIndex(index: unknown, call?: CallOptions) {
  if (index === undefined) return !repeating(call);
  if (dynamicReturnIndex(index)) return true;
  return typeof index === 'number' && Number.isSafeInteger(index) && index >= 0 && index < 0xffffffff &&
    (call?.forEach !== undefined || call?.sequence !== undefined || index < (call?.count ?? 1));
}

export function returnPosition(index: ReturnIndex | undefined, count: number, first?: number) {
  const position = index === 'last' ? count - 1 : index === 'firstOutcome' ? first : index ?? 0;
  if (typeof position === 'number' && Number.isSafeInteger(position) && position >= 0 && position < count) return position;
}

export function inputElements(rule: Rule, call: Rule) {
  const [source, , target, options] = rule.args;
  const { forEach, parameter } = call.args[2] ?? {};
  return options?.each === true || parameter === target &&
    collectionExpr(forEach)?.path === 'arg.' + parameterName(source) + projection(options);
}

export function checkParentFlow(rule: Rule, { ops, lookup, flowTypes, accepts, report, link }: Context) {
  const { kind, owner, args } = rule;
  const [a, b, c, options = {}] = args;
  const input = kind === 'inputFlow', name = input ? b : a;
  const call = lookup(name);
  const parent = ops.get(owner), child = call && ops.get(call.args[1]);
  const fail = (code: string, message: string) => report(rule, 'flow.' + code, message);
  if (!parent || !child || !call) return fail('site', 'Неизвестный шаг ' + name);
  const field = options.field;
  if (field !== undefined && typeof field !== 'string') return fail('field', 'В field нужен путь в виде строки');
  if (field !== undefined && (!validPath(field) || field.split('.').length > 64)) {
    return fail('field', 'Неизвестный путь ' + field);
  }
  const parameter = (op: Operation, key: string) => op.parameters.find(p => op.id + '::parameters.' + p.name === key);
  let provided: string, expected: string, optional: boolean | undefined, each = false;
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
      return fail('index', 'Укажите номер вызова ' + name + ' с нуля, "last" или "firstOutcome"');
    }
    provided = b;
    expected = c;
  }
  const sources = flowTypes(provided, field, { parent: true, each, optional });
  if (!sources && field === undefined) return fail('type', 'Нет вариантов для передачи из ' + provided);
  if (!sources) return fail('field', 'Неизвестный или необязательный путь ' + field);
  if (!sources.length) return fail('type', 'Для each нужен массив');
  if (!sources.every(id => accepts(expected, id))) {
    return fail('type', 'Нельзя передать ' + sources.join(' | ') + ' в ' + expected);
  }
  link(name, input
    ? { origin: a, target: c, producer: owner, consumer: child.id, field, each }
    : { origin: child.id + '::result:' + b, target: owner + '::result:' + c, producer: child.id,
      consumer: owner, field, result: b, index: options.index ?? 0 });
}
