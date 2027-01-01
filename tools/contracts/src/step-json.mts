import { validFieldPath, type FieldBinding } from './field-bindings.mjs';

export const forbiddenJsonNames = new Set(['constructor', 'prototype', '__proto__']);

export class StepJsonError extends Error {
  constructor(message: string, readonly path: string) { super(message); }
}

export function json(text: string, nested?: { pattern: string; bindings: FieldBinding[] }): unknown {
  // До создания объектов ограничиваем вложенность и число значений.
  // Храним только ключи открытых объектов. Для массива достаточно одного
  // маркера даже на 500 тысяч элементов. Синтаксис проверяет JSON.parse.
  const scopes: { names?: Set<string>; key?: string; index: number }[] = [];
  const reject = (message: string) => {
    const path = scopes.map(({ names, key, index }) => !names ? '[' + index + ']' : key === undefined ? ''
      : /^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(key) ? '.' + key : '[' + JSON.stringify(key) + ']');
    throw new StepJsonError(message, '$' + path.join(''));
  };
  const reference = nested && new RegExp('\\$(' + nested.pattern + ')(?=\\s*[,}\\]])', 'uy');
  const pieces: string[] = [];
  let size = 0, first = false, previous = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch <= ' ' || ch === ':') continue;
    if (ch === '}' || ch === ']') { scopes.pop(); continue; }
    const scope = scopes.at(-1);
    if (ch === ',') {
      if (scope) { scope.key = undefined; scope.index++; }
      first = true;
      continue;
    }
    if (scopes.length > 64) reject('Глубина JSON превышает 64');
    if (first && ++size > 500_000) reject('Слишком много полей и элементов JSON');
    const names = first && scope?.names;
    first = false;
    if (ch === '{' || ch === '[') {
      scopes.push({ ...(ch === '{' && { names: new Set<string>() }), index: 0 });
      first = true;
    } else if (ch === '"') {
      const start = i;
      while (++i < text.length && text[i] !== '"') if (text[i] === '\\') i++;
      if (!names) continue;
      const key: string = JSON.parse(text.slice(start, i + 1));
      scope!.key = key;
      if (forbiddenJsonNames.has(key)) reject('Запрещённое имя свойства ' + key);
      if (names.has(key)) reject('Повтор ключа JSON ' + key);
      names.add(key);
    } else if (ch === '$' && reference && scopes.length) {
      reference.lastIndex = i;
      const ref = reference.exec(text);
      if (!ref) throw Error('Некорректная вложенная ссылка');
      const parts = scopes.map(scope => scope.names ? scope.key : String(scope.index));
      const targetField = parts.join('.');
      if (parts.some(part => !part || part.includes('.')) || !validFieldPath(targetField)) {
        throw Error('Недопустимый путь назначения ' + targetField);
      }
      nested!.bindings.push({ targetField, ref: ref[1] });
      pieces.push(text.slice(previous, i), 'null');
      previous = reference.lastIndex;
      i = previous - 1;
    } else if (ch === '-' || ch >= '0' && ch <= '9') {
      const start = i;
      while (i + 1 < text.length && /[0-9eE+.-]/.test(text[i + 1])) i++;
      const value = Number(text.slice(start, i + 1));
      if (!Number.isFinite(value) || Number.isInteger(value) && !Number.isSafeInteger(value)) {
        reject('Число вне точного диапазона JSON в Node.js');
      }
    }
  }
  return JSON.parse(pieces.length ? pieces.join('') + text.slice(previous) : text);
}
