import type { AddEdge, Call, NodeKey, ResultStep, Scenario, Step, Stop, Unavailable, Values, VerifyValue } from './scenario-model.mjs';
import type { TypeIndex } from './trace-types.mjs';

// В нескольких @flow одного получателя обращаемся к параметрам по имени.
export function suppliedReference(call: Call, name: string) {
  call.references ??= new Map(call.step.parameters.map(p => [p.name, p.ref]));
  return call.references.get(name);
}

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
  return index.project({ type: record.type, origin, value: arg[key] }, field);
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
    // В очередь попадают только ожидаемые результаты с прямой ссылкой.
    const { alias } = call.step, expected = call.step.expected!;
    const [name, ...path] = expected.ref!.split('.');
    const child = names.get(name), source = values.get(name);
    if (child?.parent !== call) stop('FLOW_ORIGIN', 'Нужен результат дочернего шага ' + name, expected);
    if (!source || waiting.has(name)) stop('INVALID_REFERENCE', 'Результат ещё недоступен ' + name, expected);
    const record = index.project(source, path);
    if (record.error !== undefined) stop('INVALID_REFERENCE', record.error, expected);
    const type = call.type;
    if (!type || type === 'void' || record.type === 'void' || !index.referenceType(type, record)) {
      const actual = record.alternatives?.join(' | ') ?? record.type;
      stop('TYPE_MISMATCH', 'Возврат ' + actual + ' несовместим с ' + type, expected);
    }
    const { value, origin } = record;
    checkValue(value, type, 'result', expected);
    call.result = call.context.result = value;
    if (call.entry) call.entry.result = value;
    call.context.metadata.result.origin = origin;
    call.returnAt = calls.length;
    call.outcomeOrder = outcomeOrder++;
    if (call.parent) {
      const site = call.parent.sites!.get(call.step.site!)!;
      site.availableAt = calls.length;
    }
    values.set(alias, { type, value, origin, position: values.size });
    pending.delete(alias);
  }

  return {
    parents,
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
        if (call.step.expected?.ref !== step.ref) stop('INVALID_REFERENCE', 'Ожидалась прямая ссылка', step);
        publish(call);
      } else if (step.ref) stop('INVALID_REFERENCE', 'Ссылка не привязана к вызову ' + step.alias, step);
    },
    finish() {
      if (pending.size) for (const call of [...pending.values()].reverse()) publish(call);
    },
  };
}

export function returnEdges(calls: readonly Call[], confirmed: boolean, edge: AddEdge, key: NodeKey) {
  for (const { step, returnRules, returnCount } of calls) {
    const expected = step.expected;
    if (!expected?.ref) continue;
    const [name, ...field] = expected.ref.split('.');
    edge(key(name), 'dataFlow', key(step.alias), { field: field.join('.'), parameter: 'result',
      result: expected.type, source: expected.source,
      ...(confirmed && returnRules && { rule: returnRules[0], rules: returnRules }),
      ...(confirmed && returnCount !== undefined && { returnCount }) });
  }
}
