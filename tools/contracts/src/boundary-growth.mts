import type { SourceLocation, SpecType } from './model.mjs';

export interface BoundaryGrowthPaths {
  visited: number;
  planned?: number;
  saturated?: true;
  incomplete?: true;
}

export interface BoundaryGrowthBranch {
  suffix: string;
  type: string;
  paths: BoundaryGrowthPaths;
}

interface GrowthSite {
  operation: string;
  parameter: string;
  path: string;
  type: string;
  kind: SpecType['kind'] | 'intrinsic';
  source?: SourceLocation;
}

export interface BoundaryGrowthSource extends GrowthSite {
  variants: number;
  paths: BoundaryGrowthPaths;
  branches: BoundaryGrowthBranch[];
}

export const boundaryCutReasons = ['capacity', 'estimated-capacity', 'depth', 'cycle'] as const;
export type BoundaryCutReason = typeof boundaryCutReasons[number];

export interface BoundaryGrowthCut extends GrowthSite {
  reason: BoundaryCutReason;
  depth: number;
  count?: number;
  limit?: number;
}

export interface BoundaryGrowth {
  capacity: number;
  depthLimit: number;
  parameterCount: number;
  limitedParameters: number;
  sourceCount: number;
  cutCounts: Record<BoundaryCutReason, number>;
  sources: BoundaryGrowthSource[];
  cuts: BoundaryGrowthCut[];
}

/** Порядок обхода разрешает равенство. Сохраняем только лучшие примеры. */
export class GrowthExamples<T> {
  readonly items: {score: number; value: T}[] = [];

  constructor(private readonly limit: number) {}

  accepts(score: number): boolean {
    return this.items.length < this.limit || score > this.items[this.items.length - 1].score;
  }

  add(score: number, value: T): T | undefined {
    let i = this.items.length;
    while (i > 0 && this.items[i - 1].score < score) i--;
    this.items.splice(i, 0, {score, value});
    if (this.items.length > this.limit) return this.items.pop()!.value;
  }
}

export function boundaryCutCounts(): BoundaryGrowth['cutCounts'] {
  return { capacity: 0, 'estimated-capacity': 0, depth: 0, cycle: 0 };
}

const cutLabels: Record<BoundaryCutReason, string> = {
  capacity: 'исчерпан запас путей параметра',
  'estimated-capacity': 'ветвь превышает запас путей по расчёту',
  depth: 'достигнут предел вложенности',
  cycle: 'повтор типа на пути',
};

export function* boundaryGrowthLines({ capacity, depthLimit, sourceCount, cutCounts, sources, cuts }: BoundaryGrowth): Iterable<string> {
  const cutCount = boundaryCutReasons.reduce((sum, reason) => sum + cutCounts[reason], 0);
  if (!sourceCount && !cutCount) return;
  yield 'Рост путей границ — ветвлений ' + sourceCount + ', остановок ' + cutCount +
    ', предел параметра ' + capacity + ', глубина ' + depthLimit;
  function site({operation, path, type, kind, source}: GrowthSite): string {
    const position = source ? ' ' + [source.file, source.line, source.column].join(':') : '';
    return operation + ' ' + path + ' (' + kind + ' ' + type + ')' + position;
  }
  for (const row of sources.slice(0, 3)) {
    const { visited, planned, saturated } = row.paths;
    const estimate = planned !== undefined ? ', по расчёту ' + (saturated ? 'более ' : '') + planned : '';
    yield '  ' + site(row) + ' — ветвей ' + row.variants + ', пройдено ' + visited + estimate;
  }
  for (const row of cuts.slice(0, 2)) {
    const count = row.count === undefined ? '' : ' (' + row.count + '/' + row.limit + ')';
    yield '  ' + site(row) + ' — ' + cutLabels[row.reason] + count;
  }
  if (sourceCount || cutCount > 2) yield '  Вклады ветвей и примеры остановок — --format json';
}
