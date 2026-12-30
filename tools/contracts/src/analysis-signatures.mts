import { maxLimits } from './compute-limits.mjs';
import { conditionDag } from './condition-dag.mjs';
import type { Rule } from './model.mjs';

// Служебные массивы и объекты не считаются узлами DSL. У define на два
// подвыражения приходится до 64 имён параметров, не считая самого описания.
const maxNodes = 40 * maxLimits['condition-nodes'] + 256;
const maxDepth = 3 * maxLimits['condition-depth'] + 8;
const skip = (value: unknown) => value === undefined || typeof value === 'function' || typeof value === 'symbol';
type Scalar = string | number | boolean | null;
interface Shape { id: number; size: number; height: number }

/** Строки сравниваются по значениям, контейнеры по упорядоченным идентификаторам дочерних значений. */
export function valueSignatures() {
  const scalars = new Map<Scalar, number>(), shapes = new Map<string, number>();
  let next = 1;
  return function signature(value: unknown, expected?: number): number | undefined {
    // Обычное поддерево учитывается по развёрнутому размеру. Корень
    // помеченного фрагмента занимает один слот в окружении, его поля
    // и рёбра оплачиваются при первом посещении в этом сравнении.
    const cache = new WeakMap<object, Shape | undefined>();
    let left = maxNodes;
    function scalar(value: Scalar): Shape | undefined {
      let id = scalars.get(value);
      if (id === undefined && expected === undefined) scalars.set(value, id = next++);
      if (id !== undefined) return { id, size: 1, height: 0 };
    }
    function visit(value: unknown, depth: number): Shape | undefined {
      if (left < 1 || depth > maxDepth) return;
      if (value === null || skip(value)) { left--; return scalar(null); }
      if (typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') {
        left--;
        return scalar(typeof value === 'number' && !Number.isFinite(value) ? null : value);
      }
      if (typeof value !== 'object') return;
      if (cache.has(value)) {
        const known = cache.get(value);
        if (!known || known.size > left || depth + known.height > maxDepth) return;
        left -= known.size;
        return known;
      }
      cache.set(value, undefined); // Обратная ссылка не является JSON-декларацией.
      const parts: number[] = [];
      left--;
      let size = 1, height = 0;
      function append(field: unknown) {
        const item = visit(field, depth + 1);
        if (!item) return false;
        size += item.size;
        height = Math.max(height, item.height + 1);
        parts.push(item.id);
        return true;
      }
      const array = Array.isArray(value);
      if (array) {
        if (value.length > left) return;
        for (let i = 0; i < value.length; i++) {
          const member = Object.getOwnPropertyDescriptor(value, i);
          if (member && !Object.hasOwn(member, 'value') || !append(member?.value)) return;
        }
      } else {
        const proto = Object.getPrototypeOf(value);
        if (proto !== Object.prototype && proto !== null) return;
        for (const key in value) {
          const member = Object.getOwnPropertyDescriptor(value, key);
          if (!member) continue;
          if (!Object.hasOwn(member, 'value') || --left < 0) return;
          size++;
          const field: unknown = member.value;
          if (skip(field)) continue;
          if (!append(key) || !append(field)) return;
        }
      }
      const key = (array ? '[' : '{') + parts.join(',');
      let id = shapes.get(key);
      if (id === undefined && expected === undefined) shapes.set(key, id = next++);
      if (id === undefined) return;
      const shape = { id, size: conditionDag(value) ? 1 : size, height };
      cache.set(value, shape);
      return shape;
    }
    const id = visit(value, 0)?.id;
    return expected === undefined || id === expected ? id : undefined;
  };
}

export function ruleSignatures() {
  const signature = valueSignatures();
  return (rule: Rule, expected?: number) => signature([rule.owner, rule.kind, rule.args], expected);
}
