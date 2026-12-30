const maxProjection = 256 * 1024 * 1024;
const batchSize = 256 * 1024;
const maxBatch = 8 * 1024 * 1024;
const maxDepth = 256;
// Любое нужное имя помещается сюда даже с шестью символами на каждый \u-escape.
const maxKey = 128;

type Role = "root" | "results" | "result" | "report" | "boundaries";
interface Container {
  opening: "{" | "[";
  role?: Role;
  expectsKey: boolean;
  key?: string;
}

function roleOf(parent: Container | undefined, opening: Container["opening"]): Role | undefined {
  if (!parent && opening === "{") return "root";
  if (parent?.role === "root" && parent.key === "results" && opening === "[") return "results";
  if (parent?.role === "results" && opening === "{") return "result";
  if (parent?.role === "result" && parent.key === "report" && opening === "{") return "report";
  if ((parent?.role === "root" || parent?.role === "report") && parent.key === "boundaries" && opening === "{") {
    return "boundaries";
  }
}

function invalid(): never {
  throw new SyntaxError("ожидается корректный JSON в UTF-8");
}

function parse(text: string): unknown {
  try { return JSON.parse(text); }
  catch { return invalid(); }
}

class DiscardedArray {
  depth = 0;
  length = 0;
  private parts: string[] = [];
  private hasPreviousBatch = false;

  append(text: string) {
    this.length += text.length;
    if (this.length > maxBatch) throw new RangeError("фрагмент исключённого массива превышает 8 миллионов символов");
    if (text) this.parts.push(text);
  }

  validate(text: string, final: boolean) {
    this.append(text);
    const values = parse("[" + this.parts.join("") + "]") as unknown[];
    if (values.length === 0 && (this.hasPreviousBatch || !final)) invalid();
    this.parts = [];
    this.length = 0;
    this.hasPreviousBatch = true;
  }
}

/** Проверяет весь JSON и сворачивает только подробности boundaries, которые сравнение не использует. */
class Projection {
  // Незавершённую строку обозначает отдельный токен из одной кавычки.
  private readonly tokens = /"[^"\\]*(?:\\[\s\S][^"\\]*)*"|[\[\]{}",]/g;
  private readonly stringEnd = /[^"\\]*(?:\\[\s\S][^"\\]*)*"/y;
  private readonly containers: Container[] = [];
  private readonly parts: string[] = [];
  private projectedBytes = 0;
  private discarded?: DiscardedArray;
  private inString = false;
  private escaped = false;
  private pendingKey?: string;

  private setKey(token: string | undefined) {
    const container = this.containers.at(-1)!;
    container.expectsKey = false;
    container.key = token !== undefined && token.length <= maxKey ? parse(token) as string : undefined;
  }

  private collectKey() {
    const container = this.containers.at(-1);
    return !!container?.role && container.expectsKey;
  }

  private unfinished(text: string, start: number) {
    if (this.pendingKey !== undefined) {
      this.pendingKey = this.pendingKey.length + text.length - start <= maxKey ? this.pendingKey + text.slice(start) : undefined;
    }
    let end = text.length;
    while (end > start && text[end - 1] === "\\") end--;
    this.escaped = (text.length - end) % 2 === 1;
  }

  append(text: string) {
    if (!text) return;
    const retained: string[] = [];
    let from = this.discarded ? -1 : 0, discardedFrom = 0;
    let cursor = 0;
    if (this.inString) {
      this.stringEnd.lastIndex = this.escaped ? 1 : 0;
      const end = this.stringEnd.exec(text);
      if (end) {
        cursor = this.stringEnd.lastIndex;
        if (!this.discarded && this.collectKey()) {
          const token = this.pendingKey !== undefined && this.pendingKey.length + cursor <= maxKey
            ? this.pendingKey + text.slice(0, cursor) : undefined;
          this.setKey(token);
        }
        this.pendingKey = undefined;
        this.inString = false;
      } else {
        const start = this.escaped ? 1 : 0;
        if (this.pendingKey !== undefined && start) this.pendingKey += text[0];
        this.unfinished(text, start);
        cursor = text.length;
      }
    }

    this.tokens.lastIndex = cursor;
    for (let match = this.tokens.exec(text); match; match = this.tokens.exec(text)) {
      const token = match[0];
      if (token[0] === '"') {
        const key = !this.discarded && this.collectKey();
        if (token === '"') {
          this.inString = true;
          this.pendingKey = key ? '"' : undefined;
          this.unfinished(text, match.index + 1);
          break;
        }
        if (key) this.setKey(token);
        continue;
      }

      if (this.discarded) {
        const array = this.discarded;
        if (array.depth === 0 && token === "]") {
          array.validate(text.slice(discardedFrom, match.index), true);
          this.discarded = undefined;
          from = match.index;
        } else if (token === "{" || token === "[") {
          if (this.containers.length + ++array.depth + 1 > maxDepth) throw new RangeError("слишком глубокая вложенность JSON");
        } else if (token === "}" || token === "]") {
          if (--array.depth < 0) invalid();
        } else if (array.depth === 0 && token === "," && array.length + match.index - discardedFrom >= batchSize) {
          array.validate(text.slice(discardedFrom, match.index), false);
          discardedFrom = match.index + 1;
        }
        continue;
      }

      const parent = this.containers.at(-1);
      if (token === "{" || token === "[") {
        if (this.containers.length >= maxDepth) throw new RangeError("слишком глубокая вложенность JSON");
        if (token === "[" && parent?.role === "boundaries" && (parent.key === "points" || parent.key === "missing")) {
          retained.push(text.slice(from, match.index + 1));
          from = -1;
          discardedFrom = match.index + 1;
          this.discarded = new DiscardedArray();
        } else this.containers.push({opening:token, role:roleOf(parent, token), expectsKey:token === "{"});
      } else if (token === "]" || token === "}") {
        if (parent?.opening !== (token === "]" ? "[" : "{")) invalid();
        this.containers.pop();
      } else if (parent?.opening === "{") {
        parent.expectsKey = true;
        parent.key = undefined;
      }
    }

    if (from === 0 && !retained.length) this.retain(text);
    else {
      if (from !== -1) retained.push(text.slice(from));
      if (retained.length) {
        // Короткий срез не должен удерживать большой исходный блок в памяти.
        this.retain(Buffer.from(retained.join(""), "utf8").toString("utf8"));
      }
    }
    this.discarded?.append(text.slice(discardedFrom));
  }

  private retain(text: string) {
    this.projectedBytes += Buffer.byteLength(text);
    if (this.projectedBytes > maxProjection) throw new RangeError("данные отчёта для сравнения превышают 256 МиБ");
    if (text) this.parts.push(text);
  }

  finish(): unknown {
    if (this.discarded || this.inString || this.containers.length) invalid();
    return parse(this.parts.join(""));
  }
}

export async function readComparisonJson(chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, size: number): Promise<unknown> {
  const projection = new Projection();
  const decoder = new TextDecoder("utf-8", {fatal:true});
  let read = 0;
  function decode(chunk?: Uint8Array) {
    try { return decoder.decode(chunk, {stream:chunk !== undefined}); }
    catch { return invalid(); }
  }
  for await (const chunk of chunks) {
    read += chunk.byteLength;
    if (read > size) throw new RangeError("размер файла изменился при чтении");
    projection.append(decode(chunk));
  }
  if (read !== size) throw new RangeError("размер файла изменился при чтении");
  projection.append(decode());
  return projection.finish();
}
