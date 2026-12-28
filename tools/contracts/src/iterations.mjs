import { conditionPaths } from './conditions.mjs';

export const repeating = options => options?.forEach !== undefined || options?.count > 1;
export const collectionExpr = value => typeof value === 'string' ? { path: value } : value;

// Имя места включает пространство имён. Ищем само объявление, а не
// первое вхождение слова result или arg (они могут входить и в имя).
export function sitePath(path, lookup) {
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

export function collectionSources(value, lookup) {
  const sources = new Set();
  for (const path of conditionPaths(collectionExpr(value))) {
    const match = sitePath(path, lookup);
    if (match) sources.add(match.site);
  }
  return sources;
}
