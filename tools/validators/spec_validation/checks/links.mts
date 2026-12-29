/** Локальные встроенные ссылки и якоря Markdown. Сетевые адреса пропускаем. */
import { isIPv4, isIPv6 } from "node:net";
import { dirname, extname, isAbsolute } from "node:path";
import { inspect } from "node:util";
import { deadline } from "../runtime.mjs";
import { fileInfo, inside, readLines, targetPath, walkFiles } from "./files.mjs";

// В Markdown табуляция доводит отступ до следующей границы в четыре столбца.
function indentation(line: string, offset = 0, column = 0): [number, number] {
  while (line[offset] === " " || line[offset] === "\t") {
    column += line[offset++] === " " ? 1 : 4 - column % 4;
  }
  return [offset, column];
}

function* prose(path: string, tick: () => void): Generator<[number, string]> {
  // Для каждого уровня храним отступ содержимого пункта либо признак цитаты.
  const blocks: (number | ">")[] = [];
  const item = /(?:[-+*]|\d{1,9}[.)])(?=[ \t]|$)/y;
  let fence = "", number = 0, comment = false;
  for (let raw of readLines(path, true, tick)) {
    number++;
    if (comment) {
      const close = raw.indexOf("-->");
      if (close < 0) continue;
      raw = raw.slice(close + 3);
      comment = false;
    }
    let [offset, column] = indentation(raw);
    let depth = 0, base = 0;
    while (offset < raw.length) {
      const block = blocks[depth];
      if (typeof block === "number" && column >= base + block) {
        base += block;
        depth++;
        continue;
      }
      const quote = column - base < 4 && raw[offset] === ">";
      if (block !== undefined && !(block === ">" && quote)) {
        blocks.length = depth;
        fence = "";
      }
      if (quote && (!fence || block === ">")) {
        blocks[depth++] = ">";
        base = column + 1;
        [offset, column] = indentation(raw, offset + 1, base);
        if (column > base) base++;
        continue;
      }
      if (fence || column - base >= 4) break;
      item.lastIndex = offset;
      const marker = item.exec(raw);
      if (!marker) break;
      const end = column + marker[0].length;
      [offset, column] = indentation(raw, item.lastIndex, end);
      const content = column > end + 4 || offset === raw.length ? end + 1 : column;
      blocks[depth++] = content - base;
      base = content;
    }
    // Четыре столбца кода отсчитываются от начала содержимого текущего блока.
    if (offset === raw.length || column - base >= 4) continue;
    const line = raw.slice(offset);
    const marker = /^(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (marker?.[1].startsWith(fence) && !line.slice(marker[0].length).trim()) fence = "";
    } else if (marker && !(line.startsWith("`") && line.includes("`", marker[0].length))) {
      fence = marker[1];
    } else if (line.includes("<!--")) {
      const visible: string[] = [];
      let start = 0;
      for (const token of withoutCode(line).matchAll(/\\.|<!--/g)) {
        if (token.index < start || token[0] !== "<!--") continue;
        visible.push(line.slice(start, token.index));
        const close = line.indexOf("-->", token.index + 4);
        if (close < 0) {
          comment = true;
          break;
        }
        start = close + 3;
      }
      if (!comment) visible.push(line.slice(start));
      yield [number, visible.join("")];
    } else {
      yield [number, line];
    }
  }
}

function anchors(path: string, tick: () => void): Set<string> {
  const names = new Set<string>(), counters = new Map<string, number>();
  for (const [, line] of prose(path, tick)) {
    const title = /^#{1,6}[ \t]+(.*)/.exec(line)?.[1];
    if (title === undefined) continue;
    const text = headingText(title.trimEnd().replace(/[ \t]#+$/, "").trimEnd());
    const base = text.toLowerCase().replace(/[^\p{L}\p{N}_ -]/gu, "").replaceAll(" ", "-");
    let name = base, n = counters.get(base) ?? 0;
    while (names.has(name)) name = `${base}-${++n}`;
    counters.set(base, n);
    names.add(name);
  }
  return names;
}

// Сопоставляем только группы обратных кавычек одинаковой длины.
// Пробелы на месте кода сохраняют позиции в исходном заголовке и строках с комментариями.
function withoutCode(line: string): string {
  if (!line.includes("`")) return line;
  const last = new Map<number, number>();
  for (const run of line.matchAll(/`+/g)) last.set(run[0].length, run.index);
  const parts: string[] = [];
  let start = 0, width = 0;
  for (const run of line.matchAll(/`+/g)) {
    const size = run[0].length;
    if (width === size) {
      width = 0;
      parts.push(" ".repeat(run.index + size - start));
      start = run.index + size;
    } else if (!width && run.index < last.get(size)!) {
      parts.push(line.slice(start, run.index));
      start = run.index;
      width = size;
    }
  }
  parts.push(line.slice(start));
  return parts.join("");
}

function* inlineLinks(text: string, state: { open: number }) {
  const target = /\([ \t]*(?:<([^<>]*)>|([^\s)]*))/y;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\") {
      i++;
    } else if (text[i] === "[") {
      state.open++;
    } else if (text[i] === "]" && state.open) {
      state.open--;
      target.lastIndex = i + 1;
      const match = target.exec(text);
      if (match) {
        yield { start: i, end: target.lastIndex, href: match[1] ?? match[2] };
        i = target.lastIndex - 1;
      }
    }
  }
}

// Якорь строится по подписи ссылки. Адрес проверяется отдельно в destinations.
function headingText(title: string): string {
  if (!title.includes("](")) return title;
  let offset = 0;
  const parts: string[] = [];
  for (const { start, end } of inlineLinks(withoutCode(title), { open: 0 })) {
    if (start < offset) continue;
    const close = title.indexOf(")", end);
    if (close < 0) break;
    parts.push(title.slice(offset, start));
    offset = close + 1;
  }
  parts.push(title.slice(offset));
  return parts.join("");
}

function* destinations(path: string, tick: () => void): Generator<[number, string]> {
  const state = { open: 0 };
  let previous = 0;
  for (const [number, line] of prose(path, tick)) {
    // Подпись ссылки может продолжаться на следующей строке того же абзаца.
    if (number !== previous + 1) state.open = 0;
    previous = number;
    if (!line.includes("[") && !line.includes("]")) continue;
    for (const { href } of inlineLinks(withoutCode(line), state)) yield [number, href];
  }
}

// Сохраняем буквальные % и +. Повреждённые последовательности UTF-8 дают символ замены.
function unquote(text: string): string {
  return text.replace(/(?:%[0-9a-f]{2})+/gi, bytes => Buffer.from(bytes.replaceAll("%", ""), "hex").toString());
}

// При наличии скобок даже в имени пользователя проверяется хост после последнего @.
function checkLiteral(authority: string): void {
  if (authority.includes("[") !== authority.includes("]")) throw new Error("Invalid IPv6 URL");
  const host = authority.slice(authority.lastIndexOf("@") + 1);
  const literal = host.includes("[") ? /^\[([^\]]*)(?:\](?::.*)?)?$/.exec(host)?.[1] : host.split(":", 1)[0];
  if (literal === undefined) throw new Error("Invalid IPv6 URL");
  if (literal.startsWith("v")) {
    if (!/^v[\da-fA-F]+\..+$/.test(literal)) throw new Error("IPvFuture address is invalid");
    return;
  }
  if (isIPv4(literal)) throw new Error("An IPv4 address cannot be in brackets");
  const ip = /^([^%]+)(?:%[^%]+)?$/.exec(literal)?.[1];
  if (!ip || !isIPv6(ip)) throw new Error(`${inspect(literal)} does not appear to be an IPv4 or IPv6 address`);
}

function checkAuthority(authority: string): void {
  if (/[[\]]/.test(authority)) checkLiteral(authority);
  if (!/\P{ASCII}/u.test(authority)) return;
  // Исключаем исходные разделители, чтобы обнаружить только появившиеся при нормализации.
  const normalized = authority.replace(/[@:]/g, "").normalize("NFKC");
  if (/[/?#@:]/.test(normalized)) {
    throw new Error(`netloc '${authority}' contains invalid characters under NFKC normalization`);
  }
}

export async function check(root: string, _options?: unknown, timeout?: number): Promise<string> {
  const remaining = deadline("links", timeout);
  const cache = new Map<string, Set<string>>();
  let count = 0, found = false;
  for (const path of walkFiles(root, ".md", remaining)) {
    found = true;
    for (const [number, href] of destinations(path, remaining)) {
      remaining();
      const host = /^(?:[a-z][a-z0-9+.-]*:)?\/\/([^/?#]*)/i.exec(href)?.[1];
      if (host) checkAuthority(host);
      if (host || /^[a-z][a-z0-9+.-]*:/i.test(href)) continue;
      // Пустой сетевой адрес в // и //?query оставляет ссылку в текущем документе.
      const dest = unquote(href.slice(host === "" ? 2 : 0).split(/[?#]/, 1)[0]);
      const target = dest ? targetPath(dirname(path), dest) : path;
      const where = `${path}:${number} — ${href}`;
      if (!href || isAbsolute(dest) || !inside(root, target)) throw new Error(`DOC-004 ${where}`);
      const stat = fileInfo(target);
      if (!stat) throw new Error(`DOC-005 ${where}`);
      const hash = href.indexOf("#");
      if (hash >= 0 && hash + 1 < href.length && extname(target) === ".md" && stat.isFile()) {
        const names = cache.get(target) ?? anchors(target, remaining);
        cache.set(target, names);
        if (!names.has(unquote(href.slice(hash + 1)))) throw new Error(`DOC-005 ${where}`);
      }
      count++;
    }
  }
  remaining();
  if (!found) throw new Error("Нет документов Markdown");
  return `${count} ссылок`;
}
