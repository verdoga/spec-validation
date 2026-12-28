import { evaluateCondition } from './conditions.mjs';
import { arrayType } from './trace-types.mjs';
import { explicitType } from './fixture-values.mjs';

const success = () => ({ hits: new Set() });
const unknown = (path, rule, detail = 'Недостаточно данных для инварианта') =>
  ({ code: 'CONDITION_UNKNOWN', message: path + ' — ' + detail, rule });
const failure = (path, rule) => ({ code: 'INVARIANT_FAILED',
  message: path + ' — нарушен инвариант' + (rule ? ' ' + rule.id : ' во всех вариантах'), rule });

// Обход по ссылкам в обратную сторону находит в том числе рекурсивные типы.
// Для типа без применимых инвариантов не требуем фикстуру результата.
function affected(types, rules, subtypes = false) {
  const relevant = new Set(rules.map(r => r.subject.model ?? r.subject.type));
  const parents = new Map();
  for (const t of types.values()) {
    if (subtypes && t.kind === 'Model' && t.base) {
      if (!parents.has(t.id)) parents.set(t.id, []);
      parents.get(t.id).push(t.base);
    }
    for (const child of [t.base, ...t.intersections ?? [], t.element, ...t.elements ?? [], ...t.variants ?? [],
      ...t.properties?.map(p => p.type) ?? []]) {
      if (!child) continue;
      if (!parents.has(child)) parents.set(child, []);
      parents.get(child).push(t.id);
    }
  }
  for (const type of relevant) for (const parent of parents.get(type) ?? []) relevant.add(parent);
  return type => {
    while (type && !relevant.has(type) && !types.has(type)) type = arrayType(type);
    return relevant.has(type);
  };
}

function unionResult(branches, path) {
  if (branches.length === 1) return branches[0];
  const invalid = branches.find(x => x.code === 'INVALID_CONDITION');
  if (invalid) return invalid;
  if (branches.length && branches.every(x => x.code === 'INVARIANT_FAILED')) {
    const first = branches[0].rule;
    return failure(path, branches.every(x => x.rule === first) ? first : undefined);
  }
  if (!branches.length || branches.some(x => x.code)) {
    return unknown(path, undefined, 'Инварианты вариантов объединения не дают однозначного ответа');
  }
  // При совпадающих формах свидетельство есть только для общих правил.
  const hits = new Set([...branches[0].hits].filter(id => branches.every(x => x.hits.has(id))));
  return { hits };
}

export function invariantIndex(ir, index) {
  const rules = ir.rules.filter(r => r.kind === 'invariant' && r.subject);
  if (!rules.length) return null;
  const { types } = index;
  const relevant = affected(types, rules);
  const possible = affected(types, rules, true);
  const own = new Map(), inherited = new Map(), parameters = new Map();
  for (const rule of rules) {
    const id = rule.subject.model ?? rule.subject.type;
    if (!own.has(id)) own.set(id, []);
    own.get(id).push(rule);
    if (rule.subject.name !== undefined) {
      if (!parameters.has(id)) parameters.set(id, new Map());
      const byName = parameters.get(id);
      if (!byName.has(rule.subject.name)) byName.set(rule.subject.name, []);
      byName.get(rule.subject.name).push(rule);
    }
  }
  // База и операнды пересечения описывают то же значение. Сохраняем
  // общие части графа правил по ссылке, сворачиваем звенья без правил
  // и развилок. Глубина такого графа не расходует глубину фикстуры.
  function prepare(type) {
    const stack = [];
    function enter(id) {
      const t = types.get(id);
      const sources = t?.base ? [t.base] : t?.intersections ?? [];
      const node = { rules: own.get(id), next: [] };
      inherited.set(id, node);
      stack.push({ id, node, sources, position: 0 });
    }
    enter(type);
    while (stack.length) {
      const frame = stack.at(-1), { id, node, sources } = frame;
      if (frame.position < sources.length) {
        const source = sources[frame.position++];
        if (!inherited.has(source)) enter(source);
        continue;
      }
      stack.pop();
      node.next = [...new Set(sources.map(key => inherited.get(key)).filter(Boolean))];
      if (!node.rules && node.next.length <= 1) inherited.set(id, node.next[0]);
    }
  }
  function* applicable(type) {
    if (!inherited.has(type)) prepare(type);
    const root = inherited.get(type);
    if (!root) return;
    const pending = new Set([root]);
    for (const node of pending) {
      if (node.rules) yield* node.rules;
      for (const source of node.next) pending.add(source);
    }
  }
  return { relevant, possible, parameters, applicable };
}

export function valueInvariants(ir, index, stop, hit, catalog = invariantIndex(ir, index), change) {
  if (!catalog) return () => {};
  const { types, variants, assignable } = index;
  const { relevant, possible, parameters, applicable } = catalog;

  function evaluate(rule, self, type, path) {
    if (change?.rule === rule) rule = change.replacement;
    if (self === undefined) return unknown(path, rule);
    let ok;
    try {
      ok = evaluateCondition(rule.args[0], { self, metadata: { self: { type } }, assignable });
    } catch (error) {
      return { code: 'INVALID_CONDITION', message: error.message, rule };
    }
    if (ok === null) return unknown(path, rule);
    if (!ok) return failure(path, rule);
    return { hits: new Set([rule.id]) };
  }

  return (value, type, path, step, parameter) => {
    const direct = parameter && parameters.get(parameter.model)?.get(parameter.name);
    if (!direct?.length && !possible(type)) return;
    const visited = new Map(), matches = new Map();
    function visit(self, id, at, depth) {
      id = explicitType(self) ?? id;
      if (!possible(id) || self === undefined && !relevant(id)) return success();
      if (self === undefined || depth > 64) return unknown(at);
      if (!visited.has(id)) visited.set(id, new Map());
      const memo = visited.get(id);
      if (!memo.has(self)) {
        memo.set(self, unknown(at));
        memo.set(self, inspect(self, id, at, depth));
      }
      return memo.get(self);
    }
    function inspect(self, id, at, depth) {
      const t = types.get(id);
      if (t?.kind === 'Union') {
        const branches = variants(id).filter(v => !index.mismatch(self, v, {}, at, depth + 1, matches));
        return unionResult(branches.map(v => visit(self, v, at, depth + 1)), at);
      }
      const result = success();
      for (const rule of applicable(id)) {
        const { name, type } = rule.subject;
        if (name !== undefined && !Object.hasOwn(self, name)) continue;
        const test = name === undefined ? evaluate(rule, self, id, at)
          : evaluate(rule, self[name], type, at + '.' + name);
        if (test.code) return test;
        result.hits.add(rule.id);
      }
      const child = (key, type) => {
        if (!possible(type)) return;
        const field = Array.isArray(self) ? at + '[' + key + ']' : at + '.' + key;
        const test = visit(self[key], type, field, depth + 1);
        if (test.code) return test;
        for (const id of test.hits) result.hits.add(id);
      };
      if (t?.kind === 'Model') {
        for (const p of t.properties) if (Object.hasOwn(self, p.name)) {
          const error = child(p.name, p.type);
          if (error) return error;
        }
      } else if (t?.kind === 'Record') {
        const fields = index.properties(id);
        for (const key of Object.keys(self)) {
          const error = child(key, fields.get(key)?.type ?? t.element);
          if (error) return error;
        }
      } else if (Array.isArray(self)) {
        const element = t?.element ?? arrayType(id);
        for (let i = 0; i < self.length; i++) {
          const error = child(i, t?.elements?.[i] ?? element);
          if (error) return error;
        }
      }
      return result;
    }
    function confirm(result) {
      if (result.code) {
        if (result.code === 'INVARIANT_FAILED' && result.rule) hit('conditions', result.rule.id);
        stop(result.code, result.message, step, result.rule);
      }
      for (const id of result.hits) hit('conditions', id);
    }
    for (const rule of direct ?? []) confirm(evaluate(rule, value, type, path));
    confirm(visit(value, type, path, 0));
  };
}
