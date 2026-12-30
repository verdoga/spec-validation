import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsync, openSync, writeFile, type ReadStream } from "node:fs";
import { access, link, lstat, open, readdir, readFile, realpath, stat, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { MultiDirectedGraph } from "graphology";
import { contractGraph } from "./contract-graph.mjs";
import type { CompilerHost } from "@typespec/compiler";
import type { Analysis, GraphMetrics, ProtocolMetrics } from "./analysis.mjs";
import type { CompiledSpec, ConditionSource, Diagnostic, FormalizationException, Operation, Rule, Spec, SpecType,
  StructuralGraph } from "./model.mjs";
import { InputError, sources } from "./pipeline-options.mjs";
import type { GraphStage } from "./stages.mjs";

type ImportOp = "stat" | "realpath" | "readFile";
type ImportRecord = [op: ImportOp, file: string, observed: string | null];
type Row = unknown[];
type ReadRow = () => Promise<Row>;

interface FileIdentity {
  dev: bigint;
  ino: bigint;
}

export interface TemporaryFile extends FileIdentity {
  file: string;
  fd: number;
}

interface ReadOptions {
  root: string;
  entries: readonly string[];
  graphs?: readonly GraphStage[];
}

interface ClearOptions {
  root: string;
  beforeCommit?: () => Promise<void>;
}

interface WriteOptions extends ClearOptions {
  entries: readonly string[];
  fingerprint: string;
  ir: CompiledSpec;
  analysis: Analysis;
  requestTemporary?: () => Promise<TemporaryFile>;
  onTemporary?: (item: TemporaryFile) => void;
}

// Метрики присутствуют и при выборочной загрузке графов.
export interface PreparedData {
  ir: Spec;
  analysis: {
    diagnostics: Diagnostic[];
    transitionOutcomes?: Analysis["transitionOutcomes"];
    recoveryPlans?: Analysis["recoveryPlans"];
    metrics: Analysis["metrics"] & { structural: GraphMetrics };
  } & Partial<Pick<Analysis, "data" | "behavior">>;
}

const magic = "@spec-validation/contracts/prepared";
const version = 3;
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const packageRoot = fileURLToPath(new URL("../", import.meta.url));
const compiler = fileURLToPath(import.meta.resolve("@typespec/compiler/package.json"));
const preparedInputs = new WeakMap<CompiledSpec, ImportRecord[]>();
export const importsOf = (ir: CompiledSpec) => preparedInputs.get(ir);
const stale = () => new InputError("Кеш устарел или выбраны другие точки входа. Подготовьте кеш заново.");
const code = (error: unknown) => error && typeof error === "object" && "code" in error ? error.code : undefined;
const missing = (error: unknown) => code(error) === "ENOENT" || code(error) === "ENOTDIR";
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

function requireValid(condition: unknown): asserts condition {
  if (!condition) throw new InputError("Неверный формат или повреждённый кеш контрактов");
}

async function checked<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError("Ошибка кеша контрактов — " + message(error), {cause:error});
  }
}

// Читаем ограниченное число файлов параллельно. В хеш попадают имена и
// содержимое в устойчивом порядке, независимо от mtime и порядка readdir.
async function batches<T>(items: readonly T[], process: (group: T[]) => Promise<unknown>) {
  for (let i = 0; i < items.length; i += 16) await process(items.slice(i, i + 16));
}

export async function fingerprint(root: string, entries: readonly string[]) {
  return checked(async () => {
    const hash = createHash("sha256");
    hash.update(JSON.stringify([magic, version, process.version, root, entries]));
    const files = [compiler, join(packageRoot, "package.json")];
    for (const folder of ["lib", "src"]) {
      const dir = join(packageRoot, folder);
      for (const name of (await readdir(dir)).sort()) {
        if (/\.(mjs|tsp)$/.test(name)) files.push(join(dir, name));
      }
    }
    for (const file of (await sources(root)).sort()) if (file.endsWith(".tsp")) files.push(join(root, file));
    await batches(files, async group => {
      const hashes = await Promise.all(group.map(async file => sha(await readFile(file))));
      hash.update(JSON.stringify(group.map((file, i) => [file, hashes[i]])));
    });
    return hash.digest("hex");
  });
}

const fileKind = (info: Awaited<ReturnType<CompilerHost["stat"]>>) =>
  info.isFile() ? "file" : info.isDirectory() ? "directory" : "other";

// Реальные входы TypeSpec включают манифесты, файлы стандартной библиотеки,
// внешние .tsp, JS-декораторы и даже отсутствие более близкого пакета.
// В IR попадают только данные модели. Сведения для сверки живут отдельно.
export function trackImports(base: CompilerHost) {
  const seen = new Map<string, ImportRecord>();
  function record(op: ImportOp, file: string, value: string | null) {
    const key = op + ":" + file;
    const previous = seen.get(key);
    if (previous && previous[2] !== value) throw stale();
    seen.set(key, [op, file, value]);
  }
  const observe = <T,>(op: ImportOp, read: (file: string) => Promise<T>, summarize: (value: T) => string) =>
    async (file: string) => {
    try {
      const value = await read.call(base, file);
      record(op, file, summarize(value));
      return value;
    } catch (error) {
      if (missing(error)) record(op, file, null);
      throw error;
    }
  };
  // Для .js загрузчик Node.js выбирает режим по ближайшему package.json
  // на реальном пути. Появление более близкого файла тоже меняет выбор.
  async function packageScope(path: string) {
    let dir = dirname(path);
    while (basename(dir) !== "node_modules") {
      try {
        await host.readFile(join(dir, "package.json"));
        return;
      } catch (error) {
        if (!missing(error)) throw error;
      }
      const parent = dirname(dir);
      if (parent === dir) return;
      dir = parent;
    }
  }
  const host: CompilerHost = {
    ...base,
    stat: observe("stat", base.stat, fileKind),
    realpath: observe("realpath", base.realpath, path => path),
    readFile: observe("readFile", base.readFile, source => sha(source.text)),
    async getJsImport(file) {
      await host.readFile(file);
      if (file.endsWith(".js")) await packageScope(await host.realpath(file));
      return base.getJsImport(file);
    },
  };
  return {host, remember(ir: CompiledSpec, inputs = [...seen.values()]) { preparedInputs.set(ir, inputs); }};
}

async function verifyImport(row: Row) {
  requireValid(row.length === 3);
  const [op, file, expected] = row;
  requireValid(typeof file === "string" && isAbsolute(file) && (op === "stat" || op === "realpath" || op === "readFile"));
  let actual: string | null;
  try {
    if (op === "stat") actual = fileKind(await stat(file));
    else if (op === "realpath") actual = await realpath(file);
    else {
      if (!(await stat(file)).isFile()) throw stale();
      // NodeHost снимает UTF-8 BOM при чтении исходного файла.
      actual = sha((await readFile(file, "utf8")).replace(/^\uFEFF/, ""));
    }
  } catch (error) {
    if (!missing(error)) throw error;
    actual = null;
  }
  if (actual !== expected) throw stale();
}

async function verifyImports(inputs: Row[]) {
  requireValid(inputs.length > 0);
  await batches(inputs, group => Promise.all(group.map(verifyImport)));
}

function pathOf(file: string) {
  if (typeof file !== "string" || !file.trim() || file.includes("\0") ||
      /\.(tsp|feature)$/i.test(file) || ["package.json", "tspconfig.yaml"].includes(basename(file))) {
    throw new InputError("Укажите отдельный файл кеша вне исходных данных");
  }
  return resolve(file);
}

const occupied = () => new InputError("Путь кеша занят. Выберите другой файл или удалите свой кеш через --clear-cache FILE.");

export async function assertAvailable(file: string) {
  return checked(async () => {
    const path = pathOf(file);
    try {
      await lstat(path);
      throw occupied();
    } catch (error) {
      if (code(error) !== "ENOENT") throw error;
    }
    await access(dirname(path), constants.W_OK | constants.X_OK);
  });
}

// По одной записи JSON на элемент IR, узел или ребро. В памяти нет
// graph.export(), общего JSON или отдельной копии всех атрибутов.
// Необязательные поля с undefined восстанавливаем отдельно от null.
function row<T extends object>(value: T, ...keys: Row) {
  keys.push(value);
  const absent: string[] = [];
  for (const key in value) if (value[key] === undefined) absent.push(key);
  if (absent.length) keys.push(absent);
  return keys;
}

const irLists = ["operations", "types", "rules", "formalizationExceptions", "diagnostics", "analysis", "transitionOutcomes",
  "recoveryPlans"] as const;
const graphNames = ["structural", "data", "behavior"] as const satisfies readonly GraphStage[];

function* records(ir: CompiledSpec, analysis: Analysis, inputs: ImportRecord[]): Generator<Row> {
  yield ["inputs", inputs.length];
  yield* inputs;
  for (const name of graphNames) yield [name, analysis.metrics[name]];
  for (const [section, dict] of [["operationAliases", ir.operationAliases], ["protocols", analysis.metrics.protocols]] as const) {
    const keys = Object.keys(dict);
    yield [section, keys.length];
    for (const key of keys) yield [key, dict[key]];
  }
  const sources = ir.conditionSources ?? [];
  yield ["conditionSources", sources.length];
  for (const value of sources) yield row(value);
  for (const name of irLists) {
    const list = name === "analysis" ? analysis.diagnostics :
      name === "transitionOutcomes" ? analysis.transitionOutcomes ?? [] :
      name === "recoveryPlans" ? analysis.recoveryPlans ?? [] : ir[name];
    yield [name, list.length];
    for (const value of list) yield row(value);
  }
}

function* graphRecords(name: GraphStage, graph: MultiDirectedGraph): Generator<Row> {
  yield [name];
  // Номера концов не дублируют имена длиной до 65 536 символов.
  const nodes = new Map<string, number>();
  for (const {node, attributes} of graph.nodeEntries()) {
    nodes.set(node, nodes.size);
    yield row(attributes, node);
  }
  for (const {edge, source, target, attributes} of graph.edgeEntries()) {
    yield row(attributes, edge, nodes.get(source), nodes.get(target));
  }
}

function* encode(rows: Iterable<Row>, buffer = "") {
  for (const item of rows) {
    buffer += JSON.stringify(item) + "\n";
    if (buffer.length >= 256 * 1024) {
      yield buffer;
      buffer = "";
    }
  }
  if (buffer) yield buffer;
}

// Четыре конечных смещения в байтах позволяют пропустить целые графы.
// Индекс входит в ту же контрольную сумму, что и все разделы.
const digestSize = 65, indexSize = 16 * (1 + graphNames.length) + 1;
function* chunks(header: string, ir: CompiledSpec, analysis: Analysis, inputs: ImportRecord[]) {
  const digest = createHash("sha256");
  const sections = [encode(records(ir, analysis, inputs), header)];
  for (const name of graphNames) {
    sections.push(encode(graphRecords(name, name === "structural" ? ir.structural : analysis[name])));
  }
  let position = 0, index = "";
  for (const section of sections) {
    for (const text of section) {
      const bytes = Buffer.from(text);
      digest.update(bytes);
      position += bytes.length;
      yield bytes;
    }
    index += String(position).padStart(16, "0");
  }
  yield index + "\n" + digest.update(index + "\n").digest("hex") + "\n";
}

const object = (item: unknown): item is Record<string, unknown> =>
  item !== null && typeof item === "object" && !Array.isArray(item);
const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const string = (s: unknown) => typeof s === "string";

function unpack(row: Row, index = 0) {
  requireValid(row.length === index + 1 || row.length === index + 2);
  const value = row[index], absent = row[index + 1] ?? [];
  requireValid(object(value) && Array.isArray(absent));
  for (const key of absent) {
    requireValid(string(key) && !Object.hasOwn(value, key));
    Object.defineProperty(value, key, {value:undefined, enumerable:true, writable:true, configurable:true});
  }
  return value;
}

async function section<T>(stream: ReadStream, read: (next: ReadRow) => Promise<T>) {
  const lines = createInterface({input:stream, crlfDelay:Infinity});
  const iterator = lines[Symbol.asyncIterator]();
  async function next(): Promise<Row> {
    const {done, value} = await iterator.next();
    requireValid(!done);
    const item: unknown = JSON.parse(value);
    requireValid(Array.isArray(item));
    return item;
  }
  try {
    const value = await read(next);
    requireValid((await iterator.next()).done);
    return value;
  } finally {
    lines.close();
  }
}

type Check<T> = (item: unknown) => item is T;
const graphMetrics: Check<GraphMetrics> = (value): value is GraphMetrics =>
  object(value) && count(value.nodes) && count(value.edges) && count(value.components) &&
  count(value.scc) && count(value.cyclic) && count(value.branches) && count(value.fanIn) &&
  count(value.fanOut) && count(value.rank);
const protocolMetrics: Check<ProtocolMetrics> = (value): value is ProtocolMetrics =>
  graphMetrics(value) && "unreachable" in value && Array.isArray(value.unreachable) &&
  "deadEnds" in value && Array.isArray(value.deadEnds);

// После сверки версии, контрольной суммы и исходников проверяем заголовки
// и обязательные поля записей. Повторный анализ модели здесь не нужен.
async function restore(next: ReadRow): Promise<PreparedData> {
  async function collection(name: string, append: (row: Row) => void) {
    const header = await next();
    requireValid(header.length === 2 && header[0] === name && count(header[1]));
    for (let i = 0; i < header[1]; i++) append(await next());
  }
  async function dictionary<T>(name: string, valid: Check<T>) {
    const result: Record<string, T> = Object.create(null);
    await collection(name, item => {
      const [key, value] = item;
      requireValid(item.length === 2 && string(key) && valid(value) && !Object.hasOwn(result, key));
      result[key] = value;
    });
    Object.setPrototypeOf(result, Object.prototype);
    return result;
  }
  async function list<T>(name: typeof irLists[number], valid: Check<T>) {
    const list: T[] = [];
    await collection(name, item => {
      const value = unpack(item);
      requireValid(valid(value));
      list.push(value);
    });
    return list;
  }
  async function metric(name: GraphStage) {
    const header = await next(), metrics = header[1];
    requireValid(header.length === 2 && header[0] === name && graphMetrics(metrics));
    return metrics;
  }

  const inputs: Row[] = [];
  await collection("inputs", item => inputs.push(item));
  await verifyImports(inputs);
  const structural = await metric("structural"), data = await metric("data"), behavior = await metric("behavior");
  const operationAliases = await dictionary("operationAliases", string);
  const protocols = await dictionary("protocols", protocolMetrics);
  const source = (v: unknown) => object(v) && string(v.file) && count(v.line) && v.line > 0 && count(v.column) && v.column > 0;
  const sources: ConditionSource[] = [];
  let highestReference = -1;
  const reference = (v: unknown): v is number => {
    if (!count(v)) return false;
    highestReference = Math.max(highestReference, v);
    return true;
  };
  await collection("conditionSources", item => {
    const value = unpack(item);
    requireValid(source(value.source) && (value.target === undefined || reference(value.target)) &&
      (value.parameter === undefined || reference(value.parameter)) &&
      (value.children === undefined || Array.isArray(value.children) && value.children.every(child =>
        Array.isArray(child) && child.length === 2 && (child[0] === null || string(child[0])) && reference(child[1]))) &&
      (value.bindings === undefined || Array.isArray(value.bindings) && value.bindings.every(binding =>
        Array.isArray(binding) && binding.length === 3 && reference(binding[0]) && reference(binding[1]) &&
        typeof binding[2] === "boolean")));
    sources.push(value as unknown as ConditionSource);
  });
  requireValid(highestReference < sources.length);
  const limit = (v: unknown) => object(v) && string(v.kind) && count(v.threshold) && count(v.observed) && string(v.path);
  const origin = (v: unknown) => object(v) && source(v.definition) && source(v.use) && string(v.expressionPath) &&
    Array.isArray(v.references) && v.references.every(source);
  const path = (v: unknown) => object(v) && string(v.path) && string(v.selector) && (v.context === undefined || string(v.context));
  const diagnostic = (v: unknown): v is Diagnostic => object(v) && string(v.code) && string(v.message) &&
    (v.severity === "error" || v.severity === "warning") && (v.conditionLimit === undefined || limit(v.conditionLimit)) &&
    (v.conditionOrigin === undefined || origin(v.conditionOrigin)) && (v.conditionPath === undefined || path(v.conditionPath)) &&
    (v.dependsOn === undefined || Array.isArray(v.dependsOn) && v.dependsOn.every(string));
  const ir: Spec = {
    operationAliases,
    ...(sources.length && {conditionSources: sources}),
    operations: await list("operations", (v): v is Operation =>
      object(v) && string(v.id) && Array.isArray(v.parameters) && Array.isArray(v.returns)),
    types: await list("types", (v): v is SpecType => object(v) && string(v.id) && string(v.kind)),
    rules: await list("rules", (v): v is Rule =>
      object(v) && string(v.id) && string(v.kind) && string(v.owner) && Array.isArray(v.args) &&
      (v.conditionSource === undefined || object(v.conditionSource) && count(v.conditionSource.root) &&
        v.conditionSource.root < sources.length && (v.conditionSource.member === undefined || string(v.conditionSource.member)))),
    formalizationExceptions: await list("formalizationExceptions", (v): v is FormalizationException =>
      object(v) && string(v.owner) && string(v.reason)),
    diagnostics: await list("diagnostics", diagnostic),
  };
  const diagnostics = await list("analysis", diagnostic);
  const transitionOutcomes = await list("transitionOutcomes", (v): v is NonNullable<Analysis["transitionOutcomes"]>[number] =>
      object(v) && string(v.operation) && string(v.protocol) && string(v.state) && string(v.outcome) && string(v.rule) &&
      typeof v.applicable === "boolean" && ["forbidden", "allowed", "unknown", "contradiction"].some(s => s === v.status) &&
      string(v.reason) && Array.isArray(v.rules) && v.rules.every(string) && (v.transition === undefined || string(v.transition)));
  const recoveryPlans = await list("recoveryPlans", (v): v is NonNullable<Analysis["recoveryPlans"]>[number] =>
    object(v) && string(v.operation) && string(v.rule) && (v.status === "unchecked"
      ? v.faultPoints === undefined && (v.reason === "invalid-plan" || v.reason === "invalid-dependency")
      : count(v.faultPoints) && v.faultPoints >= 4 && v.faultPoints % 2 === 0 &&
        (v.status === "verified" && v.reason === "abstract-fault-model" ||
         v.status === "violated" && v.reason === "recovery-violation")));
  return {ir, analysis:{
    metrics:{structural, data, behavior, protocols}, diagnostics,
    ...(transitionOutcomes.length && {transitionOutcomes}),
    ...(recoveryPlans.length && {recoveryPlans}),
  }};
}

async function restoreGraph(next: ReadRow, name: GraphStage, metrics: GraphMetrics) {
  const header = await next();
  requireValid(header.length === 1 && header[0] === name);
  const graph = contractGraph(), nodes: string[] = [];
  for (let i = 0; i < metrics.nodes; i++) {
    const item = await next();
    requireValid(string(item[0]));
    graph.addNode(item[0], unpack(item, 1));
    nodes.push(item[0]);
  }
  for (let i = 0; i < metrics.edges; i++) {
    const item = await next(), [id, source, target] = item;
    requireValid(string(id) && count(source) && source < nodes.length && count(target) && target < nodes.length);
    graph.addDirectedEdgeWithKey(id, nodes[source], nodes[target], unpack(item, 3));
  }
  return graph;
}

// Заголовок и контрольная сумма имеют фиксированную длину. При очистке
// проверяем владельца и целостность, но не требуем актуальных исходников.
const prefix = (root: string) => magic + " " + sha(root) + " ";
const headerOf = (root: string, key: string) => prefix(root) + String(version).padStart(4, "0") + " " + key + "\n";
const sameFile = (a: FileIdentity, b: FileIdentity) => a.dev === b.dev && a.ino === b.ino;
const info = (path: string) => lstat(path, {bigint:true});

async function inspect(file: string, options: Required<ReadOptions> | ClearOptions) {
  const {root} = options;
  const path = pathOf(file), original = await info(path);
  if (!original.isFile() || original.nlink !== 1n ||
      (process.getuid && original.uid !== BigInt(process.getuid()))) {
    throw new InputError("Ожидается обычный файл кеша без ссылок");
  }
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await handle.stat({bigint:true});
    requireValid(sameFile(original, opened) && opened.isFile());
    const size = Number(opened.size), start = headerOf(root, sha("")).length, end = size - digestSize;
    requireValid(Number.isSafeInteger(size) && start < end - indexSize);
    const header = Buffer.alloc(start), tail = Buffer.alloc(indexSize + digestSize);
    requireValid((await handle.read(header, 0, start, 0)).bytesRead === start);
    if (!header.toString().startsWith(prefix(root))) {
      throw new InputError("Файл не является кешем контрактов этого проекта");
    }
    requireValid(/^\d{4} [0-9a-f]{64}\n$/.test(header.toString().slice(prefix(root).length)));
    requireValid((await handle.read(tail, 0, tail.length, end - indexSize)).bytesRead === tail.length);
    const stream = (from: number, until: number) => handle.createReadStream({
      start:from, end:until - 1, autoClose:false, highWaterMark:512 * 1024,
    });
    const hash = createHash("sha256");
    for await (const chunk of stream(0, end)) hash.update(chunk);
    requireValid(hash.digest("hex") + "\n" === tail.toString("utf8", indexSize));
    const index = tail.toString("utf8", 0, indexSize);
    requireValid(/^\d{64}\n$/.test(index));
    const offsets = [start, ...index.match(/\d{16}/g)!.map(Number)];
    requireValid(offsets.at(-1) === end - indexSize && offsets.every((x, i) => !i || x > offsets[i - 1]));

    let result: PreparedData | undefined;
    if ("entries" in options) {
      const {entries, graphs} = options;
      if (header.toString() !== headerOf(root, await fingerprint(root, entries))) throw stale();
      result = await section(stream(start, offsets[1]), restore);
      for (const [i, name] of graphNames.entries()) {
        if (!graphs.includes(name)) continue;
        const metrics = result.analysis.metrics[name];
        const graph = await section(stream(offsets[i + 1], offsets[i + 2]), next => restoreGraph(next, name, metrics));
        // Схему атрибутов определяет записавший граф компилятор той же версии.
        if (name === "structural") result.ir.structural = graph as StructuralGraph;
        else result.analysis[name] = graph;
      }
    } else await options.beforeCommit?.();
    const current = await info(path);
    requireValid(sameFile(opened, current) && opened.ctimeNs === current.ctimeNs);
    if (!("entries" in options)) await unlink(path);
    return result;
  } finally {
    await handle.close();
  }
}

export async function readPrepared(file: string, {root, entries, graphs = graphNames}: ReadOptions): Promise<PreparedData> {
  return checked(async () => {
    requireValid(Array.isArray(entries) && Array.isArray(graphs) && graphs.every(name => graphNames.includes(name)));
    const result = await inspect(file, {root, entries, graphs});
    requireValid(result);
    return result;
  });
}

export async function clearPrepared(file: string, {root, beforeCommit}: ClearOptions) {
  await checked(() => inspect(file, {root, beforeCommit}));
}

// Worker.terminate не запускает finally. Временный файл открывает родитель
// и держит дескриптор до остановки рабочего потока, в том числе при таймауте.
const tempPrefix = ".spec-contracts-" + process.pid + "-";
const write = promisify(writeFile), sync = promisify(fsync);

export function createTemporary(file: string): TemporaryFile {
  const temp = join(dirname(pathOf(file)), tempPrefix + randomUUID() + ".tmp");
  let fd: number | undefined;
  try {
    fd = openSync(temp, "wx", 0o600);
    const {dev, ino} = fstatSync(fd, {bigint:true});
    return {file:temp, fd, dev, ino};
  } catch (error) {
    if (fd !== undefined) closeSync(fd);
    throw new InputError("Ошибка создания временного файла кеша — " + message(error), {cause:error});
  }
}

export async function discardTemporary(item: Omit<TemporaryFile, "fd"> | undefined, file: string | undefined) {
  if (!item || !file || typeof item.file !== "string") return;
  const name = basename(item.file);
  if (dirname(item.file) !== dirname(resolve(file)) || !name.startsWith(tempPrefix) ||
      !/^[0-9a-f-]{36}\.tmp$/.test(name.slice(tempPrefix.length))) return;
  try {
    const current = await info(item.file);
    if (current.isFile() && sameFile(current, item)) await unlink(item.file);
  } catch (error) {
    if (!missing(error)) throw error;
  }
}

export async function writePrepared(file: string, {root, entries, fingerprint:key, ir, analysis, requestTemporary,
  onTemporary, beforeCommit}: WriteOptions) {
  return checked(async () => {
    const path = pathOf(file), inputs = preparedInputs.get(ir);
    requireValid(inputs && /^[0-9a-f]{64}$/.test(key));
    await assertAvailable(path);
    const item = requestTemporary ? await requestTemporary() : createTemporary(path);
    try {
      onTemporary?.(item);
      for (const chunk of chunks(headerOf(root, key), ir, analysis, inputs)) await write(item.fd, chunk);
      await sync(item.fd);
      if (await fingerprint(root, entries) !== key) throw stale();
      await verifyImports(inputs);

      // link в том же каталоге публикует готовый файл атомарно и даже
      // при гонке не заменяет ни чужой файл, ни символическую ссылку.
      await beforeCommit?.();
      requireValid(sameFile(item, await info(item.file)));
      try { await link(item.file, path); }
      catch (error) {
        if (code(error) === "EEXIST") throw occupied();
        throw error;
      }
    } finally {
      try { await discardTemporary(item, path); }
      finally { if (!requestTemporary) closeSync(item.fd); }
    }
  });
}
