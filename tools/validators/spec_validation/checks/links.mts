/** Локальные встроенные ссылки и якоря Markdown. Сетевые адреса пропускаем. */
import { isIPv4, isIPv6 } from "node:net";
import { dirname, extname, isAbsolute } from "node:path";
import { inspect } from "node:util";
import { deadline } from "../runtime.mjs";
import { fileInfo, inside, readLines, targetPath, walkFiles } from "./files.mjs";

function* prose(path: string, tick: () => void): Generator<[number, string]> {
  let fence = "", number = 0;
  for (const line of readLines(path, false, tick)) {
    number++;
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (marker?.[1].startsWith(fence) && !line.slice(marker[0].length).trim()) fence = "";
    } else if (marker) {
      fence = marker[1];
    } else if (!/^(?:    |\t)/.test(line)) {
      yield [number, line];
    }
  }
}

function anchors(path: string, tick: () => void): Set<string> {
  const names = new Set<string>(), counters = new Map<string, number>();
  for (const [, line] of prose(path, tick)) {
    if (!/^#{1,6} /.test(line)) continue;
    const base = line.replace(/^[# ]+/, "").toLowerCase().replace(/[^\p{L}\p{N}_ -]/gu, "").replaceAll(" ", "-");
    let name = base, n = counters.get(base) ?? 0;
    while (names.has(name)) name = `${base}-${++n}`;
    counters.set(base, n);
    names.add(name);
  }
  return names;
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
    for (const [number, line] of prose(path, remaining)) {
      const text = line.replace(/`[^`]*`/g, "");
      for (const [, href] of text.matchAll(/\]\(([^\s)]*)/g)) {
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
  }
  remaining();
  if (!found) throw new Error("Нет документов Markdown");
  return `${count} ссылок`;
}
