import { isDeepStrictEqual } from 'node:util';
import { fieldTemplate } from './field-bindings.mjs';
import { transferOrigin } from './trace-origin.mjs';
import type { Rule } from './model.mjs';
import type { AddEdge, Argument, Call, ExpectedResult, NodeKey, ResultStep, Scenario, Step, Stop, Unavailable, Values, VerifyValue } from './scenario-model.mjs';
import type { Binding, TypeIndex } from './trace-types.mjs';

export const argumentPort = (name: string, field = '') => JSON.stringify([name, field]);

export function suppliedReference(call: Call, name: string, field?: string) {
  if (!call.references) {
    const references = call.references = new Map();
    for (const parameter of call.step.parameters) {
      for (const { ref, targetField } of argumentReferences(parameter)) {
        references.set(argumentPort(parameter.name, targetField), ref);
      }
    }
  }
  return call.references.get(argumentPort(name, field));
}

export function confirmArgumentFlow(call: Call, rule: Rule, name: string, field: string | undefined, stop: Stop) {
  const key = argumentPort(name, field), rules = call.flowRules.get(key);
  if (field && rules?.length) stop('FLOW_ORIGIN', 'Несколько источников для ' + name + '.' + field, call.step, rule);
  if (rules) rules.push(rule.id);
  else call.flowRules.set(key, [rule.id]);
}

export const hasReturnReferences = (expected?: ExpectedResult) => Boolean(expected?.ref || expected?.bindings?.length);

function references(observation?: Pick<Argument, 'ref' | 'bindings'>) {
  return observation?.ref ? [{ ref: observation.ref, targetField: '' }] : observation?.bindings ?? [];
}
export const resultReferences = (expected?: ExpectedResult) => references(expected);
export const argumentReferences = (parameter: Argument) => references(parameter);

interface Node { start: number; end: number; children: Node[] }
const node = (): Node => ({ start: -1, end: -1, children: [] });

// Шаги соседних ветвей могут чередоваться. Пары позиций при входе/выходе
// из поддерева определяют предка независимо от порядка их перечисления.
function ancestorLookup(steps: readonly Step[]) {
  const nodes = new Map<string, Node>(), root = node();
  for (const step of steps) if (step.action === 'call') {
    const child = node();
    const parent = step.parent ? nodes.get(step.parent) : undefined;
    (parent ?? root).children.push(child);
    nodes.set(step.alias, child);
  }
  const stack = [root];
  let time = 0;
  while (stack.length) {
    const current = stack[stack.length - 1];
    if (current.start < 0) {
      current.start = time++;
      for (const child of current.children) stack.push(child);
    } else {
      current.end = time;
      stack.pop();
    }
  }
  return (name: string, parent: string) => {
    const a = nodes.get(name)!, b = nodes.get(parent)!;
    return a.start <= b.start && b.start < a.end;
  };
}

export function argumentReference(ref: string, parent: Call | undefined, values: Values, index: TypeIndex,
    stop: (code: string, message: string) => never, unavailable?: Unavailable) {
  const [name, ...path] = ref.split('.');
  if (!name.endsWith('::arg')) {
    const source = values.get(name);
    if (!source || unavailable?.(name, parent?.step.alias)) stop('INVALID_REFERENCE', 'Результат ещё недоступен ' + ref);
    return index.project(source, path);
  }
  if (!parent || name !== parent.step.alias + '::arg') {
    stop('FLOW_ORIGIN', 'Нужен аргумент непосредственного родителя ' + ref);
  }
  const [key, ...field] = path, { metadata, arg } = parent.context;
  if (!Object.hasOwn(arg, key)) stop('INVALID_REFERENCE', 'Нет аргумента ' + ref);
  const record = metadata[`arg.${key}`];
  const origin = record.origin ??= name + '.' + key;
  return index.project({ ...record, origin, value: arg[key] }, field);
}

// Результат по ссылке становится доступен только на шаге Then. Это
// исключает чтение ещё не полученного ответа самим дочерним вызовом.
// Для API с одними action:call разрешаем ссылки в обратном порядке в конце.
export function returnReferences(item: Scenario, calls: Call[], names: Map<string, Call>, values: Values,
    index: TypeIndex, checkValue: VerifyValue, stop: Stop) {
  const pending = new Map<string, Call>(), waiting = new Set<string>(), parents = new Map<string, string>();
  let ancestor: ReturnType<typeof ancestorLookup> | undefined;
  // Несколько Then между двумя вызовами имеют одинаковое calls.length.
  // Для доступности результата при подмене важен их собственный порядок.
  let outcomeOrder = 0;
  for (const step of item.steps) {
    if (step.action === 'result') waiting.add(step.alias);
    // Снимок before может появиться раньше самого шага и его родителя.
    if (step.action === 'call' && step.parent) parents.set(step.alias, step.parent);
  }

  function publish(call: Call) {
    const { alias } = call.step, expected = call.step.expected!;
    const type = call.type;
    if (!type || type === 'void') stop('TYPE_MISMATCH', 'Нельзя связать результат ' + type, expected);
    function resolve(ref: string) {
      const [name, ...path] = ref.split('.');
      const child = names.get(name), source = values.get(name);
      if (child?.parent !== call) stop('FLOW_ORIGIN', 'Нужен результат дочернего шага ' + name, expected);
      if (!source || waiting.has(name)) stop('INVALID_REFERENCE', 'Результат ещё недоступен ' + name, expected);
      const record = index.project(source, path);
      if (record.error !== undefined) stop('INVALID_REFERENCE', record.error, expected);
      if (record.type === 'void') stop('TYPE_MISMATCH', 'Нельзя использовать результат void', expected);
      return record;
    }
    let value: unknown, origin = alias, origins: Binding['origins'];
    if (expected.ref) {
      const record = resolve(expected.ref);
      if (!index.referenceType(type, record)) {
        const actual = record.alternatives?.join(' | ') ?? record.type;
        stop('TYPE_MISMATCH', 'Возврат ' + actual + ' несовместим с ' + type, expected);
      }
      ({ value, origin, origins } = record);
    } else {
      const expanded = fieldTemplate(expected.value, expected.bindings!, type, index, resolve,
        (code, message) => stop(code, message, expected));
      const fixture = index.normalize(expanded.value, type, {}, 'result');
      if (fixture.error !== undefined) stop('RESULT_VALUE', fixture.error, expected);
      value = fixture.value;
      origins = expanded.origins;
    }
    checkValue(value, type, 'result', expected);
    call.result = call.context.result = value;
    if (call.entry) call.entry.result = value;
    const provenance = transferOrigin({ origin, origins });
    Object.assign(call.context.metadata.result, provenance);
    call.returnAt = calls.length;
    call.outcomeOrder = outcomeOrder++;
    if (call.parent) {
      const site = call.parent.sites!.get(call.step.site!)!;
      site.availableAt = calls.length;
    }
    values.set(alias, { type, value, ...provenance, origin, position: values.size });
    pending.delete(alias);
  }

  return {
    parents,
    awaitingResult: (name: string) => waiting.has(name),
    add(call: Call) { pending.set(call.step.alias, call); },
    // Позиция vars фиксируется при вызове. Позднее подтверждение ответа
    // не меняет ни его значения, ни доступности метаданных на старом шаге.
    unavailable(name: string, parent?: string, position = calls.length) {
      if (!parent) return false;
      const owner = names.get(name);
      if (!owner || owner.confirmedAt !== undefined && owner.confirmedAt <= position) return false;
      if (parent === name) return true;
      if (!parents.has(parent)) return false;
      ancestor ??= ancestorLookup(item.steps);
      return ancestor(name, parent);
    },
    confirm(step: ResultStep) {
      waiting.delete(step.alias);
      const owner = names.get(step.alias);
      if (owner) {
        owner.confirmedAt = calls.length;
        owner.outcomeOrder = outcomeOrder++;
      }
      const call = pending.get(step.alias);
      if (call) {
        const expected = call.step.expected!;
        if (expected.ref !== step.ref || expected.bindings && (!isDeepStrictEqual(expected.bindings, step.bindings) ||
            !isDeepStrictEqual(expected.value, step.value))) stop('INVALID_REFERENCE', 'Ссылки результата не совпадают', step);
        index.atSource(step.source, () => publish(call));
      } else if (hasReturnReferences(step)) stop('INVALID_REFERENCE', 'Ссылка не привязана к вызову ' + step.alias, step);
    },
    finish() {
      if (pending.size) for (const call of [...pending.values()].reverse()) {
        index.atSource(call.step.expected?.source, () => publish(call));
      }
    },
  };
}

export function returnEdges(calls: readonly Call[], confirmed: boolean, edge: AddEdge, key: NodeKey) {
  for (const { step, returns, type } of calls) {
    const expected = step.expected;
    for (const { ref, targetField } of resultReferences(expected)) {
      const [name, ...field] = ref.split('.');
      const proof = confirmed ? returns?.get(targetField) : undefined;
      edge(key(name), 'dataFlow', key(step.alias), { field: field.join('.'), parameter: 'result',
        result: type, source: expected?.source, ...(targetField && { targetField }),
        ...(proof && { rule: proof.rules[0], rules: proof.rules }),
        ...(proof?.count !== undefined && { returnCount: proof.count }) });
    }
  }
}
