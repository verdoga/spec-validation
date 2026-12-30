import * as tsp from "@typespec/compiler";
import { SyntaxKind, type IdentifierNode, type MemberExpressionNode, type Node } from "@typespec/compiler/ast";
import { compactConditionArgument, conditionArgumentLimits, conditionDag, conditionInterner, restoreConditionDag,
  type ConditionArgument as Argument } from "./condition-dag.mjs";
import { defaultLimits } from "./compute-limits.mjs";
import { ruleKey, type CapturedRule } from "./decorators.mjs";
import { functionParameterLimit } from "./expression-check.mjs";
import { bindingNames, operands, orderOps, temporalOps } from "./expression-operators.mjs";
import { record as expressionRecord, validName } from "./expression-values.mjs";
import { conditionSources } from "./extractor-conditions.mjs";
import { relatedDeclaration, TypeLimit, typeName, type SourceOf } from "./extractor-typespec.mjs";
import { optionPositions, predicatePosition } from "./rule-predicate.mjs";
import { timingPolicy } from "./timing.mjs";
import type { FormalizationException, Rule, RuleSubject, Spec } from "./model.mjs";

interface Context {
  owners: Set<tsp.Type>;
  reach(type?: tsp.Entity): boolean;
  opNames: Map<string, string>;
  parameterTypes: Map<tsp.Type, string>;
  source: SourceOf;
  visit(type: tsp.Type, fallback?: Node): string;
  reference(type: tsp.Type, fallback?: Node): string;
  typeArguments(type: tsp.TemplatedType): readonly tsp.Entity[];
  edge(from: string, kind: string, to: string): void;
}

const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
const isType = (value: unknown): value is tsp.Type => object(value) && value.entityKind === "Type";

function hasKind<K extends tsp.Type["kind"]>(value: unknown, kind: K): value is Extract<tsp.Type, {kind: K}> {
  return object(value) && value.kind === kind;
}

function literal(value: number | tsp.Numeric | null) {
  if (tsp.isNumeric(value)) value = value.asNumber();
  if (typeof value !== "number" || !Number.isFinite(value) ||
      (Number.isInteger(value) && !Number.isSafeInteger(value))) {
    throw new Error("Число нельзя точно представить в JSON");
  }
  return value;
}

const optionIndex = (kind: CapturedRule["kind"]) => kind === "protocol" ? 2 : optionPositions.get(kind);
const conditionNodeLimit = defaultLimits["condition-nodes"];

function reachesConditionLimit(expression: unknown, valueOnly: boolean): boolean {
  let remaining = conditionNodeLimit;
  const invalid = { type: "dynamic" } as const;
  // Считаем позиции выражений без анализа типов. Служебный массив
  // операндов и имена связей позиции не занимают. Тело при вызове не раскрываем.
  function visit(node: unknown, literal = false): boolean {
    if (--remaining === 0) return true;
    if (Array.isArray(node)) return visitAll(node, literal);
    if (!expressionRecord(node)) return false;
    const keys = Object.keys(node);
    if (literal) return keys.some(key => visit(node[key], true));
    if (keys.length !== 1) return false;
    const [operator] = keys, value = node[operator];
    if (operator === "literal") return visit(value, true);
    if (operator === "let") {
      return Array.isArray(value) && value.length === 3 && validName(value[0]) && (visit(value[1]) || visit(value[2]));
    }
    if (operator === "define") {
      if (!Array.isArray(value) || value.length !== 2 || !expressionRecord(value[0])) return false;
      const definition = value[0], { name, params, body } = definition;
      return Object.keys(definition).length === 3 && ["name", "params", "body"].every(key => Object.hasOwn(definition, key)) &&
        validName(name) && Array.isArray(params) && params.length <= functionParameterLimit && !!bindingNames(params) &&
        (visit(body) || visit(value[1]));
    }
    if (operator === "call") {
      return Array.isArray(value) && Object.hasOwn(value, 0) && typeof value[0] === "string" && visitAll(value, false, 1);
    }
    if (valueOnly && (orderOps.has(operator) || temporalOps.has(operator))) return false;
    const parsed = operands(operator, value, () => invalid);
    return "args" in parsed && visitAll(parsed.args, false);
  }
  function visitAll(nodes: readonly unknown[], literal: boolean, start = 0): boolean {
    for (let i = start; i < nodes.length; i++) if (visit(nodes[i], literal)) return true;
    return false;
  }
  return visit(expression);
}

function normalize({kind, args}: CapturedRule, reference: Context["reference"]) {
  // До прежней границы создаём отдельный объект для каждого вхождения.
  // При превышении сжимаем текущий аргумент, включая уже готовые ветви.
  const path = new Set<object>();
  const limits = conditionArgumentLimits;
  let remaining: number = limits.nodes, textLeft: number = limits.expandedText;
  let workLeft: number = limits.expandedNodes, expandedLeft: number = limits.expandedNodes;
  let candidates: Set<number> | undefined;
  interface State {
    dag?: { interner: ReturnType<typeof conditionInterner>; types: WeakMap<object, Argument> };
  }
  function text(value: string) {
    if ((textLeft -= value.length) < 0) throw new Error("Превышен размер текста аргумента правила");
    return value;
  }
  function budget(state: State, size: number, count: boolean, width = false) {
    if (width && size > limits.edges || size > workLeft) throw new Error(width
      ? "Превышен размер аргумента правила" : "Превышен размер или глубина аргумента правила");
    if (size > remaining) state.dag ??= { interner: conditionInterner(), types: new WeakMap() };
    if (count) {
      remaining -= size;
      workLeft -= size;
    }
  }
  function convert(value: unknown, state: State, option: boolean, depth = 0): Argument {
    if (depth > limits.depth) throw new Error("Превышен размер или глубина аргумента правила");
    budget(state, 1, true);
    if (typeof value === "string") return text(value);
    if (value === null || typeof value === "boolean") return value;
    if (object(value) && value.valueKind === "EnumValue" && hasKind(value.value, "EnumMember")) {
      return text(typeName(value.value));
    }
    if (tsp.isNumeric(value) || typeof value === "number") return literal(value);
    let model: tsp.Model | undefined, items: readonly unknown[] | undefined;
    if (option && isType(value)) {
      switch (value.kind) {
        case "String": return text(value.value);
        case "Boolean": return value.value;
        case "Number": return literal(value.numericValue ?? value.value);
        case "Intrinsic": if (value.name === "null") return null;
          return typeName(value);
        case "Model": model = value; break;
        case "Tuple": items = value.values; break;
        default: return text(reference(value));
      }
    } else if (!object(value) || value.entityKind === "Value") {
      throw new Error("В условии допустимы только JSON-значения");
    } else if (Array.isArray(value)) items = value;
    if (path.has(value)) throw new Error("Циклический объект в параметрах правила");
    const type = option && isType(value) ? value : undefined;
    const shared = type && state.dag?.types.get(type);
    if (shared !== undefined) return shared;
    path.add(value);
    const child = (v: unknown) => convert(v, state, option, depth + 1);
    let result: Argument;
    if (items) {
      budget(state, items.length, false, true);
      result = items.map(child);
    } else if (model) {
      const fields: [string, Argument][] = [];
      for (const p of tsp.walkPropertiesInherited(model)) {
        if (p.optional) throw new Error("Параметр правила должен быть задан явно — " + p.name);
        // В stopOn и pauseOn модель обозначает исход операции. Внутри
        // выражений одноимённые свойства остаются обычными значениями.
        const name = text(p.name);
        if (kind === "call" && depth === 0 && name === "stopOn" && p.type.kind === "Tuple") {
          budget(state, p.type.values.length, true, true);
          fields.push([name, p.type.values.map(type => text(reference(type)))]);
        } else if (kind === "call" && depth === 0 && name === "on" && p.type.kind === "Boolean") {
          fields.push([name, p.type.value]);
        } else if (name === "on" || kind === "call" && depth === 0 && (name === "stopOn" || name === "pauseOn")) {
          fields.push([name, text(reference(p.type))]);
        } else fields.push([name, child(p.type)]);
      }
      result = Object.fromEntries(fields);
    } else {
      const keys = Object.keys(value);
      budget(state, keys.length, false, true);
      result = Object.fromEntries(keys.map(k => [text(k), child((value as Record<string, unknown>)[k])]));
    }
    path.delete(value);
    if (state.dag) {
      result = state.dag.interner.intern(result);
      // Семантические узлы TypeSpec можно переиспользовать при повторном
      // чтении. Обычные аргументы читаем в том же порядке, что и раньше.
      if (type) state.dag.types.set(type, result);
    }
    return result;
  }

  const normalized = args.map((arg, i) => {
    const option = i === optionIndex(kind);
    if (!option && isType(arg)) return reference(arg);
    const state: State = {}, nodesBefore = remaining, textBefore = textLeft;
    const value = convert(arg, state, option);
    if (state.dag) {
      const metrics = conditionDag(value);
      remaining = nodesBefore - state.dag.interner.edges - 1;
      if (remaining < 0 || !metrics) throw new Error("Превышен размер аргумента правила");
      expandedLeft -= metrics.expandedNodes;
      textLeft = textBefore - metrics.expandedText;
    } else {
      const expanded = nodesBefore - remaining;
      expandedLeft -= expanded;
      if (expanded >= conditionNodeLimit) (candidates ??= new Set()).add(i);
    }
    if (expandedLeft < 0) throw new Error("Превышен размер или глубина аргумента правила");
    if (textLeft < 0) throw new Error("Превышен размер текста аргумента правила");
    return value;
  });
  return { args: normalized, textLeft, candidates };
}

export function extractRules(program: tsp.Program, ir: Spec, context: Context) {
  const { owners, opNames, parameterTypes, reach, visit, source, reference, typeArguments, edge } = context;
  const captured: Map<tsp.Type, CapturedRule[]> = program.stateMap(ruleKey);
  const origins = conditionSources(program, source);
  // Компилятор выполняет декораторы и на промежуточных копиях, и на
  // внешнем шаблоне с незавершённым аргументом внутри другого шаблона.
  // В сигнатурах, объявлениях и псевдонимах ищем достижимые типы. При
  // is и spread поля уже скопированы в итоговую модель.
  const intersections = new Set<tsp.Model>();
  if (captured.size) for (const type of owners) {
    if (type.kind === "Operation") {
      reach(type.parameters);
      reach(type.returnType);
      for (const {kind, args} of captured.get(type) ?? []) {
        for (const [i, arg] of args.entries()) {
          if (i === optionIndex(kind) || !isType(arg)) continue;
          if (reach(arg)) visit(arg);
        }
      }
    } else if (type.kind === "Model") {
      reach(type.baseModel);
      reach(type.indexer?.value);
      for (const p of type.properties.values()) reach(p.type);
      for (const src of type.sourceModels) if (src.usage === "intersection") {
        intersections.add(type);
        reach(src.model);
      }
      if (!parameterTypes.has(type)) for (const arg of typeArguments(type)) reach(arg);
    } else if (type.kind === "Union") {
      for (const v of type.variants.values()) reach(v.type);
    } else if (type.kind === "Tuple") {
      for (const item of type.values) reach(item);
    }
  }

  // В открытом шаблоне могут встретиться как вполне конкретный базовый
  // тип, так и вложение вида Box<Row<T>>. Флаг isFinished у внешнего Box
  // в обоих случаях истинен. У пересечения вообще может не быть mapper.
  // Собираем обратные связи от аргументов к владельцам, затем отмечаем
  // открытые типы. Общие поддеревья и циклы обходим один раз.
  const users = new Map<tsp.Type, tsp.Type[]>(), open = new Set<tsp.Type>();
  for (const target of captured.keys()) {
    const model = target.kind === "ModelProperty" ? target.model : target;
    if (model?.kind === "Model" && owners.has(model)) users.set(model, []);
  }
  for (const type of users.keys()) {
    if (!type.isFinished || type.kind === "TemplateParameter" || type.kind === "TemplateParameterAccess") {
      open.add(type);
      continue;
    }
    const depends = (arg?: tsp.Entity) => {
      if (arg?.entityKind !== "Type") return;
      const dependants = users.get(arg);
      if (dependants) dependants.push(type);
      else users.set(arg, [type]);
    };
    // У анонимных выражений нет собственных параметров. Проверяем
    // подставленные типы их полей, операндов, элементов и вариантов.
    if ("templateMapper" in type && type.name) {
      for (const arg of type.templateMapper?.args ?? []) depends(arg);
    }
    if (type.kind === "Model") {
      for (const src of type.sourceModels) if (src.usage === "intersection") depends(src.model);
      if (!type.name) {
        depends(type.indexer?.value);
        for (const p of type.properties.values()) depends(p.type);
      }
    }
    if (type.kind === "Tuple") for (const value of type.values) depends(value);
    if (type.kind === "Union" && !type.name) for (const v of type.variants.values()) depends(v.type);
    if (type.kind === "ModelProperty" || type.kind === "UnionVariant") depends(type.type);
  }
  for (const type of open) for (const user of users.get(type)!) open.add(user);
  const modelOwner = (model: tsp.Model) => owners.has(model) && !open.has(model);

  // У копий декоратора общий узел синтаксиса. Сохраняем происхождение
  // отдельно для каждой специализации, включая форму @@.
  const inputOrigins = new Map<CapturedRule["node"], Map<tsp.Operation, tsp.Operation>>();
  for (const [target, records] of captured) {
    if (target.kind !== "Operation") continue;
    for (const {kind, node} of records) {
      if (kind !== "inputFlow") continue;
      let applied = inputOrigins.get(node);
      if (!applied) inputOrigins.set(node, applied = new Map());
      applied.set(target, target);
    }
  }
  function inputOrigin(target: tsp.Operation, record: CapturedRule, name: string) {
    const applied = inputOrigins.get(record.node)!;
    const path: tsp.Operation[] = [];
    let op = applied.get(target)!;
    while (op.sourceOperation) {
      const parent = applied.get(op.sourceOperation);
      if (!parent) break;
      const original = op.sourceOperation.parameters.properties.get(name);
      if (!original || op.parameters.properties.get(name)?.sourceProperty !== original) break;
      path.push(op);
      op = parent;
    }
    for (const copy of path) applied.set(copy, op);
    return op.parameters.properties.get(name);
  }

  type Target = IdentifierNode | MemberExpressionNode;
  function aliasTarget(expr?: Target) {
    const aliases = new Set<Target>();
    while (expr && !aliases.has(expr)) {
      if (expr.kind === SyntaxKind.MemberExpression &&
          (expr.selector === "::" || expr.base.kind === SyntaxKind.MemberExpression && expr.base.selector === "::")) break;
      aliases.add(expr);
      const decl = relatedDeclaration(program, expr);
      if (decl?.kind !== SyntaxKind.AliasStatement || decl.value.kind !== SyntaxKind.TypeReference) break;
      expr = decl.value.target;
    }
    return expr;
  }

  // TypeSpec выдаёт свойство исходного шаблона даже для
  // Specialization.op::parameters.x. Разрешаем псевдонимы и поля,
  // и всей модели параметров в месте объявления.
  function resolveParameter(arg: tsp.ModelProperty, ref?: Node, input?: {target: tsp.Operation; record: CapturedRule}) {
    const field = aliasTarget(ref?.kind === SyntaxKind.TypeReference ? ref.target : undefined);
    const member = aliasTarget(field?.kind === SyntaxKind.MemberExpression ? field.base : undefined);
    const op = member?.kind === SyntaxKind.MemberExpression && member.selector === "::" && member.id.sv === "parameters"
      ? program.checker.getTypeForNode({
          kind: SyntaxKind.TypeReference, target: member.base, arguments: [],
          parent: member.parent, pos: member.pos, end: member.base.end, flags: member.flags,
        }) : undefined;
    const parameter = op?.kind === "Operation" ? op.parameters.properties.get(arg.name) : arg;
    if (input?.target.sourceOperation && parameter && inputOrigin(input.target, input.record, arg.name) === parameter) {
      return visit(input.target) + "::parameters." + arg.name;
    }
    if (parameter?.model && parameterTypes.has(parameter.model)) return reference(parameter.model) + "." + arg.name;
    return op?.kind === "Operation" ? visit(op) + "::parameters." + arg.name : typeName(arg);
  }

  const rules = new Map<string, Rule>(), exceptions = new Map<string, FormalizationException>();
  for (const [target, records] of captured) {
    if (target.kind === "Operation" && !owners.has(target)) continue;
    if (target.kind === "Model" && !modelOwner(target)) continue;
    // У анонимной модели и конкретной специализации владелец совпадает
    // с узлом структурного графа. Сведения о self не меняют args операции.
    let subject: RuleSubject | undefined, inherited: Set<CapturedRule["node"]> | undefined;
    if (target.kind === "Model") subject = { kind: target.kind, type: reference(target) };
    if (target.kind === "ModelProperty") {
      const { model, sourceProperty, name } = target;
      if (!model || !modelOwner(model) || model.properties.get(name) !== target) continue;
      // В пересечении правило исходного поля уже действует через операнд.
      // Отдельный @@invariant на итоговом поле остаётся самостоятельным.
      if (sourceProperty && intersections.has(model)) {
        inherited = new Set(captured.get(sourceProperty)?.map(r => r.node));
      }
      subject = { kind: target.kind, name, model: reference(model), type: reference(target.type) };
    }
    const owner = subject?.model ? subject.model + "." + subject.name :
      subject?.type ?? opNames.get(reference(target)) ?? reference(target);
    for (const record of records) {
      if (inherited?.has(record.node)) continue;
      // Регистрация происходит при обходе исходных @ и @@ в программе.
      const loc = source(record.node) ?? source(target)!;
      if (record.kind === "formalizationException") {
        const reason = (record.args[0] as string).trim();
        const previous = exceptions.get(owner);
        if (!reason) ir.diagnostics.push({code: "formalization.reason", severity: "error", source: loc,
          message: owner + " — укажите причину исключения из проверки полноты"});
        else if (!previous) exceptions.set(owner, {owner, reason, source: loc});
        else if (previous.source.file !== loc.file || previous.source.line !== loc.line ||
                 previous.source.column !== loc.column) {
          ir.diagnostics.push({code: "formalization.duplicate", severity: "error", source: loc,
            message: owner + " — повторное исключение из проверки полноты"});
        }
        continue;
      }
      try {
        const { args, textLeft, candidates } = normalize(record, reference);
        // Модель снимка (например, специализация) может не встречаться в сигнатуре.
        if (record.kind === "snapshot") {
          const [data, scope] = record.args;
          if (isType(data)) edge(owner, "snapshot", visit(data));
          if (isType(scope)) edge(owner, "snapshotScope", visit(scope));
        }
        for (const [i, arg] of record.args.entries()) {
          if (hasKind(arg, "Operation")) args[i] = visit(arg);
          if (hasKind(arg, "ModelProperty")) args[i] = resolveParameter(arg, record.node.arguments[i],
            i === 0 && record.kind === "inputFlow" && target.kind === "Operation" ? {target, record} : undefined);
          const option = args[i];
          if (i === 2 && record.kind === "call" && object(option) && option.parameter !== undefined && hasKind(arg, "Model")) {
            const p = [...tsp.walkPropertiesInherited(arg)].find(p => p.name === "parameter");
            if (p?.type.kind !== "ModelProperty") throw new Error("Параметр цикла должен ссылаться на параметр операции");
            const parameter = resolveParameter(p.type, p.node && "value" in p.node ? p.node.value : undefined);
            const metrics = conditionDag(option);
            if (metrics) {
              const resolved = { ...option, parameter } as Argument;
              restoreConditionDag(resolved);
              if (conditionDag(resolved)!.expandedText - metrics.expandedText > textLeft) {
                throw new Error("Превышен размер текста аргумента правила");
              }
              args[i] = resolved;
            } else option.parameter = parameter;
          }
        }
        const id = owner + "@" + record.kind + ":" + loc.file + ":" + loc.line + ":" + loc.column;
        if (!rules.has(id)) {
          const position = timingPolicy(record.kind) ? [0] as const : predicatePosition(record.kind, args);
          const [i, member] = position ?? [];
          const argument = i === undefined ? undefined : args[i];
          const condition = member === undefined ? argument : object(argument) ? argument[member] : undefined;
          if (i !== undefined && candidates?.has(i) && object(condition) && reachesConditionLimit(condition, !!subject)) {
            const compact = compactConditionArgument(condition as Argument, member);
            if (compact !== undefined) {
              if (member === undefined) args[i] = compact;
              else if (object(argument) && Object.hasOwn(argument, member)) argument[member] = compact;
            }
          }
          const root = condition === undefined || i === undefined ? undefined
            : origins.collect(record.node.arguments?.[i], member !== undefined);
          rules.set(id, {id, owner, kind: record.kind, args, source: loc,
            ...(root !== undefined && {conditionSource: {root, ...(member !== undefined && {member})}}),
            ...(subject && record.kind === "invariant" && {subject})});
        }
      } catch (error) {
        if (error instanceof TypeLimit) {
          error.node ??= record.node;
          throw error;
        }
        ir.diagnostics.push({code: "contract-argument", severity: "error",
          message: error instanceof Error ? error.message : String(error), source: loc});
      }
    }
  }
  ir.formalizationExceptions = [...exceptions.values()];
  if (origins.sources.length) ir.conditionSources = origins.sources;
  ir.rules = [...rules.values()].sort((a,b) => a.source.file.localeCompare(b.source.file) ||
    a.source.line - b.source.line || a.source.column - b.source.column);
}
