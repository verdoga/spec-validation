import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { localFile } from "./checks/files.mjs";
import type { Config, TypeSpecOptions } from "./plan.mjs";
import { runNode } from "./process.mjs";
import { validateTimeouts } from "./timeout-options.mjs";
import type { Examples, Patterns } from "./typespec-options.mjs";

type RawOptions = Omit<TypeSpecOptions, "patterns" | "examples"> & { patterns?: string; examples?: string[] };
type RawConfig = Omit<Config, "typespec" | "fixtureRoot"> & { version: 1; typespec?: RawOptions };
interface Documents {
  suite: RawConfig;
  patterns: Patterns;
  examples: Examples;
}
type Kind = keyof Documents;
interface Input<K extends Kind> {
  kind: K;
  path: string;
  name: string;
  data: unknown;
}
type Validated<K extends Kind> = { [P in K]: Input<P> & { data: Documents[P] } }[K];

const schemaModule = fileURLToPath(new URL("./checks/schema.mjs", import.meta.url));
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

// JSON.parse уже проверил синтаксис, но оставил последнее значение каждого ключа.
// Сравниваем ключи в пределах объекта после декодирования escape-последовательностей.
function checkKeys(text: string): void {
  const objects: Set<string>[] = [];
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === "{" || char === "[") {
      if (++depth > 1000) throw new Error("слишком глубокая вложенность JSON");
      if (char === "{") objects.push(new Set());
    } else if (char === "}" || char === "]") {
      depth--;
      if (char === "}") objects.pop();
    } else if (char === '"') {
      const start = i;
      for (i++; text[i] !== '"'; i++) if (text[i] === "\\") i++;
      let next = i + 1;
      while (next < text.length && /\s/.test(text[next])) next++;
      if (text[next] !== ":") continue;
      const key: string = JSON.parse(text.slice(start, i + 1));
      const keys = objects[objects.length - 1];
      if (keys.has(key)) throw new Error("Повтор ключа JSON — " + key);
      keys.add(key);
    }
  }
}

function read<K extends Kind>(kind: K, path: string, name = path) {
  try {
    const text = utf8.decode(readFileSync(path));
    // У 1 и 1.0 одинаковое значение Number. Для timeouts значима и запись числа в JSON.
    const fractional = new WeakMap<object, Set<string>>();
    function track(this: object, key: string, value: unknown, context?: { source?: string }) {
      if (typeof value === "number" && context?.source && /[.eE]/.test(context.source)) {
        const names = fractional.get(this) ?? new Set<string>();
        names.add(key);
        fractional.set(this, names);
      }
      return value;
    }
    const data: unknown = JSON.parse(text, kind === "suite" ? track : undefined);
    checkKeys(text);
    let schemaTimeout: number | undefined;
    if (kind === "suite" && data && typeof data === "object" && "timeouts" in data) {
      const limits = data.timeouts;
      validateTimeouts(limits, limits && typeof limits === "object" ? fractional.get(limits) : undefined);
      schemaTimeout = limits.schema;
    }
    return { kind, path, name, data, schemaTimeout };
  } catch (error) {
    if (error instanceof RangeError) throw new Error(path + " — слишком глубокая вложенность JSON", { cause: error });
    throw new Error(path + " — " + (error instanceof Error ? error.message : String(error)), { cause: error });
  }
}

async function validate<K extends Kind>(records: Input<K>[], timeout: number, run: typeof runNode): Promise<Validated<K>[]> {
  if (!records.length) return [];
  const input = JSON.stringify(records.map(({ kind, path, data }) => ({ kind, path, data })));
  const result = await run([schemaModule], { phase: "schema", timeout, input });
  if (result.code) throw new Error(result.stderr.trim() || "Node.js завершился с кодом " + result.code);
  // Лишь после успешной проверки всей группы считаем данные соответствующими схемам.
  return records as Validated<K>[];
}

export async function load(path: string, schemaTimeout?: number, run = runNode): Promise<Config> {
  const input = read("suite", path);
  schemaTimeout ??= input.schemaTimeout;
  const [{ data: suite }] = await validate([input], schemaTimeout ?? 15, run);
  const { typespec, ...settings } = suite;
  const directory = dirname(resolve(path));
  const config: Config = settings;
  if (config.contracts?.fixtures) config.fixtureRoot = directory;
  if (!typespec) return config;
  const { patterns, examples, ...rest } = typespec;
  const dependencies = rest.dependencies?.map(rule => rule.entry) ?? [];
  if (new Set(dependencies).size !== dependencies.length) throw new Error("Повтор точки входа в dependencies");

  const related: Input<"patterns" | "examples">[] = [];
  if (patterns) related.push(read("patterns", localFile(directory, patterns), patterns));
  for (const name of examples ?? []) related.push(read("examples", localFile(directory, name), name));

  const options: TypeSpecOptions = rest;
  for (const record of await validate(related, schemaTimeout ?? 30, run)) {
    if (record.kind === "patterns") options.patterns = record.data;
    else (options.examples ??= []).push({ name: record.name, data: record.data });
  }
  return { ...config, typespec: options };
}
