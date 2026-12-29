import { conditionPaths } from './conditions.mjs';
import { validPath } from './expression-values.mjs';
import type { CallOutcome } from './call-outcomes.mjs';

export interface CallOptions {
  forEach?: unknown;
  count?: number;
  parameter?: string;
  after?: string;
  on?: CallOutcome;
  always?: boolean;
  when?: unknown;
  stopOn?: string | string[];
  sequence?: string;
  key?: string;
  pauseOn?: string;
  observed?: string;
}
type SiteLookup = (site: string) => unknown;

export const repeating = (options?: CallOptions) =>
  options?.forEach !== undefined || options?.sequence !== undefined || (options?.count ?? 0) > 1;
export function stopOutcomes(options?: CallOptions): readonly string[] {
  const stop = options?.stopOn;
  return stop === undefined ? [] : Array.isArray(stop) ? stop : [stop];
}
export const collectionExpr = <T,>(value: T) => typeof value === 'string' ? { path: value } : value;

// Имя места включает пространство имён. Ищем само объявление, а не
// первое вхождение слова result или arg (они могут входить и в имя).
export function sitePath(path: string, lookup: SiteLookup) {
  const root = path.split('.', 1)[0];
  if (root !== 'steps' && root !== 'history') return;
  const start = root.length + 1;
  for (let end = path.indexOf('.', start); ; end = path.indexOf('.', end + 1)) {
    const site = path.slice(start, end === -1 ? undefined : end);
    if (lookup(site)) {
      return { root, site, parts: end === -1 ? [] : path.slice(end + 1).split('.') };
    }
    if (end === -1) return;
  }
}

type SequencePath = { fields: string[] } & (
  { parameter: string; name?: never } | { name: string; parameter?: never }
);

export function sequencePath(path: unknown, lookup: SiteLookup): SequencePath | undefined {
  if (!validPath(path)) return;
  if (path.startsWith('arg.')) {
    const [, parameter, ...fields] = path.split('.');
    return { parameter, fields };
  }
  const step = sitePath(path, lookup);
  if (step?.root === 'steps' && step.parts[0] === 'result') {
    return { name: step.site, fields: step.parts.slice(1) };
  }
}

export function collectionSources(value: unknown, lookup: SiteLookup) {
  const sources = new Set<string>();
  for (const path of conditionPaths(collectionExpr(value))) {
    const match = sitePath(path, lookup);
    if (match) sources.add(match.site);
  }
  return sources;
}
