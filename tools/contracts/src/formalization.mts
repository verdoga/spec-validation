import { evaluateCondition, validateExpression } from './conditions.mjs';
import { predicate } from './coverage.mjs';
import { inspect } from './expression-check.mjs';
import { possibleAnswers } from './formalization-conditions.mjs';
import { orderOps } from './expression-operators.mjs';
import { timingPolicy } from './timing.mjs';
import type { Diagnostic, FormalizationException, Rule, SourceLocation, Spec, SpecType } from './model.mjs';

type MissingReason = 'no-invariant' | 'no-checkable-rule' | 'no-rule';
interface Item { id: string; source?: SourceLocation }
interface LimitedRule { rule: string; reason: 'condition.limit'; dependsOn?: string[] }
interface Entries {
  missing: (Item & { reason: MissingReason; dependsOn?: string[] })[];
  exempt: (Item & { reason: string; annotation: SourceLocation })[];
  evidence: (Item & { rule: string })[];
}

export interface FormalizationSection extends Entries {
  unchecked?: (Item & LimitedRule)[];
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

export function behavioralRule(rule: Rule) {
  // Числовая запись допускает старые сценарии без проверки измерений.
  if (timingPolicy(rule.kind)) return typeof rule.args[0] !== 'number';
  return relations.has(rule.kind) || assertions.has(rule.kind);
}

function applicability(rule: Rule, countFalseAssertion: boolean) {
  if (!behavioralRule(rule)) return 'inapplicable';
  if (timingPolicy(rule.kind)) {
    return validateExpression(rule.args[0]).some(d => d.code === 'condition.limit') ? 'unchecked' : 'applicable';
  }
  const relation = relations.has(rule.kind);
  const expr = predicate(rule);
  if (expr === undefined) return relation ? 'applicable' : 'inapplicable';
  const fixedTruths = new WeakMap<object, boolean | null>();
  const { diagnostics: issues, paths } = inspect(expr, { valueOnly: !!rule.subject }, true, undefined, fixedTruths);
  if (issues.length) return issues.some(d => d.code === 'condition.limit') ? 'unchecked' : 'invalid';
  const value = evaluateCondition(expr);
  if (value !== null) return (relation ? value : countFalseAssertion && !value) ? 'applicable' : 'inapplicable';
  const { canPass, canFail } = possibleAnswers(expr, fixedTruths);
  return canPass && (relation || canFail && (paths.length > 0 || usesTrace(expr))) ? 'applicable' : 'inapplicable';
}

export function applicable(rule: Rule, countFalseAssertion = false) {
  return applicability(rule, countFalseAssertion) === 'applicable';
}

type Collected = Entries & Required<Pick<FormalizationSection, 'unchecked'>>;

function section(): Collected {
  return { missing: [], exempt: [], evidence: [], unchecked: [] };
}

function include(group: Collected, item: Item, rule: string | undefined, exception?: FormalizationException,
    limited?: LimitedRule, reason: MissingReason = 'no-invariant', dependsOn?: Set<string>) {
  if (exception) group.exempt.push({ ...item, reason: exception.reason, annotation: exception.source });
  else if (rule) group.evidence.push({ ...item, rule });
  else if (limited) group.unchecked.push({ ...item, ...limited });
  else group.missing.push({ ...item, reason, ...(dependsOn?.size && { dependsOn: [...dependsOn] }) });
}

function summarize({ unchecked, ...group }: Collected): FormalizationSection {
  const covered = group.evidence.length, total = covered + group.missing.length + unchecked.length;
  return { declared: total + group.exempt.length, total, covered, percent: total ? 100 * covered / total : null,
    ...group, ...(unchecked.length && { unchecked }) };
}

// Наследник соблюдает инварианты предков. Кэшируем первое свидетельство
// или его отсутствие, не копируем цепочки правил для каждого потомка.
function inherited<T>(id: string | undefined, types: ReadonlyMap<string, SpecType>, witnesses: Map<string, T | undefined>) {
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
  const errors = new Map<string, Diagnostic[]>();
  for (const d of diagnostics) {
    if (d.severity !== 'error' || !d.rule) continue;
    if (!errors.has(d.rule)) errors.set(d.rule, []);
    errors.get(d.rule)!.push(d);
  }
  const ruleErrors = (rule: Rule) => (errors.get(rule.id) ?? []).filter(d => d.owner === undefined || d.owner === rule.owner);
  // Конфликт обязательных условий маркируется на одном правиле. Остальные
  // правила того же владельца не делают невыполнимый контракт проверяемым.
  const impossible = new Map<string, Set<string>>();
  for (const rule of ir.rules) if (assertions.has(rule.kind)) {
    for (const d of ruleErrors(rule)) if (d.code === 'condition.contradiction') {
      if (!impossible.has(rule.owner)) impossible.set(rule.owner, new Set());
      if (d.id) impossible.get(rule.owner)!.add(d.id);
    }
  }
  const exceptions = new Map((ir.formalizationExceptions ?? []).map(item => [item.owner, item]));
  const types = new Map(ir.types.map(type => [type.id, type]));
  const behavior = new Map<string, string>(), invariants = new Map<string, string | undefined>();
  const fields = new Map<string, string>(), annotated = new Set<string>();
  const limitedBehavior = new Map<string, LimitedRule>(), limitedFields = new Map<string, LimitedRule>();
  const limitedInvariants = new Map<string, LimitedRule | undefined>();
  const rejected = new Map<string, Set<string>>();
  for (const rule of ir.rules) {
    const { id, owner, subject } = rule;
    annotated.add(owner);
    if (!behavioralRule(rule) || !subject && behavior.has(owner)) continue;
    const problems = ruleErrors(rule), limits = problems.filter(d => d.code === 'condition.limit');
    const status = limits.length ? 'unchecked' : applicability(rule, false);
    if (status === 'unchecked') {
      const dependsOn = limits.flatMap(d => d.id === undefined ? [] : [d.id]);
      const limited = { rule: id, reason: 'condition.limit', ...(dependsOn.length && { dependsOn }) } as const;
      if (subject) {
        const model = subject.model ?? owner;
        if (!limitedInvariants.has(model)) limitedInvariants.set(model, limited);
        if (subject.kind === 'ModelProperty' && !limitedFields.has(owner)) limitedFields.set(owner, limited);
      } else if (!limitedBehavior.has(owner)) limitedBehavior.set(owner, limited);
      continue;
    }
    if (status === 'inapplicable') continue;
    const conflict = impossible.get(owner);
    if (status === 'invalid' || problems.length || conflict) {
      if (!subject) {
        if (!rejected.has(owner)) rejected.set(owner, new Set());
        const causes = rejected.get(owner)!;
        for (const d of problems) if (d.id) causes.add(d.id);
      }
      continue;
    }
    if (subject) {
      const model = subject.model ?? owner;
      if (!impossible.has(model) && !invariants.has(model)) invariants.set(model, id);
      if (subject.kind === 'ModelProperty' && !fields.has(owner)) fields.set(owner, id);
    } else behavior.set(owner, id);
  }

  const operations = section(), models = section(), properties = section();
  for (const id of impossible.keys()) if (types.has(id)) {
    invariants.set(id, undefined);
    if (!limitedInvariants.has(id)) limitedInvariants.set(id, undefined);
  }
  const reached = new Set<string>();
  for (const rule of ir.rules) if (rule.kind === 'snapshot') reached.add(rule.args[0]);
  for (const { id, source, parameters, returns } of ir.operations) {
    const causes = rejected.get(id), conflicts = impossible.get(id);
    if (causes && conflicts) for (const cause of conflicts) causes.add(cause);
    include(operations, { id, source }, behavior.get(id), exceptions.get(id), limitedBehavior.get(id),
      annotated.has(id) ? 'no-checkable-rule' : 'no-rule', causes);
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
    const witness = inherited(id, types, invariants);
    include(models, { id, source: type.source }, witness, exception, witness ? undefined : inherited(id, types, limitedInvariants));
    if (exception) continue;
    for (const field of type.properties ?? []) {
      if (field.inherited) continue;
      const key = id + '.' + field.name;
      const source = ir.structural?.hasNode(key) && ir.structural.getNodeAttribute(key, 'source');
      include(properties, { id: key, source: source || type.source }, fields.get(key), undefined, limitedFields.get(key));
    }
  }
  return { status: 'evaluated', operations: summarize(operations),
    models: summarize(models), properties: summarize(properties) };
}
