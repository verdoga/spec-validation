import { pipeline } from "node:stream/promises";

// Явный стек держит только открытые контейнеры и позицию в каждом.
// Ссылки на одну запись из разных частей отчёта допустимы.
function* chunks(report) {
  const stack = [], open = new Set();
  let buffer = "";
  function append(value) {
    if (!value || typeof value !== "object") {
      buffer += JSON.stringify(value) ?? "null";
      return;
    }
    if (open.has(value)) throw new TypeError("Циклическая ссылка в отчёте JSON");
    open.add(value);
    const array = Array.isArray(value);
    buffer += array ? "[" : "{";
    stack.push({value, keys:array ? null : Object.keys(value), i:0, separator:""});
  }
  append(report);
  while (stack.length) {
    // Границы буферов проходят между значениями, не внутри пар UTF-16.
    if (buffer.length >= 65536) {
      yield buffer;
      buffer = "";
    }
    const frame = stack.at(-1), {value, keys} = frame;
    if (frame.i === (keys ?? value).length) {
      buffer += keys ? "}" : "]";
      stack.pop();
      open.delete(value);
      continue;
    }
    const key = keys ? keys[frame.i++] : frame.i++;
    const child = value[key];
    if (keys && (child === undefined || typeof child === "function" || typeof child === "symbol")) continue;
    buffer += frame.separator;
    frame.separator = ",";
    if (keys) buffer += JSON.stringify(key) + ":";
    append(child);
  }
  yield buffer + "\n";
}

export function writeJsonReport(report, output) {
  return pipeline(chunks(report), output);
}
