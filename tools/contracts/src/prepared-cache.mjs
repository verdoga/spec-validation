import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsync, openSync, writeFile } from "node:fs";
import { access, link, lstat, open, readdir, readFile, realpath, stat, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { MultiDirectedGraph } from "graphology";
import { InputError, sources } from "./pipeline-options.mjs";

const magic = "@spec-validation/contracts/prepared";
const version = 1;
const sha = value => createHash("sha256").update(value).digest("hex");
const packageRoot = fileURLToPath(new URL("../", import.meta.url));
const compiler = fileURLToPath(import.meta.resolve("@typespec/compiler/package.json"));
const preparedInputs = new WeakMap();
const stale = () => new InputError("Кеш устарел или выбраны другие точки входа. Подготовьте кеш заново.");
const missing = error => error.code === "ENOENT" || error.code === "ENOTDIR";

function requireValid(condition) {
  if (!condition) throw new InputError("Неверный формат или повреждённый кеш контрактов");
}

async function checked(action) {
  try {
    return await action();
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError("Ошибка кеша контрактов — " + error.message, {cause:error});
  }
}

// Читаем ограниченное число файлов параллельно. В хеш попадают имена и
// содержимое в устойчивом порядке, независимо от mtime и порядка readdir.
async function batches(items, process) {
  for (let i = 0; i < items.length; i += 16) await process(items.slice(i, i + 16));
}

export async function fingerprint(root, entries) {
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

const fileKind = info => info.isFile() ? "file" : info.isDirectory() ? "directory" : "other";

// Реальные входы TypeSpec включают манифесты, файлы стандартной библиотеки,
// внешние .tsp, JS-декораторы и даже отсутствие более близкого пакета.
// В IR попадают только данные модели. Сведения для сверки живут отдельно.
export function trackImports(base) {
  const seen = new Map();
  function record(op, file, value) {
    const key = op + ":" + file;
    if (seen.has(key) && seen.get(key)[2] !== value) throw stale();
    seen.set(key, [op, file, value]);
  }
  const observe = (op, summarize) => async file => {
    try {
      const value = await base[op](file);
      record(op, file, summarize(value));
      return value;
    } catch (error) {
      if (missing(error)) record(op, file, null);
      throw error;
    }
  };
  const host = {
    ...base,
    stat: observe("stat", fileKind),
    realpath: observe("realpath", path => path),
    readFile: observe("readFile", source => sha(source.text)),
    async getJsImport(file) {
      await host.readFile(file);
      return base.getJsImport(file);
    },
  };
  return {host, remember(ir) { preparedInputs.set(ir, [...seen.values()]); }};
}

async function verifyImport(row) {
  requireValid(Array.isArray(row) && row.length === 3);
  const [op, file, expected] = row;
  requireValid(typeof file === "string" && isAbsolute(file) && ["stat", "realpath", "readFile"].includes(op));
  let actual;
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

async function verifyImports(inputs) {
  requireValid(Array.isArray(inputs) && inputs.length > 0);
  await batches(inputs, group => Promise.all(group.map(verifyImport)));
}

function pathOf(file) {
  if (typeof file !== "string" || !file.trim() || file.includes("\0") ||
      /\.(tsp|feature)$/i.test(file) || ["package.json", "tspconfig.yaml"].includes(basename(file))) {
    throw new InputError("Укажите отдельный файл кеша вне исходных данных");
  }
  return resolve(file);
}

const occupied = () => new InputError("Путь кеша занят. Выберите другой файл или удалите свой кеш через --clear-cache FILE.");

export async function assertAvailable(file) {
  return checked(async () => {
    const path = pathOf(file);
    try {
      await lstat(path);
      throw occupied();
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    await access(dirname(path), constants.W_OK | constants.X_OK);
  });
}

// По одной записи JSON на элемент IR, узел или ребро. В памяти нет
// graph.export(), общего JSON или отдельной копии всех атрибутов.
// Необязательные поля с undefined восстанавливаем отдельно от null.
function row(value, ...keys) {
  keys.push(value);
  const absent = [];
  for (const key in value) if (value[key] === undefined) absent.push(key);
  if (absent.length) keys.push(absent);
  return keys;
}

const irLists = ["operations", "types", "rules", "formalizationExceptions", "diagnostics"];
const graphNames = ["structural", "data", "behavior"];

function* records(ir, analysis, inputs) {
  yield ["inputs", inputs.length];
  yield* inputs;
  for (const name of graphNames) yield [name, analysis.metrics[name]];
  for (const [section, dict] of [["operationAliases", ir.operationAliases], ["protocols", analysis.metrics.protocols]]) {
    const keys = Object.keys(dict);
    yield [section, keys.length];
    for (const key of keys) yield [key, dict[key]];
  }
  for (const name of [...irLists, "analysis"]) {
    const list = name === "analysis" ? analysis.diagnostics : ir[name];
    yield [name, list.length];
    for (const value of list) yield row(value);
  }
}

function* graphRecords(name, graph) {
  yield [name];
  // Номера концов не дублируют имена длиной до 65 536 символов.
  const nodes = new Map();
  for (const {node, attributes} of graph.nodeEntries()) {
    nodes.set(node, nodes.size);
    yield row(attributes, node);
  }
  for (const {edge, source, target, attributes} of graph.edgeEntries()) {
    yield row(attributes, edge, nodes.get(source), nodes.get(target));
  }
}

function* encode(rows, buffer = "") {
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
function* chunks(header, ir, analysis, inputs) {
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

const object = item => item !== null && typeof item === "object" && !Array.isArray(item);
const count = n => Number.isSafeInteger(n) && n >= 0;
const string = s => typeof s === "string";

function unpack(row, index = 0) {
  requireValid(row.length === index + 1 || row.length === index + 2);
  const value = row[index], absent = row[index + 1] ?? [];
  requireValid(object(value) && Array.isArray(absent));
  for (const key of absent) {
    requireValid(string(key) && !Object.hasOwn(value, key));
    Object.defineProperty(value, key, {value:undefined, enumerable:true, writable:true, configurable:true});
  }
  return value;
}

async function section(stream, read) {
  const lines = createInterface({input:stream, crlfDelay:Infinity});
  const iterator = lines[Symbol.asyncIterator]();
  async function next() {
    const {done, value} = await iterator.next();
    requireValid(!done);
    const item = JSON.parse(value);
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

async function restore(next) {
  async function collection(name, append) {
    const header = await next();
    requireValid(header.length === 2 && header[0] === name && count(header[1]));
    for (let i = 0; i < header[1]; i++) append(await next());
  }
  async function dictionary(name, valid) {
    const result = Object.create(null);
    await collection(name, item => {
      const [key, value] = item;
      requireValid(item.length === 2 && string(key) && valid(value) && !Object.hasOwn(result, key));
      result[key] = value;
    });
    return Object.setPrototypeOf(result, Object.prototype);
  }
  const inputs = [], ir = {}, analysis = {metrics:{}};
  await collection("inputs", item => inputs.push(item));
  await verifyImports(inputs);
  for (const name of graphNames) {
    const header = await next(), metrics = header[1];
    requireValid(header.length === 2 && header[0] === name && object(metrics) && count(metrics.nodes) && count(metrics.edges));
    analysis.metrics[name] = metrics;
  }
  ir.operationAliases = await dictionary("operationAliases", string);
  analysis.metrics.protocols = await dictionary("protocols", object);
  for (const name of [...irLists, "analysis"]) {
    const list = [];
    await collection(name, item => {
      const value = unpack(item);
      if (name === "operations") requireValid(string(value.id) && Array.isArray(value.parameters) && Array.isArray(value.returns));
      else if (name === "types") requireValid(string(value.id) && string(value.kind));
      else if (name === "rules") requireValid(string(value.id) && string(value.kind) && string(value.owner) && Array.isArray(value.args));
      else if (name === "formalizationExceptions") requireValid(string(value.owner) && string(value.reason));
      else requireValid(string(value.code) && string(value.message) && ["error", "warning"].includes(value.severity));
      list.push(value);
    });
    if (name === "analysis") analysis.diagnostics = list;
    else ir[name] = list;
  }
  return {ir, analysis};
}

async function restoreGraph(next, name, metrics) {
  const header = await next();
  requireValid(header.length === 1 && header[0] === name);
  const graph = new MultiDirectedGraph(), nodes = [];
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
const prefix = root => magic + " " + sha(root) + " ";
const headerOf = (root, key) => prefix(root) + String(version).padStart(4, "0") + " " + key + "\n";
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;
const info = path => lstat(path, {bigint:true});

async function inspect(file, {root, entries, graphs, beforeCommit}) {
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
    const stream = (from, until) => handle.createReadStream({
      start:from, end:until - 1, autoClose:false, highWaterMark:512 * 1024,
    });
    const hash = createHash("sha256");
    for await (const chunk of stream(0, end)) hash.update(chunk);
    requireValid(hash.digest("hex") + "\n" === tail.toString("utf8", indexSize));
    const index = tail.toString("utf8", 0, indexSize);
    requireValid(/^\d{64}\n$/.test(index));
    const offsets = [start, ...index.match(/\d{16}/g).map(Number)];
    requireValid(offsets.at(-1) === end - indexSize && offsets.every((x, i) => !i || x > offsets[i - 1]));

    let result;
    if (entries) {
      if (header.toString() !== headerOf(root, await fingerprint(root, entries))) throw stale();
      result = await section(stream(start, offsets[1]), restore);
      for (const [i, name] of graphNames.entries()) {
        if (!graphs.includes(name)) continue;
        const owner = name === "structural" ? result.ir : result.analysis;
        owner[name] = await section(stream(offsets[i + 1], offsets[i + 2]),
          next => restoreGraph(next, name, result.analysis.metrics[name]));
      }
    }
    if (!entries) await beforeCommit?.();
    const current = await info(path);
    requireValid(sameFile(opened, current) && opened.ctimeNs === current.ctimeNs);
    if (!entries) await unlink(path);
    return result;
  } finally {
    await handle.close();
  }
}

export async function readPrepared(file, {root, entries, graphs = graphNames}) {
  return checked(() => {
    requireValid(Array.isArray(entries) && Array.isArray(graphs) && graphs.every(name => graphNames.includes(name)));
    return inspect(file, {root, entries, graphs});
  });
}

export async function clearPrepared(file, {root, beforeCommit}) {
  return checked(() => inspect(file, {root, beforeCommit}));
}

// Worker.terminate не запускает finally. Временный файл открывает родитель
// и держит дескриптор до остановки рабочего потока, в том числе при таймауте.
const tempPrefix = ".spec-contracts-" + process.pid + "-";
const write = promisify(writeFile), sync = promisify(fsync);

export function createTemporary(file) {
  const temp = join(dirname(pathOf(file)), tempPrefix + randomUUID() + ".tmp");
  let fd;
  try {
    fd = openSync(temp, "wx", 0o600);
    const {dev, ino} = fstatSync(fd, {bigint:true});
    return {file:temp, fd, dev, ino};
  } catch (error) {
    if (fd !== undefined) closeSync(fd);
    throw new InputError("Ошибка создания временного файла кеша — " + error.message, {cause:error});
  }
}

export async function discardTemporary(item, file) {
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

export async function writePrepared(file, {root, entries, fingerprint:key, ir, analysis, requestTemporary,
  onTemporary, beforeCommit}) {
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
        if (error.code === "EEXIST") throw occupied();
        throw error;
      }
    } finally {
      try { await discardTemporary(item, path); }
      finally { if (!requestTemporary) closeSync(item.fd); }
    }
  });
}
