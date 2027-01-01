export interface Origin {
  type?: string;
  origin?: string;
  origins?: ReadonlyMap<string, Origin>;
}

// Узел ссылки хранит поддерево источника по ссылке. Проекция читает
// только запрошенный путь и не разворачивает остальные поля источника.
export function projectOrigin(record: Origin | undefined, fields: readonly string[]) {
  let origin = record?.origin, at = 0;
  for (const [position, field] of fields.entries()) {
    record = record?.origins?.get(field);
    if (!record) break;
    if (record.origin !== undefined) {
      origin = record.origin;
      at = position + 1;
    }
  }
  return { type: record?.type, origin: origin === undefined || at === fields.length ? origin :
    origin + '.' + fields.slice(at).join('.'), origins: record?.origins, linked: at > 0 };
}

export function transferOrigin({ origin, origins }: Origin) {
  return { ...(origin !== undefined && { origin }), ...(origins && { origins }) };
}

// Выражения адресуют метаданные полным путём. Запись в таблице может
// относиться к аргументу, результату, переменной или строке истории.
export function nestedOrigin(metadata: Record<string, unknown>, path: string) {
  let end = path.lastIndexOf('.');
  while (end >= 0) {
    const prefix = path.slice(0, end);
    const record = Object.hasOwn(metadata, prefix) ? metadata[prefix] as Origin | undefined : undefined;
    if (record?.origins instanceof Map) {
      const found = projectOrigin(record, path.slice(end + 1).split('.'));
      if (found.linked) return found;
    }
    end = prefix.lastIndexOf('.');
  }
}
