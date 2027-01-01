import { pipeline } from "node:stream/promises";
import type { Writable } from "node:stream";
import { compactBoundaryArray } from "./boundary-records.mjs";

type Frame = { i: number; separator: string } & (
  | { value: unknown[]; keys: null; items?: Iterator<unknown> }
  | { value: Record<string, unknown>; keys: string[] }
);

// Явный стек держит только открытые контейнеры и позицию в каждом.
// Ссылки на одну запись из разных частей отчёта допустимы.
function* chunks(report: unknown) {
  const stack: Frame[] = [], open = new Set<object>();
  let buffer = "";
  function append(value: unknown) {
    if (!value || typeof value !== "object") {
      buffer += JSON.stringify(value) ?? "null";
      return;
    }
    if (open.has(value)) throw new TypeError("Циклическая ссылка в отчёте JSON");
    open.add(value);
    if (Array.isArray(value)) {
      buffer += "[";
      stack.push({value, keys:null, items:compactBoundaryArray(value)?.[Symbol.iterator](), i:0, separator:""});
    } else {
      buffer += "{";
      stack.push({value:value as Record<string, unknown>, keys:Object.keys(value), i:0, separator:""});
    }
  }
  append(report);
  while (stack.length) {
    // Границы буферов проходят между значениями, не внутри пар UTF-16.
    if (buffer.length >= 65536) {
      yield buffer;
      buffer = "";
    }
    const frame = stack[stack.length - 1];
    if (frame.i === (frame.keys === null ? frame.value.length : frame.keys.length)) {
      buffer += frame.keys ? "}" : "]";
      stack.pop();
      open.delete(frame.value);
      continue;
    }
    if (frame.keys === null) {
      buffer += frame.separator;
      // Архив содержит только записи известных форм без циклических ссылок.
      // Обход по блокам не восстанавливает типы, которые нужны только JS API.
      if (frame.items) {
        buffer += JSON.stringify(frame.items.next().value);
        frame.i++;
      } else append(frame.value[frame.i++]);
    } else {
      const key = frame.keys[frame.i++], child = frame.value[key];
      if (child === undefined || typeof child === "function" || typeof child === "symbol") continue;
      buffer += frame.separator + JSON.stringify(key) + ":";
      append(child);
    }
    frame.separator = ",";
  }
  yield buffer + "\n";
}

export function writeJsonReport(report: unknown, output: Writable, header?: unknown) {
  function* lines() {
    if (header !== undefined) yield* chunks(header);
    yield* chunks(report);
  }
  return pipeline(lines(), output);
}
