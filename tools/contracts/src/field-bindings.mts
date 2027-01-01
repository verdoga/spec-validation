import { validPath } from './expression-values.mjs';
import { transferOrigin, type Origin } from './trace-origin.mjs';
import type { Binding, Projection, TypeIndex } from './trace-types.mjs';

export interface FieldBinding { targetField: string; ref: string }

export const validFieldPath = (path: unknown): path is string => validPath(path) && path.split('.').length <= 64;

export function fieldTemplate(value: unknown, bindings: readonly FieldBinding[], type: string, index: TypeIndex,
    resolve: (ref: string) => Projection, fail: (code: string, message: string) => never) {
  const copies = new Map<string, { value: Record<string, unknown>; origins: Map<string, Origin> }>();
  const leaves = new Set<string>();
  const resolved: { targetField: string; ref: string; record: Binding }[] = [];
  function copy(input: unknown, path: string) {
    if (!input || typeof input !== 'object') fail('INVALID_REFERENCE', 'Нет составного значения в ' + path);
    if (!copies.has(path)) {
      const clone = Array.isArray(input) ? input.slice() : { ...input };
      copies.set(path, { value: clone as Record<string, unknown>, origins: new Map() });
    }
    return copies.get(path)!;
  }
  const root = copy(value, '');
  for (const { targetField, ref } of bindings) {
    if (!validFieldPath(targetField) || typeof ref !== 'string' || !ref || leaves.has(targetField) || copies.has(targetField)) {
      fail('INVALID_REFERENCE', 'Недопустимый или повторный путь назначения ' + targetField);
    }
    const fields = targetField.split('.'), key = fields.pop()!;
    let parent = root, path = '';
    for (const field of fields) {
      path = path ? path + '.' + field : field;
      if (leaves.has(path) || !Object.hasOwn(parent.value, field)) fail('INVALID_REFERENCE', 'Недопустимый путь назначения ' + path);
      const child = copy(parent.value[field], path);
      parent.value[field] = child.value;
      parent.origins.set(field, { origins: child.origins });
      parent = child;
    }
    if (!Object.hasOwn(parent.value, key) || parent.value[key] !== null) fail('INVALID_REFERENCE', 'В ' + targetField + ' нужна позиция ссылки');
    const record = resolve(ref);
    if (record.error !== undefined) fail('INVALID_REFERENCE', record.error);
    parent.value[key] = record.value;
    leaves.add(targetField);
    parent.origins.set(key, { type: record.type, ...transferOrigin(record) });
    resolved.push({ targetField, ref, record });
  }
  // Дискриминатор сам может быть ссылкой, записанной после других полей.
  const targetTypes = index.templateTargets(type, root.value);
  for (const { targetField, ref, record } of resolved) {
    if (!targetTypes(targetField)?.every(expected => index.referenceType(expected, record))) {
      fail('TYPE_MISMATCH', 'Ссылка $' + ref + ' несовместима с ' + type + '.' + targetField);
    }
    if (record.value === undefined) fail('INVALID_REFERENCE', 'Нужна фикстура для $' + ref);
  }
  return root;
}
