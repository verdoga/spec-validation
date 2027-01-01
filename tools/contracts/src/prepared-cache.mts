import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsync, openSync, writeFile, type ReadStream } from "node:fs";
import { access, link, lstat, open, readdir, readFile, realpath, stat, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, promisify } from "node:util";
import type { MultiDirectedGraph } from "graphology";
import { contractGraph } from "./contract-graph.mjs";
import { conditionWhen, markedConditionArguments } from "./condition-arguments.mjs";
import { conditionArgumentRecords, readConditionArgument } from "./condition-cache.mjs";
import { conditionArgumentLimits, conditionDag } from "./condition-dag.mjs";
import type { CompilerHost } from "@typespec/compiler";
import type { Analysis, GraphMetrics, ProtocolMetrics } from "./analysis.mjs";
import { normalizeLimits, type ComputeLimits, type ComputeUsage } from "./compute-limits.mjs";
import type { CompiledSpec, ConditionSource, Diagnostic, FormalizationException, Operation, Rule, Spec, SpecType,
  StructuralGraph } from "./model.mjs";
import { InputError, sources } from "./pipeline-options.mjs";
import { predicate } from "./rule-predicate.mjs";
import type { GraphStage } from "./stages.mjs";

type ImportOp = "stat" | "realpath" | "readFile";
type ImportRecord = [op: ImportOp, file: string, observed: string | null];
type Row = unknown[];
type ReadRow = () => Promise<Row>;
type CacheStream = (from: number, until: number) => ReadStream;

interface FileIdentity {
  dev: bigint;
  ino: bigint;
}

export interface TemporaryFile extends FileIdentity {
  file: string;
  fd: number;
}

interface ModelReadOptions {
  root: string;
  entries: readonly string[];
}

interface ReadOptions extends ModelReadOptions {
  graphs?: readonly GraphStage[];
  limits?: Partial<ComputeLimits>;
  recheck?: boolean;
}

interface StaticReadOptions {
  graphs: readonly GraphStage[];
  limits: ComputeLimits;
  recheck: boolean;
}

interface CacheReader<T> extends ModelReadOptions {
  read: (stream: CacheStream, offsets: number[]) => Promise<T>;
}

interface ClearOptions {
  root: string;
  beforeCommit?: () => Promise<void>;
}

interface WriteOptions extends ClearOptions {
  entries: readonly string[];
  fingerprint: string;
  ir: CompiledSpec;
  analysis?: Analysis;
  limits?: Partial<ComputeLimits>;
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
    usage: ComputeUsage;
  } & Partial<Pick<Analysis, "data" | "behavior">>;
}

type PreparedSource = PreparedData | { ir: CompiledSpec };

const magic = "@spec-validation/contracts/prepared";
const version = 6;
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

const irLists = ["operations", "types", "rules", "formalizationExceptions", "diagnostics"] as const;
const graphNames = ["structural", "data", "behavior"] as const satisfies readonly GraphStage[];
const conditionRow = "condition-dag";

function* listRecords(name: string, values: readonly object[]): Generator<Row> {
  yield [name, values.length];
  for (const value of values) yield row(value);
}

function* ruleRecords(rules: readonly Rule[], conditionRules: Map<string, Rule>): Generator<Row> {
  yield ["rules", rules.length];
  for (const rule of rules) {
    const argumentsToSave = [...markedConditionArguments(rule)];
    if (argumentsToSave.length === 0) {
      yield row(rule);
      continue;
    }
    conditionRules.set(rule.id, rule);
    const args = rule.args.slice(), positions: (number | [number, "when"])[] = [];
    for (const [index, , member] of argumentsToSave) {
      positions.push(member === undefined ? index : [index, member]);
      args[index] = member === undefined ? null : {...args[index], [member]:null};
    }
    yield row({...rule, args}, conditionRow, positions);
    for (const [, value] of argumentsToSave) yield* conditionArgumentRecords(value);
  }
}

function* dictionaryRecords(name: string, dict: Record<string, unknown>): Generator<Row> {
  const keys = Object.keys(dict);
  yield [name, keys.length];
  for (const key of keys) yield [key, dict[key]];
}

function* irRecords(ir: CompiledSpec, inputs: ImportRecord[], limits: ComputeLimits | null,
    conditionRules: Map<string, Rule>): Generator<Row> {
  yield ["inputs", inputs.length];
  yield* inputs;
  yield ["structural", ir.structural.order, ir.structural.size, limits];
  yield* dictionaryRecords("operationAliases", ir.operationAliases);
  yield* dictionaryRecords("typeAliases", ir.typeAliases ?? {});
  yield* listRecords("conditionSources", ir.conditionSources ?? []);
  for (const name of irLists) {
    if (name === "rules") yield* ruleRecords(ir.rules, conditionRules);
    else yield* listRecords(name, ir[name]);
  }
}

function* analysisRecords(analysis: Analysis): Generator<Row> {
  for (const name of graphNames) yield [name, analysis.metrics[name]];
  yield ["usage", analysis.usage];
  yield* dictionaryRecords("protocols", analysis.metrics.protocols);
  yield* listRecords("analysis", analysis.diagnostics);
  yield* listRecords("transitionOutcomes", analysis.transitionOutcomes ?? []);
  yield* listRecords("recoveryPlans", analysis.recoveryPlans ?? []);
}

function graphCondition(attributes: Record<string, unknown>, rule: Rule | undefined, node: boolean):
    [field: string, value: unknown] | undefined {
  if (!rule) return;
  if (node && attributes.kind === "Condition") {
    const expression = predicate(rule);
    if (conditionDag(expression)) return ["expr", expression];
  }
  if (node && attributes.kind === "Policy" && attributes.policy === rule.kind) return ["args", rule.args];
  if (!node && attributes.kind === "call" && rule.kind === "call" &&
      (conditionDag(rule.args[2]) || conditionDag(conditionWhen(rule)?.options.when))) {
    return ["options", rule.args[2]];
  }
}

function graphRow(attributes: Record<string, unknown>, rule: Rule | undefined, ...keys: Row) {
  const condition = graphCondition(attributes, rule, keys.length === 1);
  if (condition) {
    const [field, value] = condition;
    if (Object.hasOwn(attributes, field) && attributes[field] === value) {
      // Поле остаётся на той же позиции, маркер расположен вне атрибутов.
      return row({...attributes, [field]:null}, ...keys, conditionRow);
    }
  }
  return row(attributes, ...keys);
}

function* graphRecords(name: GraphStage, graph: MultiDirectedGraph, conditionRules?: ReadonlyMap<string, Rule>): Generator<Row> {
  yield [name];
  // Номера концов не дублируют имена длиной до 65 536 символов.
  const nodes = new Map<string, number>();
  for (const {node, attributes} of graph.nodeEntries()) {
    nodes.set(node, nodes.size);
    yield graphRow(attributes, conditionRules?.get(node), node);
  }
  for (const {edge, source, target, attributes} of graph.edgeEntries()) {
    yield graphRow(attributes, conditionRules?.get(attributes.rule), edge, nodes.get(source), nodes.get(target));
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

// Конечные смещения в байтах позволяют пропустить анализ и целые графы.
// Индекс входит в ту же контрольную сумму, что и все разделы.
const digestSize = 65, offsetSize = 16;
const sectionCount = 5;
function* chunks(header: string, ir: CompiledSpec, inputs: ImportRecord[], limits: ComputeLimits | null, analysis?: Analysis) {
  const digest = createHash("sha256");
  const conditionRules = new Map<string, Rule>();
  const sections: Iterable<string>[] = [encode(irRecords(ir, inputs, limits, conditionRules), header),
    encode(graphRecords("structural", ir.structural))];
  if (analysis) sections.push(encode(analysisRecords(analysis)), encode(graphRecords("data", analysis.data, conditionRules)),
    encode(graphRecords("behavior", analysis.behavior, conditionRules)));
  else sections.push([], [], []);
  let position = 0, index = "";
  for (const section of sections) {
    for (const text of section) {
      const bytes = Buffer.from(text);
      digest.update(bytes);
      position += bytes.length;
      yield bytes;
    }
    index += String(position).padStart(offsetSize, "0");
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

const source = (v: unknown) => object(v) && string(v.file) && count(v.line) && v.line > 0 && count(v.column) && v.column > 0;
const limit = (v: unknown) => object(v) && string(v.kind) && count(v.threshold) && count(v.observed) && string(v.path);
const origin = (v: unknown) => object(v) && source(v.definition) && source(v.use) && string(v.expressionPath) &&
  Array.isArray(v.references) && v.references.every(source);
const diagnosticPath = (v: unknown) => object(v) && string(v.path) && string(v.selector) &&
  (v.context === undefined || string(v.context));
const diagnostic = (v: unknown): v is Diagnostic => object(v) && string(v.code) && string(v.message) &&
  (v.severity === "error" || v.severity === "warning") && (v.conditionLimit === undefined || limit(v.conditionLimit)) &&
  (v.conditionOrigin === undefined || origin(v.conditionOrigin)) &&
  (v.conditionPath === undefined || diagnosticPath(v.conditionPath)) &&
  (v.dependsOn === undefined || Array.isArray(v.dependsOn) && v.dependsOn.every(string));

function computeUsage(value: unknown): value is ComputeUsage {
  if (!object(value)) return false;
  const keys = ["condition-nodes", "condition-work", "condition-depth", "outcome-work"] as const;
  return Object.keys(value).length === keys.length && keys.every(key => {
    const item = value[key];
    return object(item) && count(item.total) && count(item.max) && count(item.hits) && Array.isArray(item.expensive) &&
      item.expensive.length <= 8 && item.expensive.every(example =>
        object(example) && count(example.used) && typeof example.limited === "boolean" &&
        (key === "outcome-work" ? string(example.operation) && string(example.state) && string(example.outcome)
          : string(example.rule)));
  });
}

async function collectionLength(next: ReadRow, name: string) {
  const header = await next();
  requireValid(header.length === 2 && header[0] === name && count(header[1]));
  return header[1];
}

async function collection(next: ReadRow, name: string, append: (row: Row) => void) {
  const length = await collectionLength(next, name);
  for (let i = 0; i < length; i++) append(await next());
}

async function dictionary<T>(next: ReadRow, name: string, valid: Check<T>) {
  const result: Record<string, T> = Object.create(null);
  await collection(next, name, item => {
    const [key, value] = item;
    requireValid(item.length === 2 && string(key) && valid(value) && !Object.hasOwn(result, key));
    result[key] = value;
  });
  Object.setPrototypeOf(result, Object.prototype);
  return result;
}

async function list<T>(next: ReadRow, name: string, valid: Check<T>) {
  const list: T[] = [];
  await collection(next, name, item => {
    const value = unpack(item);
    requireValid(valid(value));
    list.push(value);
  });
  return list;
}

async function restoreRules(next: ReadRow, sourceCount: number, conditionRules: Map<string, Rule>): Promise<Rule[]> {
  const rules: Rule[] = [];
  const length = await collectionLength(next, "rules");
  for (let i = 0; i < length; i++) {
    const item = await next(), compact = item[0] === conditionRow;
    const value = unpack(item, compact ? 2 : 0);
    const {args, conditionSource} = value;
    requireValid(string(value.id) && string(value.kind) && string(value.owner) && Array.isArray(args) &&
      (value.kind !== "receiver" || args.length === 1 && string(args[0]) && value.subject === undefined) &&
      (conditionSource === undefined || object(conditionSource) && count(conditionSource.root) &&
        conditionSource.root < sourceCount && (conditionSource.member === undefined || string(conditionSource.member))));
    const rule = value as unknown as Rule;
    if (compact) {
      const positions = item[1];
      requireValid(source(value.source) && Array.isArray(positions) && positions.length > 0 && positions.length <= args.length &&
        !conditionRules.has(rule.id));
      let previous = -1, nodes = 0, text = 0;
      let remaining: number = conditionArgumentLimits.nodes;
      for (const reference of positions) {
        let position: unknown = reference;
        let options: Record<string, unknown> | undefined;
        if (Array.isArray(reference)) {
          const when = conditionWhen(rule);
          requireValid(reference.length === 2 && reference[1] === "when" && when && reference[0] === when.index);
          position = when.index;
          options = when.options;
        }
        requireValid(count(position) && position > previous && position < args.length &&
          (options ? options.when === null : args[position] === null));
        previous = position;
        // Извлечение списывает рёбра и корень каждого аргумента. Обёртка when добавляет ещё один узел.
        const wrapper = options ? 1 : 0;
        remaining -= 1 + wrapper;
        requireValid(remaining >= 0);
        const {root:arg, edges} = await readConditionArgument(next, remaining);
        remaining -= edges;
        const metrics = conditionDag(arg)!;
        nodes += metrics.expandedNodes + wrapper;
        text += metrics.expandedText + (options ? "when".length : 0);
        requireValid(metrics.depth + wrapper <= conditionArgumentLimits.depth &&
          nodes <= conditionArgumentLimits.expandedNodes && text <= conditionArgumentLimits.expandedText);
        if (options) options.when = arg;
        else args[position] = arg;
      }
      conditionRules.set(rule.id, rule);
    }
    rules.push(rule);
  }
  if (conditionRules.size) for (const rule of rules) {
    const referenced = conditionRules.get(rule.id);
    requireValid(referenced === undefined || referenced === rule);
  }
  return rules;
}

type GraphSize = Pick<GraphMetrics, "nodes" | "edges">;

// После сверки версии, контрольной суммы и исходников проверяем заголовки
// и обязательные поля записей. Повторный анализ модели здесь не нужен.
async function restoreIr(next: ReadRow) {
  const inputs: Row[] = [];
  await collection(next, "inputs", item => inputs.push(item));
  await verifyImports(inputs);
  const header = await next(), [name, nodes, edges, storedLimits] = header;
  requireValid(header.length === 4 && name === "structural" && count(nodes) && count(edges));
  let limits: ComputeLimits | null = null;
  if (storedLimits !== null) {
    requireValid(object(storedLimits));
    limits = normalizeLimits(storedLimits);
    requireValid(Object.keys(storedLimits).length === Object.keys(limits).length);
  }
  const operationAliases = await dictionary(next, "operationAliases", string);
  const typeAliases = await dictionary(next, "typeAliases", string);
  const sources: ConditionSource[] = [];
  let highestReference = -1;
  const reference = (v: unknown): v is number => {
    if (!count(v)) return false;
    highestReference = Math.max(highestReference, v);
    return true;
  };
  await collection(next, "conditionSources", item => {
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
  const conditionRules = new Map<string, Rule>();
  const ir: Spec = {
    operationAliases,
    ...(Object.keys(typeAliases).length && {typeAliases}),
    ...(sources.length && {conditionSources: sources}),
    operations: await list(next, "operations", (v): v is Operation =>
      object(v) && string(v.id) && Array.isArray(v.parameters) && Array.isArray(v.returns)),
    types: await list(next, "types", (v): v is SpecType => object(v) && string(v.id) && string(v.kind)),
    rules: await restoreRules(next, sources.length, conditionRules),
    formalizationExceptions: await list(next, "formalizationExceptions", (v): v is FormalizationException =>
      object(v) && string(v.owner) && string(v.reason)),
    diagnostics: await list(next, "diagnostics", diagnostic),
  };
  requireValid(!ir.diagnostics.some(item => item.severity === "error"));
  return {ir, size:{nodes, edges}, limits, conditionRules};
}

async function restoreAnalysis(next: ReadRow): Promise<PreparedData["analysis"]> {
  async function metric(name: GraphStage) {
    const header = await next(), metrics = header[1];
    requireValid(header.length === 2 && header[0] === name && graphMetrics(metrics));
    return metrics;
  }
  const structural = await metric("structural"), data = await metric("data"), behavior = await metric("behavior");
  const header = await next(), usage = header[1];
  requireValid(header.length === 2 && header[0] === "usage" && computeUsage(usage));
  const protocols = await dictionary(next, "protocols", protocolMetrics);
  const diagnostics = await list(next, "analysis", diagnostic);
  const transitionOutcomes = await list(next, "transitionOutcomes", (v): v is NonNullable<Analysis["transitionOutcomes"]>[number] =>
      object(v) && string(v.operation) && string(v.protocol) && string(v.state) && string(v.outcome) && string(v.rule) &&
      typeof v.applicable === "boolean" && ["forbidden", "allowed", "unknown", "contradiction"].some(s => s === v.status) &&
      string(v.reason) && Array.isArray(v.rules) && v.rules.every(string) && (v.transition === undefined || string(v.transition)));
  const recoveryPlans = await list(next, "recoveryPlans", (v): v is NonNullable<Analysis["recoveryPlans"]>[number] =>
    object(v) && string(v.operation) && string(v.rule) && (v.status === "unchecked"
      ? v.faultPoints === undefined && (v.reason === "invalid-plan" || v.reason === "invalid-dependency")
      : count(v.faultPoints) && v.faultPoints >= 4 && v.faultPoints % 2 === 0 &&
        (v.status === "verified" && v.reason === "abstract-fault-model" ||
         v.status === "violated" && v.reason === "recovery-violation")));
  return {
    metrics:{structural, data, behavior, protocols}, diagnostics, usage,
    ...(transitionOutcomes.length && {transitionOutcomes}),
    ...(recoveryPlans.length && {recoveryPlans}),
  };
}

function restoreGraphAttributes(item: Row, index: number, conditionRules?: ReadonlyMap<string, Rule>) {
  if (item[index] !== conditionRow) return unpack(item, index);
  const attributes = unpack(item, index + 1);
  const node = index === 1, ruleId = node ? item[0] : attributes.rule;
  requireValid(string(ruleId));
  const condition = graphCondition(attributes, conditionRules?.get(ruleId), node);
  requireValid(condition);
  const [field, value] = condition;
  requireValid(Object.hasOwn(attributes, field) && attributes[field] === null);
  attributes[field] = value;
  return attributes;
}

async function restoreGraph(next: ReadRow, name: GraphStage, size: GraphSize, conditionRules?: ReadonlyMap<string, Rule>) {
  const header = await next();
  requireValid(header.length === 1 && header[0] === name);
  const graph = contractGraph(), nodes: string[] = [];
  for (let i = 0; i < size.nodes; i++) {
    const item = await next();
    requireValid(string(item[0]));
    graph.addNode(item[0], restoreGraphAttributes(item, 1, conditionRules));
    nodes.push(item[0]);
  }
  for (let i = 0; i < size.edges; i++) {
    const item = await next(), [id, source, target] = item;
    requireValid(string(id) && count(source) && source < nodes.length && count(target) && target < nodes.length);
    graph.addDirectedEdgeWithKey(id, nodes[source], nodes[target], restoreGraphAttributes(item, 3, conditionRules));
  }
  return graph;
}

async function restoreModel(stream: CacheStream, [start, structuralAt, analysisAt, dataAt]: number[]) {
  const model = await section(stream(start, structuralAt), restoreIr);
  requireValid((model.limits !== null) === (analysisAt < dataAt));
  return model;
}

async function restorePrepared(stream: CacheStream, offsets: number[], request: StaticReadOptions): Promise<PreparedSource> {
  const [, structuralAt, analysisAt, dataAt, behaviorAt, end] = offsets;
  const {ir, size, limits, conditionRules} = await restoreModel(stream, offsets);
  // Схему атрибутов определяет записавший граф компилятор той же версии.
  const structuralGraph = async () =>
    await section(stream(structuralAt, analysisAt), next => restoreGraph(next, "structural", size)) as StructuralGraph;
  if (request.recheck || limits === null || !isDeepStrictEqual(limits, request.limits)) {
    return {ir:{...ir, structural:await structuralGraph()}};
  }
  const analysis = await section(stream(analysisAt, dataAt), restoreAnalysis);
  requireValid(analysis.metrics.structural.nodes === size.nodes && analysis.metrics.structural.edges === size.edges);
  const {graphs} = request;
  if (graphs.includes("structural")) ir.structural = await structuralGraph();
  if (graphs.includes("data")) analysis.data =
    await section(stream(dataAt, behaviorAt), next => restoreGraph(next, "data", analysis.metrics.data, conditionRules));
  if (graphs.includes("behavior")) analysis.behavior =
    await section(stream(behaviorAt, end), next => restoreGraph(next, "behavior", analysis.metrics.behavior, conditionRules));
  return {ir, analysis};
}

// Заголовок и контрольная сумма имеют фиксированную длину. При очистке
// проверяем владельца и целостность, но не требуем актуальных исходников.
const prefix = (root: string) => magic + " " + sha(root) + " ";
const headerOf = (root: string, key: string) => prefix(root) + String(version).padStart(4, "0") + " " + key + "\n";
const sameFile = (a: FileIdentity, b: FileIdentity) => a.dev === b.dev && a.ino === b.ino;
const info = (path: string) => lstat(path, {bigint:true});

async function inspect<T>(file: string, options: CacheReader<T> | ClearOptions) {
  const {root} = options;
  if ("entries" in options) requireValid(Array.isArray(options.entries));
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
    requireValid(Number.isSafeInteger(size) && start < end);
    const header = Buffer.alloc(start);
    requireValid((await handle.read(header, 0, start, 0)).bytesRead === start);
    const signature = header.toString(), owner = prefix(root);
    if (!signature.startsWith(owner)) {
      throw new InputError("Файл не является кешем контрактов этого проекта");
    }
    const metadata = signature.slice(owner.length);
    requireValid(/^\d{4} [0-9a-f]{64}\n$/.test(metadata));
    const storedVersion = Number(metadata.slice(0, 4));
    requireValid(storedVersion > 0 && storedVersion <= version);
    const legacy = storedVersion < version;
    const oldIndex = storedVersion < 4;
    const sections = oldIndex ? 4 : sectionCount, indexSize = offsetSize * sections + 1;
    requireValid(start < end - indexSize);
    const tail = Buffer.alloc(indexSize + digestSize);
    requireValid((await handle.read(tail, 0, tail.length, end - indexSize)).bytesRead === tail.length);
    const stream = (from: number, until: number) => handle.createReadStream({
      start:from, end:until - 1, autoClose:false, highWaterMark:512 * 1024,
    });
    const hash = createHash("sha256");
    for await (const chunk of stream(0, end)) hash.update(chunk);
    requireValid(hash.digest("hex") + "\n" === tail.toString("utf8", indexSize));
    const index = tail.toString("utf8", 0, indexSize);
    requireValid(index.length === indexSize && index.endsWith("\n") && !/\D/.test(index.slice(0, -1)));
    const offsets = [start, ...Array.from({length:sections}, (_, i) => Number(index.slice(offsetSize * i, offsetSize * (i + 1))))];
    const lengths = offsets.slice(1).map((offset, i) => offset - offsets[i]);
    requireValid(offsets.at(-1) === end - indexSize && (lengths.every(length => length > 0) ||
      !oldIndex && lengths[0] > 0 && lengths[1] > 0 && lengths.slice(2).every(length => length === 0)));

    let result: T | undefined;
    if ("entries" in options) {
      if (legacy || signature !== headerOf(root, await fingerprint(root, options.entries))) throw stale();
      result = await options.read(stream, offsets);
    } else await options.beforeCommit?.();
    const current = await info(path);
    requireValid(sameFile(opened, current) && opened.ctimeNs === current.ctimeNs);
    if (!("entries" in options)) await unlink(path);
    return result;
  } finally {
    await handle.close();
  }
}

export async function readPrepared(file: string, {root, entries, graphs = graphNames, limits, recheck = false}: ReadOptions):
  Promise<PreparedSource> {
  return checked(async () => {
    requireValid(Array.isArray(graphs) && graphs.every(name => graphNames.includes(name)) && typeof recheck === "boolean");
    const request = {graphs, limits:normalizeLimits(limits), recheck};
    const result = await inspect(file, {root, entries, read:(stream, offsets) => restorePrepared(stream, offsets, request)});
    requireValid(result);
    return result;
  });
}

export async function readPreparedModel(file: string, {root, entries}: ModelReadOptions): Promise<Spec> {
  return checked(async () => {
    const result = await inspect(file, {root, entries, read:async (stream, offsets) => (await restoreModel(stream, offsets)).ir});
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

export async function writePrepared(file: string, {root, entries, fingerprint:key, ir, analysis, limits, requestTemporary,
  onTemporary, beforeCommit}: WriteOptions) {
  return checked(async () => {
    const path = pathOf(file), inputs = preparedInputs.get(ir);
    requireValid(inputs && /^[0-9a-f]{64}$/.test(key));
    requireValid(!ir.diagnostics.some(item => item.severity === "error"));
    let storedLimits: ComputeLimits | null = null;
    if (analysis) {
      requireValid(analysis.focus === undefined && computeUsage(analysis.usage));
      const {limitsOfAnalysis} = await import("./analysis.mjs");
      const applied = limitsOfAnalysis(analysis);
      if (!applied) throw new InputError("Для кеша нужны лимиты, применённые при статическом анализе");
      if (limits !== undefined && !isDeepStrictEqual(normalizeLimits(limits), applied)) {
        throw new InputError("Лимиты кеша отличаются от лимитов статического анализа");
      }
      storedLimits = applied;
      const graphs = {structural:ir.structural, data:analysis.data, behavior:analysis.behavior};
      for (const name of graphNames) {
        const metrics = analysis.metrics[name], graph = graphs[name];
        requireValid(metrics && metrics.nodes === graph.order && metrics.edges === graph.size);
      }
    }
    await assertAvailable(path);
    const item = requestTemporary ? await requestTemporary() : createTemporary(path);
    try {
      onTemporary?.(item);
      for (const chunk of chunks(headerOf(root, key), ir, inputs, storedLimits, analysis)) await write(item.fd, chunk);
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
