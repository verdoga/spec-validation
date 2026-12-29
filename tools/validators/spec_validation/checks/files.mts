/** Поиск исходников и разрешение путей относительно проверяемого проекта. */
import { closeSync, openSync, readdirSync, readSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { contractSource } from "../runtime.mjs";
export { fileInfo, inside, localFile, targetPath } from "./paths.mjs";

const patterns: typeof import("@spec-validation/contracts/src/entry-pattern.mjs") =
  await import(contractSource("entry-pattern"));
export const { compare, matches, sourceExtension } = patterns;
const { ignoredDirectories, selectEntries } = patterns;

export function* walkFiles(root: string, suffix: string | ReadonlySet<string>, tick?: () => void): Generator<string> {
  const children = (path: string) => readdirSync(path, { withFileTypes: true })
    .sort((a, b) => compare(b.name, a.name));
  const pending = children(resolve(root));
  while (pending.length) {
    tick?.();
    const item = pending.pop()!;
    if (ignoredDirectories.has(item.name) || item.isSymbolicLink()) continue;
    const path = join(item.parentPath, item.name);
    if (item.isDirectory()) {
      for (const child of children(path)) pending.push(child);
    } else if (item.isFile()) {
      const ext = sourceExtension(item.name);
      if (typeof suffix === "string" ? ext === suffix : suffix.has(ext)) yield path;
    }
  }
}

export function files(root: string, suffix: string, tick?: () => void): string[] {
  return [...walkFiles(root, suffix, tick)];
}

/** Читаем по строкам, не загружая документ целиком. Для DSL пропускаем начальный BOM. */
export function* readLines(path: string, stripBOM = false, tick?: () => void): Generator<string> {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: !stripBOM });
  const chunk = Buffer.allocUnsafe(64 * 1024);
  const fd = openSync(path, "r");
  let tail = "", afterCR = false;
  try {
    for (;;) {
      tick?.();
      const n = readSync(fd, chunk);
      const text = decoder.decode(chunk.subarray(0, n), { stream: n > 0 });
      if (text) {
        const endings = /\r\n?|\n/g;
        let start = afterCR && text[0] === "\n" ? 1 : 0;
        endings.lastIndex = start;
        for (const end of text.matchAll(endings)) {
          yield tail + text.slice(start, end.index);
          tail = "";
          start = end.index + end[0].length;
        }
        tail += text.slice(start);
        afterCR = text.endsWith("\r");
      }
      if (!n) break;
    }
    if (tail) yield tail;
  } finally {
    closeSync(fd);
  }
}

function workspace(path: string, tick?: () => void): boolean {
  for (const line of readLines(path, true, tick)) {
    if (/^\s*workspace(?![\p{L}\p{N}_])/u.test(line)) return true;
  }
  return false;
}

export function entries(root: string, suffix: string, patterns: string[] = [], sources = files(root, suffix),
                        tick?: () => void): string[] {
  if (!sources.length) throw new Error(`В ${root} нет файлов ${suffix}`);
  if (suffix === ".dsl" && !patterns.length) {
    const points = sources.filter(path => workspace(path, tick));
    if (!points.length) throw new Error("Не найдено объявление workspace. Укажите --entry.");
    return points;
  }
  const paths = sources.map(path => relative(root, path).split(sep).join("/"));
  const selected = selectEntries(paths, suffix, patterns.length ? patterns : undefined, tick, "Не найдено точек входа");
  return selected.map(path => resolve(root, path));
}
