import { evaluateCondition } from './conditions.mjs';
import type { ConditionEvaluation } from './expression-run.mjs';
import { arrayType, normalizationCaps, type NormalizationMemo, type TypeIndex } from './trace-types.mjs';
import { fixtureType } from './fixture-values.mjs';
import type { Diagnostic, Rule, RuleSubject, Spec } from './model.mjs';

type Invariant = Rule & { subject: RuleSubject };
interface InvariantNode {
  rules?: Invariant[];
  next: InvariantNode[];
}

interface Success {
  hits: Set<string>;
  code?: never;
}
export type InvariantViolationCode = 'CONDITION_UNKNOWN' | 'INVARIANT_FAILED' | 'INVALID_CONDITION';
interface InvariantAlternative {
  alternative: string;
  code: InvariantViolationCode;
  rule: Rule;
  expressionPath?: string;
}
interface AlternativeViolations {
  entries: InvariantAlternative[];
  evaluations: ConditionEvaluation[];
  truncated?: true;
}
export interface InvariantViolationDetails extends Partial<Diagnostic> {
  expressionPath?: string;
  evaluation?: ConditionEvaluation;
  alternatives?: AlternativeViolations;
}
interface Violation extends Pick<InvariantViolationDetails, 'expressionPath' | 'evaluation' | 'alternatives'> {
  code: InvariantViolationCode;
  message: string;
  path: string;
  rule?: Rule;
}
type Result = Success | Violation;
type Stop<Step> = (code: Violation['code'], message: string, step: Step, rule?: Rule,
  details?: InvariantViolationDetails) => never;
type Hit = (metric: 'conditions', id: string) => void;
export type CheckValue<Step> = (value: unknown, type: string, path: string, step: Step,
  parameter?: { model: string; name: string }) => void;
export type InvariantIndex = ReturnType<typeof invariantIndex>;

const success = (): Success => ({ hits: new Set() });
const unknown = (path: string, rule?: Rule, detail = 'Недостаточно данных для инварианта'): Violation =>
  ({ code: 'CONDITION_UNKNOWN', message: path + ' — ' + detail, path, rule });
const failure = (path: string, rule?: Rule): Violation => ({ code: 'INVARIANT_FAILED',
  message: path + ' — нарушен инвариант' + (rule ? ' ' + rule.id : ' во всех вариантах'), path, rule });

// Обход по ссылкам в обратную сторону находит в том числе рекурсивные типы.
// Для типа без применимых инвариантов не требуем фикстуру результата.
function affected(types: TypeIndex['types'], rules: Invariant[], subtypes = false) {
  const relevant = new Set(rules.map(r => r.subject.model ?? r.subject.type));
  const parents = new Map<string, string[]>();
  for (const t of types.values()) {
    if (subtypes && t.kind === 'Model' && t.base) {
      if (!parents.has(t.id)) parents.set(t.id, []);
      parents.get(t.id)!.push(t.base);
    }
    for (const child of [t.base, ...t.intersections ?? [], t.element, ...t.elements ?? [], ...t.variants ?? [],
      ...t.properties?.map(p => p.type) ?? []]) {
      if (!child) continue;
      if (!parents.has(child)) parents.set(child, []);
      parents.get(child)!.push(t.id);
    }
  }
  for (const type of relevant) for (const parent of parents.get(type) ?? []) relevant.add(parent);
  return (type: string | undefined) => {
    while (type && !relevant.has(type) && !types.has(type)) type = arrayType(type);
    return type !== undefined && relevant.has(type);
  };
}

function unionResult(branches: Result[], path: string): Result {
  if (branches.length === 1) return branches[0];
  const invalid = branches.find(x => x.code === 'INVALID_CONDITION');
  if (invalid) return invalid;
  if (branches.length && branches.every((x): x is Violation => x.code === 'INVARIANT_FAILED')) {
    const first = branches[0];
    const rule = branches.every(x => x.rule === first.rule) ? first.rule : undefined;
    return { ...failure(path, rule),
      ...(rule && branches.every(x => x.expressionPath === first.expressionPath) && { expressionPath: first.expressionPath }) };
  }
  if (!branches.length || !branches.every(x => x.code === undefined)) {
    return unknown(path, undefined, 'Инварианты вариантов объединения не дают однозначного ответа');
  }
  // При совпадающих формах свидетельство есть только для общих правил.
  const hits = new Set([...branches[0].hits].filter(id => branches.every(x => x.hits.has(id))));
  return { hits };
}

function alternativeViolations(variants: string[], branches: Result[]): AlternativeViolations {
  const entries: InvariantAlternative[] = [], evaluations = new Map<string, ConditionEvaluation>();
  const accepted = branches.some(branch => !branch.code);
  let truncated: true | undefined;
  function retain(entry: InvariantAlternative) {
    if (accepted && entry.code === 'INVARIANT_FAILED') return;
    if (entries.some(previous => previous.alternative === entry.alternative && previous.code === entry.code &&
        previous.rule === entry.rule && previous.expressionPath === entry.expressionPath)) return;
    if (entries.length === 16) truncated = true;
    else entries.push(entry);
  }
  function remember(evaluation: ConditionEvaluation | undefined) {
    const limit = evaluation?.conditionLimit;
    if (limit) evaluations.set(`${limit.kind}:${limit.threshold}`, { conditionLimit: limit });
    for (const code of evaluation?.limits ?? []) {
      const observationLimit = evaluation?.observationLimit;
      if (code === 'evaluation-observations' && observationLimit !== undefined) {
        evaluations.set(`${code}:${observationLimit}`, { limits: [code], observationLimit });
      } else evaluations.set(code, { limits: [code] });
    }
  }
  for (const [i, branch] of branches.entries()) {
    if (!branch.code) continue;
    remember(branch.evaluation);
    if (branch.alternatives) {
      for (const evidence of branch.alternatives.entries) retain(evidence);
      for (const evaluation of branch.alternatives.evaluations) remember(evaluation);
      if (branch.alternatives.truncated) truncated = true;
    } else if (branch.rule) {
      retain({ alternative: variants[i], code: branch.code, rule: branch.rule, expressionPath: branch.expressionPath });
    }
  }
  return { entries, evaluations: [...evaluations.values()], ...(truncated && { truncated }) };
}

export function invariantIndex(ir: Pick<Spec, 'rules'>, index: TypeIndex) {
  const rules = ir.rules.filter((r): r is Invariant => r.kind === 'invariant' && !!r.subject);
  if (!rules.length) return null;
  const { types } = index;
  const relevant = affected(types, rules);
  const possible = affected(types, rules, true);
  const own = new Map<string, Invariant[]>(), inherited = new Map<string, InvariantNode | undefined>();
  const parameters = new Map<string, Map<string, Invariant[]>>();
  for (const rule of rules) {
    const id = rule.subject.model ?? rule.subject.type;
    if (!own.has(id)) own.set(id, []);
    own.get(id)!.push(rule);
    if (rule.subject.name !== undefined) {
      if (!parameters.has(id)) parameters.set(id, new Map());
      const byName = parameters.get(id)!;
      if (!byName.has(rule.subject.name)) byName.set(rule.subject.name, []);
      byName.get(rule.subject.name)!.push(rule);
    }
  }
  // База и операнды пересечения описывают то же значение. Сохраняем
  // общие части графа правил по ссылке, сворачиваем звенья без правил
  // и развилок. Глубина такого графа не расходует глубину фикстуры.
  function prepare(type: string) {
    const stack: { id: string; node: InvariantNode; sources: string[]; position: number }[] = [];
    function enter(id: string) {
      const t = types.get(id);
      const sources = t?.base ? [t.base] : t?.intersections ?? [];
      const node = { rules: own.get(id), next: [] };
      inherited.set(id, node);
      stack.push({ id, node, sources, position: 0 });
    }
    enter(type);
    while (stack.length) {
      const frame = stack.at(-1)!, { id, node, sources } = frame;
      if (frame.position < sources.length) {
        const source = sources[frame.position++];
        if (!inherited.has(source)) enter(source);
        continue;
      }
      stack.pop();
      node.next = [...new Set(sources.map(key => inherited.get(key)).filter(source => source !== undefined))];
      if (!node.rules && node.next.length <= 1) inherited.set(id, node.next[0]);
    }
  }
  function* applicable(type: string) {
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

export function valueInvariants<Step>(ir: Pick<Spec, 'rules'>, index: TypeIndex, stop: Stop<Step>, hit: Hit,
    catalog = invariantIndex(ir, index), change?: { rule: Rule; replacement: Rule }, locateCondition = false): CheckValue<Step> {
  if (!catalog) return () => {};
  const { types, variants, assignable } = index;
  const { relevant, possible, parameters, applicable } = catalog;

  function evaluate(rule: Rule, self: unknown, type: string, path: string): Result {
    if (change?.rule === rule) rule = change.replacement;
    if (self === undefined) return unknown(path, rule);
    let ok;
    const trace: ConditionEvaluation | undefined = locateCondition ? {} : undefined;
    try {
      ok = evaluateCondition(rule.args[0], { self, metadata: { self: { type } }, assignable }, undefined, trace);
    } catch (error) {
      return { code: trace?.conditionLimit ? 'CONDITION_UNKNOWN' : 'INVALID_CONDITION',
        message: error instanceof Error ? error.message : String(error), path, rule,
        ...(trace && { expressionPath: trace.path, evaluation: trace }) };
    }
    if (ok !== true) {
      const violation = ok === null ? unknown(path, rule) : failure(path, rule);
      if (trace) {
        violation.expressionPath = trace.path;
        violation.evaluation = trace;
      }
      return violation;
    }
    return { hits: new Set([rule.id]) };
  }

  return (value, type, path, step, parameter) => {
    const direct = parameter && parameters.get(parameter.model)?.get(parameter.name);
    if (!direct?.length && !possible(type)) return;
    const visited = new Map<string, Map<unknown, Result>>(), matches: NormalizationMemo = new Map();
    let remaining = normalizationCaps.work;
    function visit(self: unknown, id: string, at: string, depth: number): Result {
      // Метка конкретной модели сохраняется при передаче по ссылке.
      // Неявная фикстура с несколькими подходящими формами помечена типом объединения.
      const actual = fixtureType(self);
      if (actual && actual !== id && types.get(actual)?.kind === 'Model' && index.accepts(id, actual)) id = actual;
      if (!possible(id) || self === undefined && !relevant(id)) return success();
      if (self === undefined || depth > 64) return unknown(at);
      if (!visited.has(id)) visited.set(id, new Map());
      const memo = visited.get(id)!;
      if (!memo.has(self)) {
        memo.set(self, unknown(at));
        memo.set(self, inspect(self, id, at, depth));
      }
      return memo.get(self)!;
    }
    function inspect(self: unknown, id: string, at: string, depth: number): Result {
      const t = types.get(id);
      if (t?.kind === 'Union') {
        const matching = variants(id).filter(v => !index.mismatch(self, v, {}, at, depth + 1, matches));
        const branches = matching.map(v => visit(self, v, at, depth + 1));
        const verdict = unionResult(branches, at);
        return locateCondition && verdict.code && matching.length > 1
          ? { ...verdict, alternatives: alternativeViolations(matching, branches) } : verdict;
      }
      const result = success();
      // К полям обращаемся только по схеме уже проверенной фикстуры.
      const data = self as Record<string, unknown>;
      for (const rule of applicable(id)) {
        const { name, type } = rule.subject;
        if (name !== undefined && !Object.hasOwn(data, name)) continue;
        const test = name === undefined ? evaluate(rule, self, id, at)
          : evaluate(rule, data[name], type, at + '.' + name);
        if (test.code) return test;
        result.hits.add(rule.id);
      }
      const child = (key: string | number, type: string | undefined) => {
        if (type === undefined || !possible(type)) return;
        const field = Array.isArray(self) ? at + '[' + key + ']' : at + '.' + key;
        const test = visit(data[key], type, field, depth + 1);
        if (test.code) return test;
        for (const id of test.hits) result.hits.add(id);
      };
      if (t?.kind === 'Model') {
        // Переопределённое поле по-прежнему несёт инварианты типа,
        // объявленного у предка. Само значение и его путь остаются теми же.
        for (const p of t.properties) if (Object.hasOwn(data, p.name)) {
          const error = child(p.name, p.type);
          if (error) return error;
        }
        const seen = new Set([id]);
        const fields = index.properties(id);
        for (let parent = t.base; parent && possible(parent); ) {
          if (seen.has(parent) || --remaining < 0) return unknown(at, undefined, 'Превышен предел проверки предков');
          seen.add(parent);
          const base = types.get(parent);
          if (base?.kind !== 'Model') break;
          for (const p of base.properties) {
            if (--remaining < 0) return unknown(at, undefined, 'Превышен бюджет проверки инвариантов');
            if (p.inherited || p.type === fields.get(p.name)?.type || !Object.hasOwn(data, p.name)) continue;
            const error = child(p.name, p.type);
            if (error) return error;
          }
          parent = base.base;
        }
      } else if (t?.kind === 'Record') {
        const fields = index.properties(id);
        for (const key of Object.keys(data)) {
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
    function confirm(result: Result) {
      if (result.code) {
        if (result.code === 'INVARIANT_FAILED' && result.rule) hit('conditions', result.rule.id);
        const { expressionPath, evaluation, alternatives } = result;
        stop(result.code, result.message, step, result.rule, { path: result.path,
          ...(expressionPath || evaluation || alternatives ? { expressionPath, evaluation, alternatives } : undefined) });
      }
      for (const id of result.hits) hit('conditions', id);
    }
    for (const rule of direct ?? []) confirm(evaluate(rule, value, type, path));
    confirm(visit(value, type, path, 0));
  };
}
