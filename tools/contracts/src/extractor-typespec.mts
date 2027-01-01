import { createHash } from "node:crypto";
import { relative, sep } from "node:path";
import * as tsp from "@typespec/compiler";
import { SyntaxKind, type IdentifierNode, type MemberExpressionNode, type Node,
  type TemplateParameterDeclarationNode } from "@typespec/compiler/ast";
import { parseInteger } from "./exact.mjs";
import type { Constraints, Diagnostic, SourceLocation, ValueBound } from "./model.mjs";

export const unix = (path: string) => path.split(sep).join("/");
export type SourceOf = (target: tsp.DiagnosticTarget) => SourceLocation | undefined;

export function location(root: string, target?: tsp.DiagnosticTarget | typeof tsp.NoTarget): SourceLocation | undefined {
  if (!target || target === tsp.NoTarget) return;
  const loc = tsp.getSourceLocation(target);
  if (!loc?.file || loc.isSynthetic) return;
  const { line, character } = loc.file.getLineAndCharacterOfPosition(loc.pos);
  return { file: unix(relative(root, loc.file.path)), line: line + 1, column: character + 1 };
}

export function typeName(type: tsp.Type): string {
  if (type.kind === "String") return JSON.stringify(type.value);
  if (type.kind === "UnionVariant") return typeName(type.type);
  return tsp.getTypeName(type);
}

// В TypeSpec 1.19 эти два поля есть в checker.js, но отсутствуют в .d.ts.
// Используем только связь с исходным объявлением и место подстановки.
interface SymbolResolver {
  resolveRelatedSymbols(id: IdentifierNode): readonly { declarations: readonly Node[] }[] | undefined;
}

export function relatedDeclaration(program: tsp.Program, target: IdentifierNode | MemberExpressionNode) {
  const id = target.kind === SyntaxKind.MemberExpression ? target.id : target;
  const symbols = (program.checker as tsp.Checker & SymbolResolver).resolveRelatedSymbols(id);
  return symbols?.length === 1 ? symbols[0].declarations[0] : undefined;
}

export function operationFromParameters(program: tsp.Program, target?: IdentifierNode | MemberExpressionNode) {
  if (target?.kind !== SyntaxKind.MemberExpression || target.selector !== "::" || target.id.sv !== "parameters") return;
  const op = program.checker.getTypeForNode({
    kind: SyntaxKind.TypeReference, target: target.base, arguments: [],
    parent: target.parent, pos: target.pos, end: target.base.end, flags: target.flags,
  });
  if (op.kind === "Operation") return op;
}

export function parameterModelReader(program: tsp.Program) {
  type Target = IdentifierNode | MemberExpressionNode;
  const models = new Map<Target, tsp.Model | undefined>();
  return function parameterModel(type: tsp.Type, use?: Node): tsp.Type {
    if (type.kind !== "Model" || type.name || use?.kind !== SyntaxKind.TypeReference || use.arguments.length) return type;
    let target = use.target;
    if (models.has(target)) return models.get(target) ?? type;
    const path = new Set<Target>();
    let model: tsp.Model | undefined;
    while (!path.has(target)) {
      if (models.has(target)) {
        model = models.get(target);
        break;
      }
      path.add(target);
      if (target.kind === SyntaxKind.MemberExpression && target.selector === "::") {
        // TypeSpec 1.19 может вернуть модель с параметрами исходного шаблона
        // для op is. Разрешаем саму операцию в месте ссылки. У нескольких
        // специализаций может быть одна исходная модель, поэтому ключ — узел ссылки.
        const op = operationFromParameters(program, target);
        if (op?.sourceOperation && op.isFinished) model = op.parameters;
        break;
      }
      const decl = relatedDeclaration(program, target);
      if (decl?.kind !== SyntaxKind.AliasStatement || decl.templateParameters.length ||
          decl.value.kind !== SyntaxKind.TypeReference || decl.value.arguments.length) break;
      target = decl.value.target;
    }
    for (const ref of path) models.set(ref, model);
    return model ?? type;
  };
}

function declarationNode(type: tsp.Type) {
  const mapper: (tsp.TypeMapper & { source?: { node?: Node } }) | undefined =
    "templateMapper" in type ? type.templateMapper : undefined;
  return mapper?.source?.node ?? type.node;
}

const numericConstraints = [
  ["minValue", tsp.getMinValueAsNumeric], ["maxValue", tsp.getMaxValueAsNumeric],
  ["minValueExclusive", tsp.getMinValueExclusiveAsNumeric], ["maxValueExclusive", tsp.getMaxValueExclusiveAsNumeric],
  ["minItems", tsp.getMinItemsAsNumeric], ["maxItems", tsp.getMaxItemsAsNumeric],
  ["minLength", tsp.getMinLengthAsNumeric], ["maxLength", tsp.getMaxLengthAsNumeric],
] as const;

type ConstrainedType = tsp.Model | tsp.Scalar | tsp.ModelProperty;
type LiteralCache = Map<Node, tsp.Numeric | undefined>;
const isValueBound = (name: string): name is ValueBound => name.includes("Value");

// В TypeSpec 1.19 смежные int64 и uint64 иногда делят тип литерала
// из-за ключа кэша JS number. Идём по связанным символам, включая using,
// до исходного литерала и запоминаем результат для всей цепочки const.
function boundLiteral(program: tsp.Program, node: Node | undefined, cache: LiteralCache) {
  const path = new Set<Node>();
  while (node?.kind === SyntaxKind.TypeReference && !cache.has(node) && !path.has(node)) {
    path.add(node);
    const decl = relatedDeclaration(program, node.target);
    node = decl?.kind === SyntaxKind.ConstStatement ? decl.value : undefined;
  }
  const literal = node?.kind === SyntaxKind.NumericLiteral ? tsp.Numeric(node.valueAsString) : node && cache.get(node);
  for (const ref of path) cache.set(ref, literal);
  return literal;
}

function constraints(program: tsp.Program, type: ConstrainedType, invalid: (name: string) => void,
    literals: LiteralCache): Constraints {
  const entries: Constraints = {};
  for (const [name, get] of numericConstraints) {
    const bound = get(program, type);
    if (bound === undefined) continue;
    const arg = type.decorators?.find(d => d.definition?.name === "@" + name &&
      d.definition.namespace?.name === "TypeSpec")?.args[0]?.node;
    const original = boundLiteral(program, arg, literals);
    const value = original ?? bound;
    if (value.isInteger) {
      const text = value.toString();
      const number = parseInteger(text);
      if (number === undefined) invalid(name);
      else if (typeof number === "number" && Number.isSafeInteger(number)) entries[name] = number;
      else if (original && isValueBound(name)) (entries.exactBounds ??= {})[name] = text;
      else invalid(name);
    } else {
      const number = value.asNumber();
      if (number === null) invalid(name);
      else entries[name] = number;
    }
  }
  const pattern = tsp.getPattern(program, type);
  if (pattern !== undefined) entries.pattern = pattern;
  return entries;
}

export function constraintReader(program: tsp.Program, source: SourceOf, diagnostics: Diagnostic[]) {
  const invalidPatterns = new Set<string>(), literals: LiteralCache = new Map();
  return function checked(type: ConstrainedType, id: string): Constraints {
    const schema = constraints(program, type, name => diagnostics.push({
      code: "numeric-bound-limit", severity: "error", source: source(type),
      message: id + " — значение @" + name + " вне поддерживаемой точности",
    }), literals);
    if (schema.pattern !== undefined) {
      try {
        new RegExp(schema.pattern, "u");
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        const loc = source(type), key = JSON.stringify(loc ?? id);
        if (!invalidPatterns.has(key)) diagnostics.push({
          code: "invalid-pattern", severity: "error", source: loc,
          message: "Некорректный @pattern у " + id + " в режиме Unicode — " + error.message,
        });
        invalidPatterns.add(key);
      }
    }
    return schema;
  };
}

const maxName = 65_536;
export class TypeLimit extends Error {
  node?: Node;
  constructor(message: string, type: tsp.Type, fallback?: Node) {
    super(message);
    this.node = declarationNode(type) ?? fallback;
  }

  diagnostic(root: string): Diagnostic {
    const path: string[] = [];
    for (let n = this.node; n && n.kind !== SyntaxKind.TypeSpecScript; n = n.parent) {
      if ("id" in n && n.kind !== SyntaxKind.MemberExpression && n.id?.sv) path.unshift(n.id.sv);
    }
    const context = path.length ? " в объявлении " + path.join(".") : "";
    return {severity: "error", code: "TYPESPEC_LIMIT", message: this.message + context,
      source: location(root, this.node)};
  }
}

export function typeNames(program: tsp.Program, source: SourceOf, parameterTypes: Map<tsp.Type, string>) {
  // getTypeName не показывает необязательность и ограничения полей
  // анонимной модели. У двух разных форм не должно быть общего узла.
  const names = new Map<tsp.Type, string>(), pendingNames = new Set<tsp.Type>();
  const includesUnion = new Set<tsp.Type>(), shortened = new Set<tsp.Type>();
  const interfaceNames = new Map<string, string>();

  // В выражении внутри псевдонима mapper.args включает промежуточные
  // подстановки других шаблонов. Для имени и ссылок нужны только аргументы
  // параметров, объявленных вокруг самого выражения.
  const expressionArgs = new Map<tsp.Model, tsp.Entity[]>();
  function typeArguments(type: tsp.TemplatedType): readonly tsp.Entity[] {
    const mapper = type.templateMapper;
    if (!mapper || type.kind !== "Model" || type.name || !type.node) return mapper?.args ?? [];
    const known = expressionArgs.get(type);
    if (known) return known;
    const scopes: (readonly TemplateParameterDeclarationNode[])[] = [], args: tsp.Entity[] = [];
    for (let n: Node | undefined = type.node.parent; n; n = n.parent) {
      if ("templateParameters" in n && n.templateParameters?.length) scopes.push(n.templateParameters);
    }
    for (const params of scopes.reverse()) for (const p of params) {
      const formal = program.checker.getTypeForNode(p);
      if (formal.kind !== "TemplateParameter") continue;
      const value = mapper.getMappedType(formal);
      if (value !== formal) args.push(value);
    }
    expressionArgs.set(type, args);
    return args;
  }

  function reference(type: tsp.Type, fallback?: Node): string {
    const known = parameterTypes.get(type) ?? names.get(type);
    if (known !== undefined) return known;
    if (pendingNames.has(type) || pendingNames.size >= 256) {
      throw new TypeLimit("Слишком глубокий или циклический идентификатор типа", type, fallback);
    }
    pendingNames.add(type);
    try {
      const name = buildName(type);
      if (name.length > maxName) throw new TypeLimit("Слишком длинный идентификатор типа", type, fallback);
      names.set(type, name);
      return name;
    } finally {
      pendingNames.delete(type);
    }
  }

  function joined(type: tsp.Type, parts: string[], sep: string, prefix = "", suffix = "") {
    let size = prefix.length + suffix.length + Math.max(0, parts.length - 1) * sep.length;
    for (const part of parts) size += part.length;
    if (size <= maxName) return prefix + parts.join(sep) + suffix;
    if (!includesUnion.has(type)) throw new TypeLimit("Слишком длинный идентификатор типа", type);

    // Не разворачиваем общие поддеревья. Границы частей важны даже
    // при наличии разделителя внутри строки или вложенного объединения.
    shortened.add(type);
    const hash = createHash("sha256");
    const add = (part: string) => hash.update(part.length + ":").update(part, "utf16le");
    for (const part of [type.kind, prefix, sep, suffix]) add(part);
    for (const part of parts) add(part);
    return (type.kind === "Union" && !type.name ? "union:" : "type:") + hash.digest("hex");
  }

  // В старых адресах методов TypeSpec печатает анонимные аргументы
  // целиком, но опускает ? и ограничения. Сохраняем такой адрес только
  // при единственной специализации, до регистрации первого метода.
  function nameInterfaces(roots: Iterable<tsp.Interface>) {
    const interfaces = new Set(roots), candidates = new Map<string, string | null>();
    for (const type of interfaces) {
      for (const base of type.sourceInterfaces) interfaces.add(base);
      if (!type.templateMapper) continue;
      const id = reference(type);
      if (shortened.has(type)) continue;
      const original = typeName(type);
      if (original.length > maxName) continue;
      const known = candidates.get(original);
      candidates.set(original, known === undefined || known === id ? id : null);
    }
    for (const [original, id] of candidates) {
      if (id !== null && id !== original) interfaceNames.set(id, original);
    }
    if (interfaceNames.size) names.clear();
  }

  function buildName(type: tsp.Type): string {
    const child = (part: tsp.Type) => {
      const id = reference(part, declarationNode(type));
      if (includesUnion.has(part)) includesUnion.add(type);
      if (shortened.has(part)) shortened.add(type);
      return id;
    };
    if (type.kind === "UnionVariant") return child(type.type);
    if (type.kind === "Union" && !type.name) {
      includesUnion.add(type);
      return joined(type, Array.from(type.variants.values(), v => child(v.type)), " | ");
    }
    if (type.kind === "Tuple") return joined(type, type.values.map(child), ", ", "[", "]");
    if (type.kind === "Operation" && type.interface?.templateMapper) {
      return joined(type, [child(type.interface), tsp.getTypeName(type, {nameOnly: true})], ".");
    }
    if (type.kind !== "Model" && type.kind !== "Union" &&
        !(type.kind === "Interface" && type.templateMapper)) return typeName(type);
    const args = typeArguments(type).map(arg =>
      arg.entityKind === "Type" ? child(arg) : tsp.getEntityName(arg));
    const specialize = (base: string) => args.length ? joined(type, args, ", ", base + "<", ">") : base;
    if (type.kind === "Union") {
      const params = type.node && "templateParameters" in type.node
        ? type.node.templateParameters.map(p => p.id.sv) : [];
      return args.length ? specialize(typeName(type)) :
        typeName(type) + (params.length ? "<" + params.join(", ") + ">" : "");
    }
    if (!type.name && type.node) {
      const decl = type.node.parent;
      if (decl?.kind === SyntaxKind.AliasStatement) {
        return specialize([type.namespace && typeName(type.namespace), decl.id.sv].filter(Boolean).join("."));
      }
      const loc = source(type);
      if (loc) return specialize("anonymous:" + encodeURIComponent(loc.file) + ":" + loc.line + ":" + loc.column);
    }
    if (type.kind === "Model" && type.name === "Array" && tsp.isArrayModelType(type) &&
        type.namespace && tsp.isStdNamespace(type.namespace)) {
      const element = type.indexer.value;
      const name = args[0] ?? child(element);
      const wrap = element.kind === "Union" && !element.name;
      return joined(type, [name], "", wrap ? "(" : "", wrap ? ")[]" : "[]");
    }
    if (args.length && type.name) {
      // Не раскрываем аргументы ещё раз внутри getTypeName.
      const name = specialize(typeName({ ...type, templateMapper: undefined }).split("<", 1)[0]);
      return type.kind === "Interface" ? interfaceNames.get(name) ?? name : name;
    }
    return typeName(type);
  }

  return { names, reference, joined, typeArguments, nameInterfaces };
}
