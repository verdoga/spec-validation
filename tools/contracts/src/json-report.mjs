import { pipeline } from "node:stream/promises";

// Отчёт состоит из массивов, записей и примитивов. Отдельные значения
// сериализуем целиком, чтобы на границе буфера не разделить пару UTF-16.
function* chunks(report) {
  let buffer = "";
  function* append(value) {
    if (Array.isArray(value)) {
      buffer += "[";
      for (let i = 0; i < value.length; i++) {
        if (i) buffer += ",";
        yield* append(value[i]);
      }
      buffer += "]";
    } else if (value && typeof value === "object") {
      buffer += "{";
      let separator = "";
      for (const key of Object.keys(value)) {
        const child = value[key];
        if (child === undefined || typeof child === "function" || typeof child === "symbol") continue;
        buffer += separator + JSON.stringify(key) + ":";
        yield* append(child);
        separator = ",";
      }
      buffer += "}";
    } else buffer += JSON.stringify(value) ?? "null";
    if (buffer.length >= 65536) {
      yield buffer;
      buffer = "";
    }
  }
  yield* append(report);
  yield buffer + "\n";
}

export function writeJsonReport(report, output) {
  return pipeline(chunks(report), output);
}
