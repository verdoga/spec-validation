import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import * as tsp from "@typespec/compiler";
import { SyntaxKind, visitChildren } from "@typespec/compiler/ast";
import { MultiDirectedGraph } from "graphology";
import { ruleKey } from "./decorators.mjs";

const unix = path => path.split(sep).join("/");
const packageRoot = fileURLToPath(new URL("../", import.meta.url));

// Виртуальное подключение только своего пакета. Файлы проверяемого
// проекта не дополняются зависимостями, каталог node_modules не создаётся.
export function contractHost(root, host = tsp.NodeHost) {
  const virtual = join(root, "node_modules", "@spec-validation", "contracts");
  const map = file => {
    const path = resolve(file);
    return path === virtual || path.startsWith(virtual + sep)
      ? unix(join(packageRoot, relative(virtual, path))) : file;
  };
  return {
    ...host,
    readFile: file => host.readFile(map(file)),
    stat: file => host.stat(map(file)),
    realpath: file => host.realpath(map(file)),
  };
}

function location(root, target) {
  if (!target || target === tsp.NoTarget) return;
  const loc = tsp.getSourceLocation(target);
  if (!loc?.file || loc.isSynthetic) return;
  const { line, character } = loc.file.getLineAndCharacterOfPosition(loc.pos);
  return { file: unix(relative(root, loc.file.path)), line: line + 1, column: character + 1 };
}

function typeName(type) {
  if (type.kind === "String") return JSON.stringify(type.value);
  if (type.kind === "UnionVariant") return typeName(type.type);
  return tsp.getTypeName(type);
}

const standard = {
  minValue: tsp.getMinValue, maxValue: tsp.getMaxValue,
  minValueExclusive: tsp.getMinValueExclusive, maxValueExclusive: tsp.getMaxValueExclusive,
  minItems: tsp.getMinItems, maxItems: tsp.getMaxItems,
  minLength: tsp.getMinLength, maxLength: tsp.getMaxLength, pattern: tsp.getPattern,
};

function constraints(program, type) {
  const entries = [];
  for (const [name, get] of Object.entries(standard)) {
    const value = get(program, type);
    if (value !== undefined) entries.push([name, value]);
  }
  return Object.fromEntries(entries);
}

function literal(value) {
  if (tsp.isNumeric(value)) value = value.asNumber();
  if (typeof value !== "number" || !Number.isFinite(value) ||
      (Number.isInteger(value) && !Number.isSafeInteger(value))) {
    throw new Error("Число нельзя точно представить в JSON");
  }
  return value;
}

function condition(value) {
  if (value?.valueKind === "EnumValue" && value.value?.kind === "EnumMember") return typeName(value.value);
  if (tsp.isNumeric(value) || typeof value === "number") return literal(value);
  if (Array.isArray(value)) return value.map(condition);
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (value?.entityKind === "Value" || !value || typeof value !== "object") {
    throw new Error("В условии допустимы только JSON-значения");
  }
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, condition(v)]));
}

function options(model, path = new Set(), reference = typeName) {
  if (path.has(model)) throw new Error("Циклический объект в параметрах правила");
  const visited = new Set(path).add(model);
  const fields = [];
  for (const p of tsp.walkPropertiesInherited(model)) {
    if (p.optional) throw new Error("Параметр правила должен быть задан явно — " + p.name);
    const t = p.type;
    const value = p.name === "on" ? reference(t) : optionValue(t, visited);
    fields.push([p.name, value]);
  }
  return Object.fromEntries(fields);
}

function optionValue(type, path) {
  switch (type.kind) {
    case "String": case "Boolean": return type.value;
    case "Number": return literal(type.numericValue ?? type.value);
    case "Tuple": return type.values.map(x => optionValue(x, path));
    case "Model": return options(type, path);
    case "Intrinsic": if (type.name === "null") return null;
  }
  return typeName(type);
}

const optionIndex = { protocol: 2, call: 2, transition: 3, flow: 4, derive: 5 };
function normalize({kind, args}, reference) {
  return args.map((arg, i) => {
    if (i === optionIndex[kind]) return options(arg, new Set(), reference);
    if (arg?.entityKind === "Type") return reference(arg);
    return condition(arg);
  });
}

function extract(program, root, ir) {
  const graph = ir.structural;
  const seen = new Set();
  const links = new Set();
  const descriptions = new Map();
  const opNames = new Map();
  const parameterTypes = new Map();
  const groups = new Map();
  const templates = new Map();
  const declarations = [];
  const source = type => location(root, type);
  const local = type => type?.node && tsp.getLocationContext(program, type).type === "project";
  const invalidPatterns = new Set();
  function checked(type, id) {
    const schema = constraints(program, type);
    if (schema.pattern !== undefined) {
      try {
        new RegExp(schema.pattern, "u");
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        const loc = source(type), key = JSON.stringify(loc ?? id);
        if (!invalidPatterns.has(key)) ir.diagnostics.push({
          code: "invalid-pattern", severity: "error", source: loc,
          message: "Некорректный @pattern у " + id + " в режиме Unicode — " + error.message,
        });
        invalidPatterns.add(key);
      }
    }
    return schema;
  }

  // getTypeName не показывает необязательность и ограничения полей
  // анонимной модели. У двух разных форм не должно быть общего узла.
  function reference(type) {
    if (parameterTypes.has(type)) return parameterTypes.get(type);
    if (type.kind === "UnionVariant") return reference(type.type);
    if (type.kind === "Union" && !type.name) {
      return [...type.variants.values()].map(v => reference(v.type)).join(" | ");
    }
    if (type.kind === "Tuple") return "[" + type.values.map(reference).join(", ") + "]";
    if (type.kind !== "Model" && type.kind !== "Union") return typeName(type);
    const args = type.templateMapper?.args.map(arg =>
      arg.entityKind === "Type" ? reference(arg) : tsp.getEntityName(arg)) ?? [];
    const suffix = args.length ? "<" + args.join(", ") + ">" : "";
    if (type.kind === "Union") {
      const params = type.node?.templateParameters?.map(p => p.id.sv) ?? [];
      return typeName(type) + (suffix || (params.length ? "<" + params.join(", ") + ">" : ""));
    }
    if (!type.name && type.node) {
      const decl = type.node.parent;
      if (decl?.kind === SyntaxKind.AliasStatement) {
        return [type.namespace && typeName(type.namespace), decl.id.sv].filter(Boolean).join(".") + suffix;
      }
      const loc = source(type);
      if (loc) return "anonymous:" + encodeURIComponent(loc.file) + ":" + loc.line + ":" + loc.column + suffix;
    }
    if (type.name === "Array" && tsp.isArrayModelType(type) && tsp.isStdNamespace(type.namespace)) {
      const element = type.indexer.value;
      const name = args[0] ?? reference(element);
      return (element.kind === "Union" && !element.name ? "(" + name + ")" : name) + "[]";
    }
    if (args.length && type.name) return typeName(type).split("<",1)[0] + suffix;
    return typeName(type);
  }

  function node(id, kind, attrs = {}) {
    if (id) graph.mergeNode(id, {kind, ...attrs});
  }
  function edge(from, kind, to) {
    if (!from || !to) return;
    const key = JSON.stringify([from, kind, to]);
    if (links.has(key)) return;
    links.add(key);
    graph.mergeDirectedEdgeWithKey(key, from, to, {kind});
  }

  // Сначала регистрируем именно объявления. Наследующая поверхность
  // ссылается на тот же узел, без дубликата в знаменателе покрытия.
  function collect(ns) {
    for (const section of ["scalars", "models", "unions", "enums", "interfaces", "operations"]) {
      for (const decl of ns[section].values()) {
        if (!local(decl)) continue;
        declarations.push(decl);
        for (const op of decl.kind === "Interface" ? decl.operations.values() : [decl]) {
          if (op.kind !== "Operation") continue;
          if (tsp.isTemplateDeclaration(op) || tsp.isTemplateDeclaration(op.interface ?? op)) {
            templates.set(op.node, op);
            continue;
          }
          const args = op.templateMapper?.args.map(arg =>
            arg.entityKind === "Type" ? reference(arg) : tsp.getEntityName(arg)) ?? [];
          const key = JSON.stringify([source(op), args]);
          if (!groups.has(key)) groups.set(key, []);
          groups.get(key).push(op);
        }
      }
    }
    for (const child of ns.namespaces.values()) collect(child);
  }
  collect(program.getGlobalNamespaceType());

  function depth(op) {
    if (!op.interface || op.node.parent === op.interface.node) return 0;
    const parents = op.interface.sourceInterfaces
      .map(i => i.operations.get(op.name)).filter(parent => parent?.node === op.node);
    return 1 + Math.min(...parents.map(depth));
  }
  const concrete = [];
  for (const group of groups.values()) {
    const [original] = group.sort((a,b) => depth(a) - depth(b) || typeName(a).localeCompare(typeName(b)));
    concrete.push(original);
    for (const op of group) {
      opNames.set(typeName(op), typeName(original));
      parameterTypes.set(op.parameters, typeName(original) + "::parameters");
      for (const iface of op.interface?.sourceInterfaces ?? []) {
        const baseOp = iface.operations.get(op.name);
        if (baseOp?.node === op.node) opNames.set(typeName(baseOp), typeName(original));
      }
    }
  }
  ir.operationAliases = Object.fromEntries(opNames);

  function namespace(ns) {
    if (!ns?.name) return "";
    const id = typeName(ns);
    if (!graph.hasNode(id) || !graph.getNodeAttribute(id, "kind")) {
      node(id, "Namespace");
      edge(namespace(ns.namespace), "contains", id);
    }
    return id;
  }

  function parameter(p, owner, isArg) {
    const key = owner + (isArg ? "::parameters." : ".") + p.name;
    const details = { name: p.name, optional: p.optional, type: visit(p.type), ...checked(p, key) };
    node(key, isArg ? "Parameter" : "Property", {...details, source: source(p)});
    edge(owner, isArg ? "hasParameter" : "hasProperty", key);
    edge(key, "hasType", details.type);
    return details;
  }

  function visit(type) {
    if (type.kind === "Operation") return opNames.get(typeName(type)) ?? typeName(type);
    const id = reference(type);
    if (seen.has(id)) return id;
    seen.add(id);
    const item = {id, kind: type.kind};
    if (local(type)) item.source = source(type);
    node(id, type.kind);
    // Учитываем ссылочные циклы до спуска к полям.
    switch (type.kind) {
      case "Scalar": {
        if (type.baseScalar) {
          item.base = visit(type.baseScalar);
          edge(id, "extends", item.base);
        }
        Object.assign(item, checked(type, id));
        break;
      }
      case "Model": {
        Object.assign(item, checked(type, id));
        if (type.baseModel) {
          item.base = visit(type.baseModel);
          edge(id, "extends", item.base);
          // У наследника массива TypeSpec оставляет индексатор на предке.
          const base = descriptions.get(item.base);
          if (!type.indexer && type.properties.size === 0 && base?.kind === "Array") {
            item.kind = "Array";
            item.element = base.element;
            edge(id, "element", item.element);
          }
        }
        if (type.sourceModel) edge(id, "is", visit(type.sourceModel));
        if (type.indexer?.value) {
          item.kind = tsp.isArrayModelType(type) ? "Array" : "Record";
          item.element = visit(type.indexer.value);
          edge(id, "element", item.element);
        }
        if (item.kind !== "Array") {
          item.properties = [...tsp.walkPropertiesInherited(type)].map(p => parameter(p, id, false));
          if (tsp.isErrorModel(program, type)) item.error = true;
        }
        if (type.templateMapper) {
          const declaration = type.namespace?.models.get(type.name);
          if (declaration && local(declaration)) edge(id, "specializes", visit(declaration));
          for (const arg of type.templateMapper.args) {
            if (arg.entityKind === "Type") edge(id, "references", visit(arg));
          }
        }
        break;
      }
      case "Union": {
        item.variants = [...type.variants.values()].map(v => visit(v.type));
        for (const variant of item.variants) edge(id, "hasVariant", variant);
        if (type.templateMapper) {
          const declaration = type.namespace?.unions.get(type.name);
          if (declaration && local(declaration)) edge(id, "specializes", visit(declaration));
        }
        break;
      }
      case "Tuple": {
        item.elements = type.values.map(visit);
        for (const value of item.elements) edge(id, "element", value);
        break;
      }
      case "Enum": {
        const members = [...type.members.values()];
        item.members = members.map(typeName);
        item.values = members.map(m => m.value ?? m.name);
        for (const m of members) {
          node(typeName(m), "EnumMember", {value: m.value ?? m.name});
          edge(id, "hasMember", typeName(m));
        }
        break;
      }
      case "Interface": {
        for (const base of type.sourceInterfaces) edge(id, "extends", visit(base));
        for (const op of type.operations.values()) {
          const canonical = visit(op);
          edge(id, typeName(op) === canonical ? "declares" : "inherits", canonical);
        }
        break;
      }
      default: return id;
    }
    descriptions.set(id, item);
    node(id, item.kind, item);
    return id;
  }

  for (const decl of declarations) {
    const id = visit(decl);
    edge(namespace(decl.namespace), decl.kind === "Operation" ? "declares" : "contains", id);
  }

  function outcomes(type, visited = new Set()) {
    if (type.kind !== "Union") return [type];
    if (visited.has(type)) return [];
    visited.add(type);
    return [...type.variants.values()].flatMap(v => outcomes(v.type, visited));
  }
  for (const op of [...templates.values(), ...concrete]) {
    const id = typeName(op);
    const parameters = [...op.parameters.properties.values()].map(p => parameter(p, id, true));
    const returns = [...new Set(outcomes(op.returnType).map(visit))];
    const record = {id, parameters, returns, source: source(op)};
    if (templates.get(op.node) !== op) {
      ir.operations.push(record);
      if (templates.has(op.node)) edge(id, "specializes", typeName(templates.get(op.node)));
    }
    node(id, templates.get(op.node) === op ? "OperationTemplate" : "Operation", record);
    edge(id, "returnType", visit(op.returnType));
    for (const value of returns) {
      edge(id, "returns", value);
      if (descriptions.get(value)?.error) edge(id, "mayReturnError", value);
    }
    if (op.sourceOperation) edge(id, "specializes", visit(op.sourceOperation));
  }
  for (const script of program.sourceFiles.values()) {
    if (program.getSourceFileLocationContext(script.file).type !== "project") continue;
    function alias(n) {
      if (n.kind === SyntaxKind.AliasStatement && !n.templateParameters.length) {
        const symbol = program.checker.getTypeForNode(n);
        if (!symbol || !symbol.kind) return;
        const id = "alias:" + n.id.sv + "@" + unix(relative(root, script.file.path)) + "#" + n.pos;
        node(id, "Alias", {name: n.id.sv, source: source(n)});
        edge(id, "references", visit(symbol));
      }
      visitChildren(n, alias);
    }
    alias(script);
  }
  ir.types = [...descriptions.values()];

  // TypeSpec выдаёт свойство исходного шаблона даже для
  // Specialization.op::parameters.x. Восстанавливаем конкретную
  // операцию из узла ссылки, сохранив область видимости импорта.
  function resolveParameter(arg, ref) {
    const member = ref?.target?.base;
    if (member?.selector !== "::" || member.id.sv !== "parameters") return typeName(arg);
    const op = program.checker.getTypeForNode({
      kind: SyntaxKind.TypeReference, target: member.base, arguments: [],
      parent: ref.parent, pos: ref.pos, end: member.base.end, flags: ref.flags,
    });
    return op.kind === "Operation" ? visit(op) + "::parameters." + arg.name : typeName(arg);
  }

  const rules = new Map();
  for (const [target, records] of program.stateMap(ruleKey)) {
    const owner = opNames.get(typeName(target)) ?? typeName(target);
    for (const record of records) {
      const loc = source(record.node) ?? source(target);
      try {
        const args = normalize(record, reference);
        for (const [i, arg] of record.args.entries()) {
          if (arg?.kind === "Operation") args[i] = visit(arg);
          if (arg?.kind === "ModelProperty") args[i] = resolveParameter(arg, record.node.arguments[i]);
          if (i === 2 && record.kind === "call" && args[i].parameter !== undefined) {
            const p = [...tsp.walkPropertiesInherited(arg)].find(p => p.name === "parameter");
            if (p?.type.kind !== "ModelProperty") throw new Error("Параметр цикла должен ссылаться на параметр операции");
            args[i].parameter = resolveParameter(p.type, p.node?.value);
          }
        }
        const id = owner + "@" + record.kind + ":" + loc.file + ":" + loc.line + ":" + loc.column;
        if (!rules.has(id)) rules.set(id, {id, owner, kind: record.kind, args, source: loc});
      } catch (error) {
        ir.diagnostics.push({code: "contract-argument", severity: "error", message: error.message, source: loc});
      }
    }
  }
  ir.rules = [...rules.values()].sort((a,b) => a.source.file.localeCompare(b.source.file) ||
    a.source.line - b.source.line || a.source.column - b.source.column);
}

/** Компиляция точек входа одной программой, без записи файлов. */
export async function compileSpec({root, entries}) {
  root = await realpath(root);
  if (!Array.isArray(entries) || !entries.length) throw new TypeError("Не заданы точки входа TypeSpec");
  const lines = [];
  for (const entry of [...new Set(entries)].sort()) {
    const path = await realpath(resolve(root, entry));
    const rel = relative(root, path);
    if (rel.split(sep)[0] === ".." || isAbsolute(rel) || !path.endsWith(".tsp") || !(await stat(path)).isFile()) {
      throw new TypeError("Точка входа должна быть файлом .tsp внутри корня — " + entry);
    }
    lines.push("import " + JSON.stringify(unix(path)) + ";");
  }

  const virtual = unix(join(root, "spec-contracts-" + randomUUID() + ".tsp"));
  const file = tsp.createSourceFile(lines.join("\n"), virtual);
  const base = contractHost(root);
  const host = {
    ...base,
    readFile: p => p === virtual ? file : base.readFile(p),
    realpath: p => p === virtual ? virtual : base.realpath(p),
    stat: p => p === virtual ? {isFile: () => true, isDirectory: () => false} : base.stat(p),
  };
  const empty = diagnostics => ({operations: [], operationAliases: {}, types: [], rules: [],
    diagnostics, structural: new MultiDirectedGraph()});
  try {
    const program = await tsp.compile(host, virtual, {noEmit: true});
    const ir = empty(program.diagnostics.map(({code, severity, message, target}) => ({
      code, severity, message, source: location(root, target),
    })));
    if (!program.hasError()) extract(program, root, ir);
    return ir;
  } catch (error) {
    if (!(error instanceof RangeError && /call stack/i.test(error.message))) throw error;
    return empty([{severity:"error", code:"TYPESPEC_DEPTH",
      message:"Глубина вложенных ссылок при компиляции или извлечении модели превысила стек Node.js. Проверьте цепочки типов и циклические зависимости."}]);
  }
}
