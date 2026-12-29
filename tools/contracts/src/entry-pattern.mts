/** Маски привязаны к корню проекта и сопоставляются с относительными путями через /. */
import { basename, extname, isAbsolute, matchesGlob, sep } from "node:path";
import { InputError } from "./skip-plan.mjs";

export const ignoredDirectories: ReadonlySet<string> =
  new Set([".git", ".hg", ".svn", ".venv", "__pycache__", "node_modules", ".tools"]);

// Компилятор и Gherkin принимают и файлы с именами ровно .tsp и .feature.
export function sourceExtension(path: string): string {
  if (path.endsWith(".tsp")) return ".tsp";
  if (path.endsWith(".feature")) return ".feature";
  return extname(path);
}

// Порядок кодовых точек, в том числе для имён за пределами основной плоскости Unicode.
export function compare(a: string, b: string): number {
  for (let i = 0; i < a.length && i < b.length; i++) {
    if (a[i] !== b[i]) return a.codePointAt(i)! - b.codePointAt(i)!;
  }
  return a.length - b.length;
}

// Одна звёздочка поглощает символы в имени, двойная — сегменты пути.
// В обоих случаях достаточно помнить последнюю звёздочку и её текущую длину.
type Token = "*" | ((value: string) => boolean);

function match(values: readonly string[], pattern: Token[]): boolean {
  let i = 0, j = 0, star = -1, start = 0;
  while (i < values.length) {
    const token = pattern[j];
    if (token === "*") {
      star = j++;
      start = i;
    } else if (token?.(values[i])) {
      i++;
      j++;
    } else if (star >= 0) {
      i = ++start;
      j = star + 1;
    } else {
      return false;
    }
  }
  while (pattern[j] === "*") j++;
  return j === pattern.length;
}

function characterClass(points: string[], negate: boolean): Token {
  const ranges: [string, string][] = [];
  for (let i = 0; i < points.length; i++) {
    const low = points[i];
    const high = points[i + 1] === "-" && i + 2 < points.length ? points[i += 2] : low;
    ranges.push([low, high]);
  }
  return value => negate !== ranges.some(([a, b]) => compare(a, value) <= 0 && compare(value, b) <= 0);
}

function segment(pattern: string): Token {
  if (pattern === "**") return "*";
  const normalize = (value: string) => sep === "/" ? value : value.toLowerCase();
  pattern = normalize(pattern);
  if (!/[*?[]/.test(pattern)) return value => normalize(value) === pattern;
  const tokens: Token[] = [], points = [...pattern];
  for (let i = 0; i < points.length; i++) {
    const c = points[i];
    if (c === "[") {
      const negate = points[i + 1] === "!";
      const start = i + (negate ? 2 : 1);
      const end = points.indexOf("]", start + (points[start] === "]" ? 1 : 0));
      if (end !== -1) {
        tokens.push(characterClass(points.slice(start, end), negate));
        i = end;
        continue;
      }
    }
    tokens.push(c === "*" ? "*" : c === "?" ? () => true : value => value === c);
  }
  return value => match([...normalize(value)], tokens);
}

function compile(pattern: readonly string[]) {
  const tokens = pattern.map(segment);
  // ** выбирает каталоги. В конце маски требуется имя файла.
  return (parts: readonly string[]) => tokens.at(-1) !== "*" && match(parts, tokens);
}

export function matches(parts: readonly string[], pattern: readonly string[]): boolean {
  return compile(pattern)(parts);
}

// Расширенные шаблоны Node (альтернативы, extglob, POSIX-классы) и маски
// Gherkin сохраняют правила matchesGlob. Простые маски .tsp видят скрытые пути.
function matcher(glob: string, extension: string) {
  if (!/[*?[(+@!{]/.test(glob)) return;
  const parts = glob.split("/");
  const extended = /[?*+@!]\(|\[\[:|\[\^/.test(glob) || (glob.includes("{") && glob.includes("}"));
  if (extension === ".feature" || (extension === ".tsp" && extended)) {
    return (path: string) => matchesGlob(path, glob);
  }
  if (parts.some(part => part.includes("**") && part !== "**")) {
    throw new InputError("** должна занимать целый сегмент пути — " + glob);
  }
  if (!/[*?[]/.test(glob)) return;
  const accepts = compile(parts);
  return (path: string) => accepts(path.split("/"));
}

export function selectEntries(candidates: readonly string[], extension: string, patterns?: readonly string[],
                              tick?: () => void, missing = "Не найден файл"): string[] {
  if (patterns === undefined) {
    const mains = candidates.filter(path => basename(path) === "main.tsp");
    return mains.length ? mains : [...candidates];
  }
  if (!Array.isArray(patterns) || !patterns.length) {
    throw new InputError("Ожидается непустой список путей " + extension);
  }
  const found = new Set<string>(), paths = new Set(candidates), used = new Set<string>();
  for (const pattern of patterns) {
    tick?.();
    if (typeof pattern !== "string" || isAbsolute(pattern) || !pattern ||
        (extension !== ".dsl" && (pattern.includes("\\") || pattern.startsWith("!")))) {
      throw new InputError("Ожидается относительный путь внутри проекта — " + pattern);
    }
    const parts = pattern.split(sep === "/" ? "/" : /[\\/]/);
    if (parts.includes("..")) throw new InputError("Ожидается относительный путь внутри проекта — " + pattern);
    const glob = extension === ".feature" ? pattern.replace(/^\.\//, "") :
      parts.filter(part => part && part !== ".").join("/");
    if (!parts.at(-1)) throw new InputError(missing + " " + extension + " по маске " + pattern);
    if (used.has(glob)) continue;
    used.add(glob);

    // В списке явных путей не нужен повторный обход каталога. Если имя
    // содержит метасимволы, учитываем и сам файл, и совпадения маски.
    const accepts = matcher(glob, extension);
    let matched = paths.has(glob) && !(extension === ".dsl" && accepts);
    if (matched) found.add(glob);
    if (accepts) {
      for (const path of candidates) {
        tick?.();
        if (!accepts(path)) continue;
        found.add(path);
        matched = true;
      }
    }
    if (!matched) throw new InputError(missing + " " + extension + " по маске " + pattern);
  }
  return candidates.filter(path => found.has(path));
}
