// В нескольких @flow одного получателя обращаемся к параметрам по имени.
export function suppliedReference(call, name) {
  call.references ??= new Map(call.step.parameters.map(p => [p.name, p.ref]));
  return call.references.get(name);
}

// Шаги соседних ветвей могут чередоваться. Пары позиций при входе/выходе
// из поддерева определяют предка независимо от порядка их перечисления.
function ancestorLookup(steps) {
  const nodes = new Map(), root = { children: [] };
  for (const step of steps) if (step.action === 'call') {
    const node = { children: [] };
    (nodes.get(step.parent) ?? root).children.push(node);
    nodes.set(step.alias, node);
  }
  const stack = [root];
  let time = 0;
  while (stack.length) {
    const node = stack.at(-1);
    if (node.start === undefined) {
      node.start = time++;
      for (const child of node.children) stack.push(child);
    } else {
      node.end = time;
      stack.pop();
    }
  }
  return (name, parent) => {
    const a = nodes.get(name), b = nodes.get(parent);
    return a.start <= b.start && b.start < a.end;
  };
}

export function argumentReference(ref, parent, values, index, stop, unavailable) {
  const [name, ...path] = ref.split('.');
  if (!name.endsWith('::arg')) {
    const source = values.get(name);
    if (!source || unavailable?.(name, parent?.step.alias)) stop('INVALID_REFERENCE', 'Результат ещё недоступен ' + ref);
    return index.project(source, path);
  }
  if (!parent || name !== parent.step.alias + '::arg') {
    stop('FLOW_ORIGIN', 'Нужен аргумент непосредственного родителя ' + ref);
  }
  const key = path.shift(), { metadata, arg } = parent.context;
  if (!Object.hasOwn(arg, key)) stop('INVALID_REFERENCE', 'Нет аргумента ' + ref);
  const record = metadata['arg.' + key];
  record.origin ??= name + '.' + key;
  return index.project({ ...record, value: arg[key] }, path);
}

// Результат по ссылке становится доступен только на шаге Then. Это
// исключает чтение ещё не полученного ответа самим дочерним вызовом.
// Для API с одними action:call разрешаем ссылки в обратном порядке в конце.
export function returnReferences(item, calls, names, values, index, checkValue, stop) {
  const pending = new Map(), waiting = new Set(), parents = new Map();
  let ancestor;
  for (const step of item.steps) {
    if (step.action === 'result') waiting.add(step.alias);
    // Снимок before может появиться раньше самого шага и его родителя.
    if (step.action === 'call' && step.parent) parents.set(step.alias, step.parent);
  }

  function publish(call) {
    const { expected, alias } = call.step;
    const [name, ...path] = expected.ref.split('.');
    const child = names.get(name), source = values.get(name);
    if (child?.parent !== call) stop('FLOW_ORIGIN', 'Нужен результат дочернего шага ' + name, expected);
    if (!source || waiting.has(name)) stop('INVALID_REFERENCE', 'Результат ещё недоступен ' + name, expected);
    const record = index.project(source, path);
    if (record.error) stop('INVALID_REFERENCE', record.error, expected);
    if (call.type === 'void' || record.type === 'void' || !index.referenceType(call.type, record)) {
      const actual = record.alternatives?.join(' | ') ?? record.type;
      stop('TYPE_MISMATCH', 'Возврат ' + actual + ' несовместим с ' + call.type, expected);
    }
    const { value, origin } = record;
    checkValue(value, call.type, 'result', expected);
    call.result = call.context.result = value;
    if (call.entry) call.entry.result = value;
    call.context.metadata.result.origin = origin;
    call.returnAt = calls.length;
    if (call.parent) {
      const site = call.parent.sites.get(call.step.site);
      site.availableAt = calls.length;
    }
    values.set(alias, { type: call.type, value, origin, position: values.size });
    pending.delete(alias);
  }

  return {
    parents,
    add(call) { pending.set(call.step.alias, call); },
    // Позиция vars фиксируется при вызове. Позднее подтверждение ответа
    // не меняет ни его значения, ни доступности метаданных на старом шаге.
    unavailable(name, parent, position = calls.length) {
      if (!parent) return false;
      const owner = names.get(name);
      if (!owner || owner.confirmedAt <= position) return false;
      if (parent === name) return true;
      if (!parents.has(parent)) return false;
      ancestor ??= ancestorLookup(item.steps);
      return ancestor(name, parent);
    },
    confirm(step) {
      waiting.delete(step.alias);
      const owner = names.get(step.alias);
      if (owner) owner.confirmedAt = calls.length;
      const call = pending.get(step.alias);
      if (call) {
        if (call.step.expected.ref !== step.ref) stop('INVALID_REFERENCE', 'Ожидалась прямая ссылка', step);
        publish(call);
      } else if (step.ref) stop('INVALID_REFERENCE', 'Ссылка не привязана к вызову ' + step.alias, step);
    },
    finish() {
      if (pending.size) for (const call of [...pending.values()].reverse()) publish(call);
    },
  };
}

export function returnEdges(calls, confirmed, edge, key) {
  for (const { step, returnRules } of calls) {
    const expected = step.expected;
    if (!expected?.ref) continue;
    const [name, ...field] = expected.ref.split('.');
    edge(key(name), 'dataFlow', key(step.alias), { field: field.join('.'), parameter: 'result',
      result: expected.type, source: expected.source,
      ...(confirmed && returnRules && { rule: returnRules[0], rules: returnRules }) });
  }
}
