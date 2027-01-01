import { details, metric, section, type CompletenessGap } from './completeness-model.mjs';
import { arrayType, typeIndex } from './trace-types.mjs';
import type { SourceLocation, Spec } from './model.mjs';

export function structuralCompleteness(ir: Spec, gaps: CompletenessGap[]) {
  const output = details(gaps), { types, known } = typeIndex(ir);
  const reached = new Set<string>(), parents = new Map<string, string[]>();
  const incomplete = new Map<string, string>();
  for (const op of ir.operations) {
    for (const param of op.parameters) reached.add(param.type);
    for (const type of op.returns) reached.add(type);
  }
  for (const rule of ir.rules) {
    if ((rule.kind === 'snapshot' || rule.kind === 'receiver') && typeof rule.args[0] === 'string') reached.add(rule.args[0]);
  }

  // Сначала связываем составные типы, затем распространяем потерю типа
  // от листьев. Поле модели проверяется отдельно, даже в цикле A → B → A.
  for (const id of reached) {
    const type = types.get(id);
    const part = (child: string) => {
      reached.add(child);
      if (!parents.has(child)) parents.set(child, []);
      parents.get(child)!.push(id);
    };
    if (id === 'unknown' || id === 'TypeSpec.unknown') incomplete.set(id, 'unknown-type');
    else if (!type) {
      const element = arrayType(id);
      if (element) part(element);
      else if (id !== 'never' && !known(id)) incomplete.set(id, 'unresolved-type');
    } else {
      if (type.base) part(type.base);
      if (type.element) part(type.element);
      for (const target of type.intersections ?? []) part(target);
      for (const target of type.elements ?? type.variants ?? []) part(target);
      for (const field of type.properties ?? []) if (!field.inherited) reached.add(field.type);
    }
  }
  for (const [id, reason] of incomplete) {
    for (const parent of parents.get(id) ?? []) if (!incomplete.has(parent)) incomplete.set(parent, reason);
  }

  function source(key: string, fallback?: SourceLocation) {
    return ir.structural?.hasNode(key) ? ir.structural.getNodeAttribute(key, 'source') ?? fallback : fallback;
  }
  let total = 0, checked = 0;
  function inspect(check: 'parameters' | 'results' | 'fields', owner: string, type: string,
      name: string, location?: SourceLocation) {
    total++;
    const reason = incomplete.get(type);
    if (!reason) { checked++; return; }
    if (output.limited) return;
    const result = check === 'results', param = check === 'parameters';
    const key = result ? owner : owner + (param ? '::parameters.' : '.') + name;
    const message = (result ? 'Исход ' + name + ' операции ' + owner : key) +
      (reason === 'unknown-type' ? ' содержит unknown. Нельзя проверить тип значения'
        : ' ссылается на неразрешённый тип. Нельзя проверить тип значения');
    output.add({ graph: 'structural', check, owner, type, reason, message, source: source(key, location),
      ...(result ? { outcome: name } : param ? { parameter: name } : { field: name }) });
  }
  function finish() {
    const group = metric(total, checked);
    total = checked = 0;
    return group;
  }
  for (const op of ir.operations) {
    for (const p of op.parameters) inspect('parameters', op.id, p.type, p.name, op.source);
  }
  const parameters = finish();
  for (const op of ir.operations) {
    for (const type of op.returns) if (type !== 'void') inspect('results', op.id, type, type, op.source);
  }
  const results = finish();
  for (const id of reached) {
    const type = types.get(id);
    if (!type?.properties?.length) continue;
    // В пересечении TypeSpec копирует свойства операндов. Учитываем их
    // у исходных моделей, сохраняя координаты и самостоятельные поля.
    const copied = new Set<string>();
    for (const operand of type.intersections ?? []) {
      for (const p of types.get(operand)?.properties ?? []) copied.add(p.name);
    }
    for (const p of type.properties) {
      if (!p.inherited && !copied.has(p.name)) inspect('fields', id, p.type, p.name, type.source);
    }
  }
  const fields = finish();
  return section({ parameters, results, fields }, [parameters, results, fields], 'empty', output.limited);
}
