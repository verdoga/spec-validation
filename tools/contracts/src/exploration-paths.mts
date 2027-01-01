import type { Constraints, Operation, SpecType } from './model.mjs';

const literal = (name: string) => /^(?:true|false|null|-?\d+(?:\.\d+)?|"(?:[^"\\]|\\.)*")$/.test(name);
const numeric = /^(?:u?int\d+|float\d*|decimal\d*|numeric|integer|safeint)$/;
const dates = new Map([
  ['plainDate', '2000-01-01'], ['plainTime', '12:00:00'],
  ['utcDateTime', '2000-01-01T12:00:00Z'], ['offsetDateTime', '2000-01-01T12:00:00+01:00'],
]);
export { literal, numeric, dates };

export function sampleTypes(types: Map<string, SpecType>) {
  return (original: string, bounds?: Constraints[]) => {
    let name = original, def = types.get(name);
    const visited = new Set<SpecType>();
    while (def?.kind === 'Scalar' && !numeric.test(name) && def.base && !visited.has(def)) {
      visited.add(def);
      bounds?.push(def);
      name = def.base;
      def = types.get(name);
    }
    if (def) bounds?.push(def);
    return { name, def };
  };
}

export const sampleAccess = { value: 1, size: 2, position: 4 } as const;

interface Step {
  plan: Plan;
  spent: number;
}

interface Edges {
  steps: Map<string, Step[]>;
  width: number;
}

interface Visits {
  query: number;
  start: number;
  left: number;
  offsets?: Map<number, number>;
}

interface Plan {
  cost: number;
  access: number;
  item?: Plan;
  concrete?: Edges;
  schema?: Edges;
  variants?: Step[];
  visits?: Visits;
}

// Граф путей общий для вхождений одного типа на данной глубине. Стоимость
// ниже или равна фактическому числу посещений: позиции массива зависят от
// подсказок, поэтому для оценки следующих полей их обход не учитывается.
export function samplePaths(resolve: ReturnType<typeof sampleTypes>, depth: number, work: number, maxIndex: number) {
  const levels = Array.from({ length: depth + 1 }, () => new Map<string, Plan>());
  const tooDeep: Plan = { cost: 1, access: 0 };
  let queryCount = 0;
  function edge(edges: Edges, suffix: string, step: Step) {
    const steps = edges.steps.get(suffix);
    if (steps) steps.push(step);
    else edges.steps.set(suffix, [step]);
    edges.width = Math.max(edges.width, suffix.length);
  }
  function planFor(type: string, level: number): Plan {
    const cache = levels[level];
    if (!cache) return tooDeep;
    const known = cache.get(type);
    if (known) return known;
    const { def, name } = resolve(type);
    const plan: Plan = { cost: 1, access: sampleAccess.value };
    cache.set(type, plan);
    if (name === 'string') plan.access |= sampleAccess.size;
    if (!def || literal(name) || numeric.test(name) || name === 'boolean' || name === 'unknown' ||
        dates.has(name) || name === 'string') return plan;
    if (def.kind === 'Array') {
      plan.access |= sampleAccess.size | sampleAccess.position;
      plan.item = planFor(def.element, level + 1);
    } else if (def.kind === 'Model' || def.kind === 'Tuple' || def.kind === 'Union') {
      const concrete: Edges = { steps: new Map(), width: 0 };
      const schema: Edges = def.kind === 'Model' ? concrete : { steps: new Map(), width: 0 };
      plan.concrete = concrete;
      plan.schema = schema;
      function link(type: string, actual: string, bound: string) {
        const child = planFor(type, level + 1), step = { plan: child, spent: plan.cost };
        if (actual === '') (plan.variants ??= []).push(step);
        else edge(concrete, actual, step);
        if (schema !== concrete) edge(schema, bound, step);
        plan.cost += child.cost;
      }
      if (def.kind === 'Model') for (const field of def.properties ?? []) {
        if (plan.cost >= work) break;
        link(field.type, '.' + field.name, '.' + field.name);
      }
      else if (def.kind === 'Tuple') for (const [i, type] of def.elements.entries()) {
        if (plan.cost >= work) break;
        link(type, '.' + i, '[' + i + ']');
      }
      else for (const type of def.variants) {
        if (plan.cost >= work) break;
        link(type, '', '<' + type + '>');
      }
    }
    return plan;
  }

  return (operation: Operation) => {
    const roots: Edges = { steps: new Map(), width: 0 };
    let spent = 0;
    for (const field of operation.parameters) {
      if (spent >= work) break;
      const plan = planFor(field.type, 0);
      edge(roots, 'arg.' + field.name, { plan, spent });
      spent += plan.cost;
    }
    for (const type of operation.returns) {
      if (spent >= work) break;
      const plan = planFor(type, 0);
      edge(roots, 'result', { plan, spent });
      spent += plan.cost;
    }
    let previous: string | undefined, access = 0;
    return (path: string) => {
      if (path === previous) return access;
      previous = path;
      access = 0;
      let query = ++queryCount;
      // Общий подграф повторно раскрываем только с большим запасом работы.
      // Для обычного пути достаточно одной позиции в узле и номера обхода.
      function alreadyVisited(plan: Plan, start: number, left: number) {
        const seen = plan.visits;
        if (!seen) {
          plan.visits = { query, start, left };
        } else if (seen.query !== query) {
          seen.query = query;
          seen.start = start;
          seen.left = left;
          seen.offsets?.clear();
        } else if (seen.start === start) {
          if (seen.left >= left) return true;
          seen.left = left;
        } else {
          const offsets = seen.offsets ??= new Map();
          if ((offsets.get(start) ?? 0) >= left) return true;
          offsets.set(start, left);
        }
        return false;
      }
      function follow(edges: Edges, start: number, left: number, schema: boolean) {
        const end = Math.min(path.length, start + edges.width);
        for (let next = start + 1; next <= end; next++) {
          if (next !== path.length && path[next] !== '.' && path[next] !== '[' && path[next] !== '<') continue;
          for (const step of edges.steps.get(path.slice(start, next)) ?? []) {
            if (left > step.spent) visit(step.plan, next, left - step.spent, schema);
          }
        }
      }
      function visit(plan: Plan, start: number, left: number, schema: boolean) {
        if (!plan.access) return;
        if (start === path.length) access |= schema ? plan.access & ~sampleAccess.position : plan.access;
        if (left <= 1) return;
        const edges = schema ? plan.schema : plan.concrete;
        const variants = schema ? undefined : plan.variants;
        if (!(variants || start < path.length && (plan.item || edges?.width))) return;
        if (alreadyVisited(plan, start, left)) return;
        if (plan.item && start < path.length) {
          if (schema) {
            if (path.startsWith('[]', start)) visit(plan.item, start + 2, left - 1, schema);
          } else if (path[start] === '.') {
            let end = start + 1;
            while (end < path.length && path[end] >= '0' && path[end] <= '9') end++;
            const index = path.slice(start + 1, end);
            if (index && (index === '0' || index[0] !== '0') && Number(index) <= maxIndex) {
              visit(plan.item, end, left - 1, schema);
            }
          }
        }
        if (edges && start < path.length) follow(edges, start, left, schema);
        for (const step of variants ?? []) {
          if (left > step.spent) visit(step.plan, start, left - step.spent, schema);
        }
      }
      follow(roots, 0, work, false);
      query = ++queryCount;
      follow(roots, 0, work, true);
      return access;
    };
  };
}
