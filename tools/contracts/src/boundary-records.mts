import { deserialize, serialize } from 'node:v8';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { boundaryInputs, type BoundaryInput } from './boundary-types.mjs';
import type { BoundaryPoint, BoundaryReport } from './boundaries.mjs';
import { exactOps, isNumeric, parseInteger, type Numeric } from './exact.mjs';

type Unsupported = BoundaryReport['unsupported'][number];
type Row = BoundaryPoint | Unsupported;
type Range = [start: number, end: number];
type Match = 'points' | 'missing' | 'uncovered' | 'covered' | 'unsupported';

interface Block {
  start: number;
  length: number;
  missing: number;
  covered: number;
  bytes: Uint8Array<ArrayBuffer>;
}

interface Archive {
  blocks: Block[];
  length: number;
  operations: Map<string, Range[]>;
}

interface View {
  archive: Archive;
  match: Match;
}

export interface BoundaryArchives {
  points?: Archive;
  missing?: number;
  unsupported?: Archive;
}

const buffered = 8192, blockSize = 2048;
const views = new WeakMap<object, View>();

function restoreNumber(value: object): Numeric {
  const exact = value as Exclude<Numeric, number>;
  const restored = exact.$integer !== undefined ? parseInteger(exact.$integer) :
    exactOps.rational.run([exact.$rational!.join('/')], { spend: () => true });
  if (!isNumeric(restored)) throw new TypeError('Недопустимое точное число в архиве граничных значений');
  return restored;
}

function read(block: Block, restore = true): Row[] {
  const { rows, inputs } = deserialize(inflateRawSync(block.bytes)) as {
    rows: Row[];
    inputs?: [number, BoundaryInput[]][];
  };
  if (!restore) return rows;
  for (const row of rows) {
    if (typeof row.threshold === 'object') row.threshold = restoreNumber(row.threshold);
    if (row.value && typeof row.value === 'object') row.value = restoreNumber(row.value);
  }
  for (const [index, sources] of inputs ?? []) boundaryInputs.set(rows[index] as BoundaryPoint, sources);
  return rows;
}

function blockIndex(blocks: Block[], index: number) {
  let low = 0, high = blocks.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const { start, length } = blocks[middle];
    if (index >= start + length) low = middle + 1;
    else high = middle;
  }
  return low;
}

function missing(row: Row): row is BoundaryPoint {
  return 'available' in row && row.available && !row.evidence.length;
}

function covered(row: Row): row is BoundaryPoint {
  return 'available' in row && row.available && !!row.evidence.length;
}

function* rows({ archive, match }: View, start = 0, end = archive.length, restore = true): IterableIterator<Row | string> {
  for (let i = blockIndex(archive.blocks, start); i < archive.blocks.length; i++) {
    const block = archive.blocks[i];
    if (block.start >= end) break;
    if ((match === 'missing' || match === 'uncovered') && !block.missing || match === 'covered' && !block.covered) continue;
    const values = read(block, restore && match !== 'missing');
    for (let pos = Math.max(0, start - block.start); pos < Math.min(values.length, end - block.start); pos++) {
      const row = values[pos];
      if (match === 'missing') {
        if (missing(row)) yield row.id;
      } else if (match === 'uncovered' ? missing(row) : match !== 'covered' || covered(row)) yield row;
    }
  }
}

// Настоящая цель-массив сохраняет Array.isArray и читающие методы Array.
// Данные записи принадлежат текущему блоку, индексация удерживает один блок.
function asArray<T>(archive: Archive, match: Match, length = archive.length): T[] {
  const view = { archive, match };
  const offsets: number[] = [];
  if (match === 'missing') {
    let offset = 0;
    for (const block of archive.blocks) {
      offsets.push(offset);
      offset += block.missing;
    }
  }
  let cached = -1, items: (Row | string)[] = [];
  function item(index: number) {
    let block = blockIndex(archive.blocks, index);
    if (match === 'missing') {
      let low = 0, high = offsets.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (index >= offsets[middle] + archive.blocks[middle].missing) low = middle + 1;
        else high = middle;
      }
      block = low;
    }
    if (cached !== block) {
      items = read(archive.blocks[block], match !== 'missing');
      if (match === 'missing') items = (items as Row[]).filter(missing).map(point => point.id);
      cached = block;
    }
    return items[index - (match === 'missing' ? offsets[block] : archive.blocks[block].start)];
  }

  const indexOf = (key: string | symbol) => {
    if (typeof key !== 'string' || key === '') return;
    const index = Number(key);
    if (Number.isInteger(index) && index >= 0 && index < length && String(index) === key) return index;
  };
  const result = new Proxy([] as T[], {
    get(target, key, receiver) {
      if (key === 'length') return length;
      if (key === Symbol.iterator) return () => rows(view);
      const index = indexOf(key);
      return index === undefined ? Reflect.get(target, key, receiver) : item(index);
    },
    has(target, key) {
      return indexOf(key) !== undefined || Reflect.has(target, key);
    },
    getOwnPropertyDescriptor(target, key) {
      if (key === 'length') return { ...Reflect.getOwnPropertyDescriptor(target, key), value: length };
      const index = indexOf(key);
      return index === undefined ? undefined : { value: item(index), enumerable: true, configurable: true };
    },
    ownKeys() {
      const keys = Array.from({ length }, (_, index) => String(index));
      keys.push('length');
      return keys;
    },
    set: () => false,
    defineProperty: () => false,
    deleteProperty: () => false,
    setPrototypeOf: () => false,
    preventExtensions: () => false,
  });
  views.set(result, view);
  return result;
}

export class BoundaryRecords<T extends Row> {
  #buffer: T[] = [];
  #archive: Archive = { blocks: [], length: 0, operations: new Map() };
  #length = 0;
  #operation?: string;
  #range?: Range;
  #pointSeries: boolean;

  constructor(pointSeries = false) {
    this.#pointSeries = pointSeries;
  }

  get length() { return this.#length; }

  push(row: T) {
    if (this.#pointSeries) {
      const { operation } = row;
      if (this.#operation !== operation) {
        const ranges = this.#archive.operations.get(operation) ?? [];
        this.#range = [this.#length, this.#length];
        ranges.push(this.#range);
        this.#archive.operations.set(operation, ranges);
        this.#operation = operation;
      }
      this.#range![1]++;
    }
    this.#length++;
    this.#buffer.push(row);
    if (this.#buffer.length === (this.#archive.blocks.length ? blockSize : buffered + 1)) this.#flush();
  }

  #flush() {
    for (let start = 0; start < this.#buffer.length; start += blockSize) {
      const rows = this.#buffer.slice(start, start + blockSize);
      const inputs: [number, BoundaryInput[]][] = [];
      let absent = 0, present = 0;
      if (this.#pointSeries) for (const [index, row] of rows.entries()) {
        if (missing(row)) absent++;
        else if (covered(row)) present++;
        const sources = boundaryInputs.get(row as BoundaryPoint);
        if (sources) inputs.push([index, sources]);
      }
      const encoded = serialize({ rows, ...(inputs.length && { inputs }) });
      const bytes = new Uint8Array(deflateRawSync(encoded, { level: 1 }));
      this.#archive.blocks.push({ start: this.#archive.length, length: rows.length, missing: absent, covered: present, bytes });
      this.#archive.length += rows.length;
    }
    this.#buffer = [];
  }

  finish(): T[] {
    if (!this.#archive.blocks.length) return this.#buffer;
    this.#flush();
    return asArray<T>(this.#archive, this.#pointSeries ? 'points' : 'unsupported');
  }
}

export function missingBoundaries(points: BoundaryPoint[], length: number): string[] {
  if (!length) return [];
  const view = views.get(points);
  return view ? asArray<string>(view.archive, 'missing', length) : points.filter(missing).map(point => point.id);
}

export function* boundaryPointsByEvidence(points: readonly BoundaryPoint[], hasEvidence: boolean): IterableIterator<BoundaryPoint> {
  const view = views.get(points);
  if (view) yield* rows({ archive: view.archive, match: hasEvidence ? 'covered' : 'uncovered' }) as Iterable<BoundaryPoint>;
  else for (const point of points) if (point.available && !!point.evidence.length === hasEvidence) yield point;
}

export function* boundaryPointsForOperation<T extends { operation: string }>(
    points: readonly T[] | undefined, operation: string): IterableIterator<T> {
  if (!points) return;
  const view = views.get(points);
  if (!view) {
    for (const point of points) if (point.operation === operation) yield point;
    return;
  }
  for (const [start, end] of view.archive.operations.get(operation) ?? []) {
    yield* rows(view, start, end) as Iterable<T>;
  }
}

export function compactBoundaryArray(value: object): Iterable<unknown> | undefined {
  const view = views.get(value);
  return view && rows(view, 0, view.archive.length, false);
}

// Proxy нельзя передать через structured clone. Передаём блоки отдельно,
// а массивы восстанавливаем после обработки прочей типовой метаинформации.
export function transferBoundaryRecords(report: BoundaryReport | undefined) {
  if (!report) return;
  const points = views.get(report.points)?.archive, unsupported = views.get(report.unsupported)?.archive;
  if (!points && !unsupported) return;
  const compactMissing = views.has(report.missing);
  const archives: BoundaryArchives = { points, unsupported, ...(compactMissing && { missing: report.missing.length }) };
  return {
    report: { ...report, points: points ? [] : report.points, unsupported: unsupported ? [] : report.unsupported,
      missing: compactMissing ? [] : report.missing },
    archives,
    buffers: [points, unsupported].flatMap(archive => archive?.blocks.map(block => block.bytes.buffer) ?? []),
  };
}

export function restoreBoundaryRecords(report: BoundaryReport, { points, missing, unsupported }: BoundaryArchives) {
  if (points) {
    report.points = asArray<BoundaryPoint>(points, 'points');
    if (missing !== undefined) report.missing = asArray<string>(points, 'missing', missing);
  }
  if (unsupported) report.unsupported = asArray<Unsupported>(unsupported, 'unsupported');
}
