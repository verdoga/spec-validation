import { analyzeInputUsage, type InputOperationUsage, type InputParameterUsage, type InputPathUsage } from './input-usage.mjs';
import { validPath } from './expression-values.mjs';
import type { Operation, SourceLocation, Spec, SpecType } from './model.mjs';

const thresholds = Object.freeze({ parameters: 8, fields: 8, unionVariants: 12, enumMembers: 16, tupleItems: 8 });
const shapeKinds = ['fields', 'unionVariants', 'enumMembers', 'tupleItems'] as const;
type ShapeKind = typeof shapeKinds[number];
export type InputAnalysisScope = 'full' | 'connected' | 'local';

export type InputWidthSignal = { kind: 'parameters'; count: number; path: 'arg'; threshold: number } |
  { kind: ShapeKind; count: number; threshold: number; path: string; type: string; depth: number;
    source?: SourceLocation; pathTruncated?: true };
export type InputExcessSignal = { kind: 'parameters' | 'fields'; path: string; candidates: number; total: number } |
  { kind: 'wide-branch'; path: string; candidatePath: string; width: Exclude<InputWidthSignal, { kind: 'parameters' }> };

export interface InputWidthReport {
  status: 'evaluated';
  scope: InputAnalysisScope;
  thresholds: typeof thresholds;
  operations: number;
  parameters: number;
  wideOperations: number;
  potentialExcessOperations: number;
  potentialExcessSignals: number;
  directSignals: number;
  nestedSignals: number;
  byOperation: {
    operation: string;
    source?: SourceLocation;
    parameterCount: number;
    parameters: { name: string; type: string; directFields: number }[];
    width: InputWidthSignal[];
    potentialExcess: InputExcessSignal[];
  }[];
}

interface Edge {
  parent: string;
  child: string;
  suffix: string;
  selector?: string;
}
interface Width {
  type: SpecType;
  count: number;
  depth: number;
  via?: Edge;
}

const member = (name: string) => validPath(name) && !name.includes('.') ? '.' + name : '[' + JSON.stringify(name) + ']';
const lexical = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0;
const witnessDepth = 20;
const witnessLength = 512;

function sizes(type: SpecType) {
  return { fields: type.properties?.length ?? 0, unionVariants: type.variants?.length ?? 0,
    enumMembers: type.members?.length ?? 0, tupleItems: type.elements?.length ?? 0 };
}

function typeWidths(types: Map<string, SpecType>) {
  const parents = new Map<string, Edge[]>();
  const seeds = new Map(shapeKinds.map(kind => [kind, [] as Width[]]));
  for (const type of types.values()) {
    const counts = sizes(type);
    for (const kind of shapeKinds) if (counts[kind] >= thresholds[kind]) {
      seeds.get(kind)!.push({ type, count: counts[kind], depth: 0 });
    }
    function add(child: string, suffix: string, selector?: string) {
      if (!types.has(child) || child === type.id) return;
      const edge = { parent: type.id, child, suffix, selector };
      const previous = parents.get(child);
      if (previous) previous.push(edge);
      else parents.set(child, [edge]);
    }
    // Извлечённые свойства уже содержат поля предков и пересечений.
    for (const property of type.properties ?? []) {
      const suffix = member(property.name);
      add(property.type, suffix, suffix);
    }
    if (type.kind === 'Array') add(type.element, '[]', '.*');
    if (type.kind === 'Record') add(type.element, '[*]', '.*');
    if (type.kind === 'Tuple') type.elements.forEach((child, index) => add(child, '[' + index + ']', '.' + index));
    if (type.kind === 'Union') type.variants.forEach((child, index) => add(child, '::<variant ' + (index + 1) + '>'));
  }

  return new Map(shapeKinds.map(kind => {
    const found = new Map<string, Width>();
    const ranked = seeds.get(kind)!.sort((a, b) => b.count - a.count || lexical(a.type.id, b.type.id));
    let start = 0;
    // Обходим ширины по убыванию, начиная одновременно из всех типов с
    // равным числом вариантов. Тип посещаем один раз с максимальной
    // шириной и кратчайшим путём к одному из типов с таким значением.
    while (start < ranked.length) {
      const queue: string[] = [];
      const count = ranked[start].count;
      for (; ranked[start]?.count === count; start++) {
        const source = ranked[start];
        if (found.has(source.type.id)) continue;
        found.set(source.type.id, source);
        queue.push(source.type.id);
      }
      for (let i = 0; i < queue.length; i++) {
        const next = found.get(queue[i])!;
        for (const via of parents.get(queue[i]) ?? []) {
          if (found.has(via.parent)) continue;
          found.set(via.parent, { type: next.type, count, depth: next.depth + 1, via });
          queue.push(via.parent);
        }
      }
    }
    return [kind, found] as const;
  }));
}

function wideShape(kind: ShapeKind, width: Width, path: string, pathTruncated = false):
    Exclude<InputWidthSignal, { kind: 'parameters' }> {
  return { kind, path, count: width.count, threshold: thresholds[kind], type: width.type.id,
    depth: width.depth, source: width.type.source, ...(pathTruncated && { pathTruncated: true }) };
}

function narrow(kind: 'parameters' | 'fields', path: string, items: readonly (InputPathUsage | undefined)[], total: number):
    InputExcessSignal | undefined {
  if (total < thresholds[kind] || items.length !== total) return;
  let candidates = 0, used = 0;
  for (const item of items) {
    if (item?.status === 'candidate') candidates++;
    else if (item?.status === 'used' && item.evidence) used++;
    else return;
  }
  if (used && candidates * 4 >= total * 3) return { kind, path, candidates, total };
}

/** Структурная ширина и основания возможного упрощения входов. */
export function analyzeInputWidth(ir: Spec, { usage = analyzeInputUsage(ir), scope = 'full' }: {
  usage?: ReturnType<typeof analyzeInputUsage>; scope?: InputAnalysisScope;
} = {}): InputWidthReport {
  const types = new Map(ir.types.map(type => [type.id, type]));
  const usages = new Map(usage.operations.map(op => [op.operation, op]));
  const maxima = typeWidths(types);
  let parameters = 0, wideOperations = 0, potentialExcessOperations = 0, potentialExcessSignals = 0;
  let directSignals = 0, nestedSignals = 0;

  function analyzeOperation(operation: Operation, input?: InputOperationUsage) {
    const width: InputWidthSignal[] = [], potentialExcess: InputExcessSignal[] = [];
    const usageByName = new Map(input?.parameters.map(parameter => [parameter.name, parameter]));
    const parameterCount = operation.parameters.length;
    const rows: (InputPathUsage | undefined)[] = [];
    if (parameterCount >= thresholds.parameters) {
      width.push({ kind: 'parameters', path: 'arg', count: parameterCount, threshold: thresholds.parameters });
    }
    function parameterPaths(usage: InputParameterUsage | undefined, root: string) {
      return new Map(usage?.truncated ? [] : usage?.paths
        .filter(item => item.path === root || item.depth > 0).map(item => [item.path, item]));
    }
    const inputs = operation.parameters.map(parameter => {
      const type = types.get(parameter.type);
      const root = 'arg' + member(parameter.name);
      const report = usageByName.get(parameter.name);
      const paths = parameterPaths(report, root);
      const rootUsage = paths.get(root);
      rows.push(rootUsage);
      const directFields = type?.properties?.length ?? 0;
      if (type) {
        const counts = sizes(type);
        for (const kind of shapeKinds) {
          const count = counts[kind];
          if (count >= thresholds[kind]) width.push(wideShape(kind, { type, count, depth: 0 }, root));
        }
        if (directFields >= thresholds.fields && rootUsage?.status === 'used' && rootUsage.evidence) {
          const direct = narrow('fields', root, type.properties!.map(field => paths.get(root + member(field.name))), directFields);
          if (direct) potentialExcess.push(direct);
        }
      }
      for (const [kind, found] of maxima) {
        const largest = found.get(parameter.type);
        if (!largest?.via) continue;
        let path = root, selector: string | undefined = root, candidatePath: string | undefined;
        let cursor: Width = largest;
        for (let depth = 0; cursor.via && depth < witnessDepth; depth++) {
          const { suffix, selector: segment, child } = cursor.via;
          if (path.length + suffix.length > witnessLength) break;
          path += suffix;
          if (selector !== undefined) selector = segment === undefined ? undefined : selector + segment;
          if (selector !== undefined && paths.get(selector)?.status === 'candidate') candidatePath ??= selector;
          cursor = found.get(child)!;
        }
        const signal = wideShape(kind, largest, cursor.via ? path + '…' : path, !!cursor.via);
        width.push(signal);
        if (candidatePath && rootUsage?.status === 'used' && rootUsage.evidence) {
          potentialExcess.push({ kind: 'wide-branch', path: signal.path, candidatePath, width: signal });
        }
      }
      return { name: parameter.name, type: parameter.type, directFields };
    });
    const excessParameters = narrow('parameters', 'arg', rows, parameterCount);
    if (excessParameters) potentialExcess.push(excessParameters);
    if (width.length) wideOperations++;
    if (potentialExcess.length) potentialExcessOperations++;
    potentialExcessSignals += potentialExcess.length;
    for (const signal of width) {
      if (signal.kind !== 'parameters' && signal.depth) nestedSignals++;
      else directSignals++;
    }
    parameters += parameterCount;
    return { operation: operation.id, source: operation.source, parameterCount, parameters: inputs, width, potentialExcess };
  }

  const byOperation = ir.operations.map(op => analyzeOperation(op, usages.get(op.id)));
  return { status: 'evaluated', scope, thresholds, operations: byOperation.length, parameters,
    wideOperations, potentialExcessOperations, potentialExcessSignals, directSignals, nestedSignals, byOperation };
}

const labels: Record<InputWidthSignal['kind'], string> = { parameters: 'параметров', fields: 'полей',
  unionVariants: 'вариантов объединения', enumMembers: 'членов перечисления', tupleItems: 'элементов кортежа' };
const scopes: Record<InputAnalysisScope, string> = { full: 'полная область', connected: 'связанная область', local: 'локальная область' };

export function* inputWidthLines(data: InputWidthReport, usage: Pick<ReturnType<typeof analyzeInputUsage>, 'status'>) {
  yield 'Входные контракты (' + scopes[data.scope] + ') — операций ' + data.operations + ', параметров ' + data.parameters +
    ', широких операций ' + data.wideOperations + ', кандидатов на упрощение ' + data.potentialExcessOperations +
    ', оснований в сигнатурах ' + data.directSignals + ', во вложенных типах ' + data.nestedSignals +
    (usage.status === 'partial' ? ', сведения об обращениях сокращены' : '');
  const nested = new Set<string>();
  const widthLimit = 5, excessLimit = 3;
  let widths = 0, candidates = 0;
  for (const row of data.byOperation) {
    for (const signal of row.width) {
      if (widths === widthLimit) break;
      if (signal.kind !== 'parameters' && signal.depth) {
        const key = signal.kind + '/' + signal.type;
        if (nested.has(key)) continue;
        nested.add(key);
      }
      widths++;
      yield '  Широкий вход ' + row.operation + ' ' + signal.path + ' — ' + signal.count + ' ' + labels[signal.kind] +
        ' (порог ' + signal.threshold + ')' + (signal.kind !== 'parameters' && signal.depth ? ', тип ' + signal.type : '');
    }
    for (const signal of row.potentialExcess) {
      if (candidates === excessLimit) break;
      candidates++;
      yield '  Кандидат на упрощение ' + row.operation + ' ' + signal.path + ' — ' + (signal.kind === 'wide-branch'
        ? 'нет формальных обращений к ветви ' + signal.candidatePath
        : signal.candidates + ' из ' + signal.total + ' без формальных обращений');
    }
    if (widths === widthLimit && candidates === excessLimit) break;
  }
  if (data.directSignals + data.nestedSignals > widths || data.potentialExcessSignals > candidates) {
    yield '  Все основания входных контрактов — --format json';
  }
}
