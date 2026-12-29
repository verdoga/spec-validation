/** Проверки Structurizr DSL и модели из официального JSON-экспорта. */
import childProcess from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { TimedOut, temporaryDirectory } from "../process.mjs";
import { deadline, structurizrWar } from "../runtime.mjs";
import { compare, entries, fileInfo, files, inside, localFile, readLines, targetPath } from "./files.mjs";

interface NodeRule {
  only?: string[];
  forbid?: string[];
  group?: string;
  technology?: string;
}

export interface StructurizrOptions {
  entries?: string[];
  allSources?: boolean;
  relationshipsIn?: string;
  containerCount?: number;
  components?: string[];
  nodes?: Record<string, NodeRule>;
  acyclic?: boolean;
}

type Include = { base: string; path: string; directoryAllowed: boolean };

export function sources(root: string, workspace: string, relationships?: string, tick?: () => void): Set<string> {
  const seen = new Set<string>();
  const allowed = relationships ? localFile(root, relationships) : undefined;
  const pending: (Include | Error)[] = [{ base: root, path: workspace, directoryAllowed: false }];
  while (pending.length) {
    tick?.();
    const next = pending.pop()!;
    if (next instanceof Error) throw next;
    let path = targetPath(next.base, next.path);
    if (next.directoryAllowed) {
      if (!inside(root, path)) throw new Error(`Внешнее подключение ${path}`);
      if (fileInfo(path)?.isDirectory()) {
        for (const name of readdirSync(path).sort(compare).reverse()) {
          if (name.endsWith(".dsl")) pending.push({ base: path, path: name, directoryAllowed: false });
        }
        continue;
      }
    }
    path = localFile(root, path);
    if (seen.has(path)) throw new Error(`Повторное подключение ${path}`);
    seen.add(path);
    // Закрываем файл до перехода к дочернему. Ошибки выдаём в порядке подключений.
    const children: (Include | Error)[] = [];
    let number = 0;
    for (const raw of readLines(path, true, tick)) {
      number++;
      const line = raw.trim();
      if (line.startsWith("//") || line.startsWith("#")) continue;
      const include = /^!include\s+(?:"([^"]+)"|(\S+))/.exec(line);
      if (include) children.push({ base: dirname(path), path: include[1] ?? include[2], directoryAllowed: true });
      if (allowed && path !== allowed && line.includes("->") && line.replace(/"(?:\\.|[^"\\])*"|\/\/.*/g, "").includes("->")) {
        children.push(new Error(`${path}:${number} — связи разрешены только в ${relationships}`));
        break;
      }
    }
    for (const child of children.reverse()) pending.push(child);
  }
  return seen;
}

type RecordValue = Record<string, unknown>;

function record(value: unknown): RecordValue {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Structurizr — ожидался объект модели");
  return value as RecordValue;
}

function* records(values: unknown): Generator<RecordValue> {
  if (values === undefined) return;
  if (!Array.isArray(values)) throw new Error("Structurizr — ожидался массив элементов");
  for (const value of values) yield record(value);
}

function identifier(value: unknown): string {
  if (typeof value !== "string") throw new Error("Structurizr — ожидался идентификатор элемента");
  return value;
}

const kinds = ["people", "softwareSystems", "containers", "components", "deploymentNodes",
  "infrastructureNodes", "softwareSystemInstances", "containerInstances"];

function* children(model: RecordValue): Generator<[string, RecordValue]> {
  for (const key of kinds) {
    for (const item of records(model[key])) yield [key, item];
  }
}

function* elements(model: RecordValue): Generator<[string, RecordValue]> {
  const stack = [children(model)];
  while (stack.length) {
    const next = stack[stack.length - 1].next();
    if (next.done) {
      stack.pop();
    } else {
      yield next.value;
      stack.push(children(next.value[1]));
    }
  }
}

type Graph = Map<string, Set<string>>;

// Обход в глубину с явным стеком сохраняет сам цикл для диагностики.
function checkAcyclic(graph: Graph, tick?: () => void): void {
  const visited = new Set<string>(), active = new Map<string, number>();
  const path: string[] = [], stack: Iterator<string>[] = [];
  const enter = (name: string) => {
    visited.add(name);
    active.set(name, path.length);
    path.push(name);
    stack.push(graph.get(name)!.values());
  };
  for (const first of graph.keys()) {
    if (visited.has(first)) continue;
    enter(first);
    while (stack.length) {
      tick?.();
      const next = stack[stack.length - 1].next();
      if (next.done) {
        stack.pop();
        active.delete(path.pop()!);
      } else {
        const start = active.get(next.value);
        if (start !== undefined) throw new Error("Цикл — " + path.slice(start).concat(next.value).join(" -> "));
        if (!visited.has(next.value)) enter(next.value);
      }
    }
  }
}

function list(names: string[]): string {
  return "[" + names.map(name => "'" + name.replaceAll("\\", "\\\\").replaceAll("'", "\\'") + "'").join(", ") + "]";
}

export function inspect(model: unknown, rules: StructurizrOptions, tick?: () => void): number {
  const root = record(model);
  const ids = new Map<string, string>(), actual = new Set<string>();
  let count = 0;
  for (const [kind, item] of elements(root)) {
    tick?.();
    const id = identifier(item.id);
    const name = identifier(record(item.properties ?? {})["structurizr.dsl.identifier"] ?? id);
    ids.set(id, name);
    if (kind === "containers") count++;
    if (kind === "components" && rules.components) actual.add(name);
  }
  const graph: Graph = new Map(), empty = new Set<string>();
  for (const name of ids.values()) graph.set(name, empty);
  if (graph.size !== ids.size && (rules.nodes || rules.acyclic !== undefined || rules.components)) {
    throw new Error("Для проверки графа нужны уникальные идентификаторы DSL");
  }
  if (rules.containerCount !== undefined && count !== rules.containerCount) {
    throw new Error(`Контейнеров ${count}, ожидается ${rules.containerCount}`);
  }
  if (rules.components) {
    for (const name of new Set(rules.components)) {
      if (!actual.delete(name)) actual.add(name);
    }
    if (actual.size) throw new Error("Расхождение компонентов — " + [...actual].sort(compare).join(", "));
  }
  const nodes = new Map(Object.entries(rules.nodes ?? {}));
  let edges = 0;
  for (const [, item] of elements(root)) {
    tick?.();
    const source = ids.get(identifier(item.id))!;
    const rule = nodes.get(source);
    if (rule?.group !== undefined && item.group !== rule.group) throw new Error(`${source} вне группы ${rule.group}`);
    let targets = graph.get(source)!;
    for (const rel of records(item.relationships)) {
      tick?.();
      const id = identifier(rel.destinationId);
      const target = ids.get(id);
      if (target === undefined) throw new Error(`В модели нет узлов — ${id}`);
      if (targets === empty) graph.set(source, targets = new Set());
      if (!targets.has(target)) {
        targets.add(target);
        edges++;
      }
      if (rule?.technology !== undefined && rel.technology !== rule.technology) {
        throw new Error(`${source} -> ${target} — требуется ${rule.technology}`);
      }
    }
  }
  for (const [source, rule] of nodes) {
    tick?.();
    const required = new Set([source, ...rule.only ?? [], ...rule.forbid ?? []]);
    const missing = [...required].filter(name => !graph.has(name));
    if (missing.length) throw new Error("В модели нет узлов — " + missing.sort(compare).join(", "));
    const targets = graph.get(source)!;
    if (rule.only && (new Set(rule.only).size !== targets.size || rule.only.some(name => !targets.has(name)))) {
      throw new Error(`${source} — ожидается ${list(rule.only)}, получено ${list([...targets].sort(compare))}`);
    }
    const forbidden = rule.forbid?.filter(name => targets.has(name));
    if (forbidden?.length) throw new Error(`${source} — запрещённые связи ${list(forbidden.sort(compare))}`);
  }
  if (rules.acyclic) checkAcyclic(graph, tick);
  return edges;
}

function java(root: string, war: string, workspace: string, args: string[], timeout: number, seconds: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const options = { cwd: root, timeout, killSignal: "SIGKILL" as const, maxBuffer: Infinity };
    childProcess.execFile("java", ["-jar", war, ...args, "-w", workspace], options, (error, stdout, stderr) => {
      if (!error) resolve();
      else if (error.killed) reject(new TimedOut("structurizr", seconds));
      else if (typeof error.code === "string") reject(error);
      else reject(new Error(`Structurizr ${args[0]} — ${workspace}\n${stdout}${stderr}`));
    });
  });
}

async function exportModel(root: string, workspace: string, remaining: () => number, seconds?: number): Promise<unknown> {
  const war = structurizrWar();
  const temp = temporaryDirectory();
  try {
    for (const args of [["validate"], ["export", "-f", "json", "-o", temp.path]]) {
      const timeout = seconds === undefined ? 120_000 : remaining();
      await java(root, war, workspace, args, timeout, seconds ?? 120);
      remaining();
    }
    const names = readdirSync(temp.path).filter(name => name.endsWith(".json"));
    if (names.length !== 1) throw new Error(`Ожидался один JSON-экспорт ${workspace}`);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(join(temp.path, names[0])));
    return record(JSON.parse(text)).model;
  } finally {
    temp.close();
  }
}

export async function check(root: string, options: StructurizrOptions = {}, timeout?: number): Promise<string> {
  const remaining = deadline("structurizr", timeout);
  const paths = files(root, ".dsl", remaining);
  const points = entries(root, ".dsl", options.entries, paths, remaining);
  const loaded = new Set<string>();
  let edges = 0;
  for (const workspace of points) {
    if (options.allSources || options.relationshipsIn) {
      for (const path of sources(root, workspace, options.relationshipsIn, remaining)) loaded.add(path);
    }
    const model = await exportModel(root, workspace, remaining, timeout);
    edges += inspect(model, options, remaining);
  }
  if (options.allSources) {
    const missing = paths.find(path => !loaded.has(path));
    if (missing) throw new Error(`Не подключён ${missing}`);
  }
  remaining();
  return `моделей ${points.length}, связей ${edges}` + (loaded.size ? `, DSL-файлов ${loaded.size}` : "");
}
