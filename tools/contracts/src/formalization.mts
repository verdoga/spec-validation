import { conditionPaths, evaluateCondition, validateCondition } from './conditions.mjs';
import { predicate } from './coverage.mjs';
import { possibleAnswers } from './formalization-conditions.mjs';
import { orderOps } from './expression-operators.mjs';
import { timingPolicy } from './timing.mjs';
import type { Diagnostic, FormalizationException, Rule, SourceLocation, Spec, SpecType } from './model.mjs';

type MissingReason = 'no-invariant' | 'no-checkable-rule' | 'no-rule';
interface Item { id: string; source?: SourceLocation }
interface Entries {
  missing: (Item & { reason: MissingReason })[];
  exempt: (Item & { reason: string; annotation: SourceLocation })[];
  evidence: (Item & { rule: string })[];
}

export interface FormalizationSection extends Entries {
  declared: number;
  total: number;
  covered: number;
  percent: number | null;
}

export interface FormalizationReport {
  status: 'evaluated';
  operations: FormalizationSection;
  models: FormalizationSection;
  properties: FormalizationSection;
}

// Только отношения с проверкой на трассе. Новый маркер или заявленный
// эффект не создаёт обязательства автоматически.
const relations = new Set(['transition', 'call', 'flow', 'derive', 'inputFlow', 'returnFlow', 'forbids', 'finally', 'waitsFor', 'consumes']);
const assertions = new Set(['requires', 'ensures', 'invariant']);

function usesTrace(expr: unknown) {
  const pending = [expr];
  while (pending.length) {
    const node = pending.pop();
    if (!node || typeof node !== 'object' || Object.hasOwn(node, 'literal')) continue;
    for (const key of Object.keys(node)) {
      if (orderOps.has(key) || key === 'next') return true;
      pending.push((node as Record<string, unknown>)[key]);
    }
  }
  return false;
}

export function applicable(rule: Rule, countFalseAssertion = false) {
  // Числовая запись допускает старые сценарии без проверки измерений.
  if (timingPolicy(rule.kind)) return typeof rule.args[0] !== 'number';
  const relation = relations.has(rule.kind);
  if (!relation && !assertions.has(rule.kind)) return false;
  const expr = predicate(rule);
  if (expr === undefined) return relation;
  if (validateCondition(expr, { valueOnly: !!rule.subject }).length) return false;
  const value = evaluateCondition(expr);
  if (value !== null) return relation ? value : countFalseAssertion && !value;
  const { canPass, canFail } = possibleAnswers(expr);
  if (relation) return canPass;
  return canPass && canFail && (conditionPaths(expr).length > 0 || usesTrace(expr));
}

function section(): Entries {
  return { missing: [], exempt: [], evidence: [] };
}

function include(group: Entries, id: string, source: SourceLocation | undefined, rule: string | undefined,
    exception?: FormalizationException, reason: MissingReason = 'no-invariant') {
  if (exception) group.exempt.push({ id, source, reason: exception.reason, annotation: exception.source });
  else if (rule) group.evidence.push({ id, source, rule });
  else group.missing.push({ id, source, reason });
}

function summarize(group: Entries): FormalizationSection {
  const covered = group.evidence.length, total = covered + group.missing.length;
  return { declared: total + group.exempt.length, total, covered,
    percent: total ? 100 * covered / total : null, ...group };
}

// Наследник соблюдает инварианты предков. Кэшируем первое свидетельство
// или его отсутствие, не копируем цепочки правил для каждого потомка.
function inherited(id: string | undefined, types: ReadonlyMap<string, SpecType>,
    witnesses: Map<string, string | undefined>) {
  const chain: string[] = [];
  while (id && !witnesses.has(id)) {
    chain.push(id);
    witnesses.set(id, undefined);
    id = types.get(id)?.base;
  }
  const rule = id === undefined ? undefined : witnesses.get(id);
  for (const name of chain) witnesses.set(name, rule);
  return rule;
}

/** Наличие проверяемых обязательств в IR после статической проверки. */
export function analyzeFormalization(ir: Spec, diagnostics: readonly Diagnostic[] = []): FormalizationReport {
  const errors = diagnostics.filter(d => d.severity === 'error' && d.rule);
  const invalid = new Set(errors.map(d => d.rule));
  // Конфликт обязательных условий маркируется на одном правиле. Остальные
  // правила того же владельца не делают невыполнимый контракт проверяемым.
  const conflicts = new Set(errors.filter(d => d.code === 'condition.contradiction').map(d => d.rule));
  const impossible = new Set(ir.rules.filter(r => conflicts.has(r.id) && assertions.has(r.kind)).map(r => r.owner));
  const exceptions = new Map((ir.formalizationExceptions ?? []).map(item => [item.owner, item]));
  const types = new Map(ir.types.map(type => [type.id, type]));
  const behavior = new Map<string, string>(), invariants = new Map<string, string | undefined>();
  const fields = new Map<string, string>(), annotated = new Set<string>();
  for (const rule of ir.rules) {
    const { owner, subject } = rule;
    annotated.add(owner);
    if (!subject && behavior.has(owner)) continue;
    if (invalid.has(rule.id) || impossible.has(owner) || !applicable(rule)) continue;
    if (subject) {
      const model = subject.model ?? owner;
      if (!impossible.has(model) && !invariants.has(model)) invariants.set(model, rule.id);
      if (subject.kind === 'ModelProperty' && !fields.has(owner)) fields.set(owner, rule.id);
    } else behavior.set(owner, rule.id);
  }

  const operations = section(), models = section(), properties = section();
  for (const id of impossible) if (types.has(id)) invariants.set(id, undefined);
  const reached = new Set<string>();
  for (const rule of ir.rules) if (rule.kind === 'snapshot') reached.add(rule.args[0]);
  for (const { id, source, parameters, returns } of ir.operations) {
    include(operations, id, source, behavior.get(id), exceptions.get(id),
      annotated.has(id) ? 'no-checkable-rule' : 'no-rule');
    for (const param of parameters) reached.add(param.type);
    for (const type of returns) reached.add(type);
  }
  // Обход сигнатур без рекурсии. Каждый общий или циклический тип попадёт
  // в очередь единожды, даже если его используют тысячи операций.
  for (const id of reached) {
    const type = types.get(id);
    if (!type) continue;
    if (type.base) reached.add(type.base);
    for (const operand of type.intersections ?? []) reached.add(operand);
    if (type.element) reached.add(type.element);
    for (const target of type.variants ?? type.elements ?? []) reached.add(target);
    for (const field of type.properties ?? []) if (!field.inherited) reached.add(field.type);
    if (type.kind !== 'Model' || !type.source || type.anonymous || type.template) continue;
    const exception = exceptions.get(id);
    include(models, id, type.source, inherited(id, types, invariants), exception);
    if (exception) continue;
    for (const field of type.properties ?? []) {
      if (field.inherited) continue;
      const key = id + '.' + field.name;
      const source = ir.structural?.hasNode(key) && ir.structural.getNodeAttribute(key, 'source');
      include(properties, key, source || type.source, fields.get(key));
    }
  }
  return { status: 'evaluated', operations: summarize(operations),
    models: summarize(models), properties: summarize(properties) };
}
