import { createHash } from 'node:crypto';

export const maxTypeId = 65_536;

export function hashedTypeId(kind: string, parts: readonly string[], separator: string,
    prefix: string, suffix: string, anonymousUnion = false) {
  // Границы частей важны даже при наличии разделителя внутри строки.
  const hash = createHash('sha256');
  for (const part of [kind, prefix, separator, suffix]) hash.update(part.length + ':').update(part, 'utf16le');
  for (const part of parts) hash.update(part.length + ':').update(part, 'utf16le');
  return (anonymousUnion ? 'union:' : 'type:') + hash.digest('hex');
}

export function arrayTypeDelimiters(anonymousUnion: boolean) {
  return anonymousUnion ? ['(', ')[]'] as const : ['', '[]'] as const;
}
