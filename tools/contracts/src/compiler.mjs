import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import * as tsp from "@typespec/compiler";
import { SyntaxKind, visitChildren } from "@typespec/compiler/ast";
import { MultiDirectedGraph } from "graphology";
import { ruleKey } from "./decorators.mjs";
import { parseInteger } from "./exact.mjs";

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
  minValue: tsp.getMinValueAsNumeric, maxValue: tsp.getMaxValueAsNumeric,
  minValueExclusive: tsp.getMinValueExclusiveAsNumeric, maxValueExclusive: tsp.getMaxValueExclusiveAsNumeric,
  minItems: tsp.getMinItemsAsNumeric, maxItems: tsp.getMaxItemsAsNumeric,
  minLength: tsp.getMinLengthAsNumeric, maxLength: tsp.getMaxLengthAsNumeric, pattern: tsp.getPattern,
};

// В TypeSpec 1.19 смежные int64 и uint64 иногда делят тип литерала
// из-за ключа кэша JS number. Идём по связанным символам, включая using,
// до исходного литерала и запоминаем результат для всей цепочки const.
function boundLiteral(program, node, cache) {
  const path = new Set();
  while (node?.kind === SyntaxKind.TypeReference && !cache.has(node) && !path.has(node)) {
    path.add(node);
    const id = node.target.kind === SyntaxKind.MemberExpression ? node.target.id : node.target;
    const symbols = program.checker.resolveRelatedSymbols(id);
    const decl = symbols?.length === 1 ? symbols[0].declarations[0] : undefined;
    node = decl?.kind === SyntaxKind.ConstStatement ? decl.value : undefined;
  }
  const literal = node?.kind === SyntaxKind.NumericLiteral ? tsp.Numeric(node.valueAsString) : cache.get(node);
  for (const ref of path) cache.set(ref, literal);
  return literal;
}

function constraints(program, type, invalid, literals) {
  const entries = {};
  for (const [name, get] of Object.entries(standard)) {
    let value = get(program, type);
    if (value === undefined) continue;
    if (tsp.isNumeric(value)) {
      const arg = type.decorators?.find(d => d.definition?.name === "@" + name &&
        d.definition.namespace?.name === "TypeSpec")?.args[0]?.node;
      const original = boundLiteral(program, arg, literals);
      if (original) value = original;
      if (value.isInteger) {
        const text = value.toString();
        value = parseInteger(text);
        if (value === undefined) { invalid(name); continue; }
        if (!Number.isSafeInteger(value)) {
          if (!original || !name.includes("Value")) { invalid(name); continue; }
          (entries.exactBounds ??= {})[name] = text;
          continue;
        }
      } else {
        value = value.asNumber();
        if (value === null) { invalid(name); continue; }
      }
    }
    entries[name] = value;
  }
  return entries;
}

function literal(value) {
  if (tsp.isNumeric(value)) value = value.asNumber();
  if (typeof value !== "number" || !Number.isFinite(value) ||
      (Number.isInteger(value) && !Number.isSafeInteger(value))) {
    throw new Error("Число нельзя точно представить в JSON");
  }
  return value;
}

const optionIndex = { protocol: 2, call: 2, transition: 3, flow: 4, derive: 5, inputFlow: 3, returnFlow: 3 };
function normalize({kind, args}, reference) {
  // Число узлов считаем с повторами. Модель, вложенная в два поля на
  // каждом уровне, даёт экспоненциальный JSON даже при малой глубине.
  const path = new Set();
  let remaining = 100_000, textLeft = 16_777_216;
  function text(value) {
    if ((textLeft -= value.length) < 0) throw new Error("Превышен размер текста аргумента правила");
    return value;
  }
  function convert(value, option = false, depth = 0) {
    if (--remaining < 0 || depth > 256) throw new Error("Превышен размер или глубина аргумента правила");
    if (typeof value === "string") return text(value);
    if (value === null || typeof value === "boolean") return value;
    if (value?.valueKind === "EnumValue" && value.value?.kind === "EnumMember") return text(typeName(value.value));
    if (tsp.isNumeric(value) || typeof value === "number") return literal(value);
    if (option) {
      switch (value.kind) {
        case "String": return text(value.value);
        case "Boolean": return value.value;
        case "Number": return literal(value.numericValue ?? value.value);
        case "Intrinsic": if (value.name === "null") return null;
          return typeName(value);
        case "Model": case "Tuple": break;
        default: return text(typeName(value));
      }
    } else if (value?.entityKind === "Value" || !value || typeof value !== "object") {
      throw new Error("В условии допустимы только JSON-значения");
    }
    if (path.has(value)) throw new Error("Циклический объект в параметрах правила");
    path.add(value);
    const child = v => convert(v, option, depth + 1);
    const items = option ? value.kind === "Tuple" && value.values : Array.isArray(value) && value;
    let result;
    if (items) {
      if (items.length > remaining) throw new Error("Превышен размер аргумента правила");
      result = items.map(child);
    } else if (option) {
      const fields = [];
      for (const p of tsp.walkPropertiesInherited(value)) {
        if (p.optional) throw new Error("Параметр правила должен быть задан явно — " + p.name);
        fields.push([text(p.name), p.name === "on" ? text(reference(p.type)) : child(p.type)]);
      }
      result = Object.fromEntries(fields);
    } else {
      const keys = Object.keys(value);
      if (keys.length > remaining) throw new Error("Превышен размер аргумента правила");
      result = Object.fromEntries(keys.map(k => [text(k), child(value[k])]));
    }
    path.delete(value);
    return result;
  }

  return args.map((arg, i) => {
    if (i === optionIndex[kind]) return convert(arg, true);
    if (arg?.entityKind === "Type") return reference(arg);
    return convert(arg);
  });
}

class TypeLimit extends Error {}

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
  const invalidPatterns = new Set(), literals = new Map();
  function checked(type, id) {
    const schema = constraints(program, type, name => ir.diagnostics.push({
      code: "numeric-bound-limit", severity: "error", source: source(type),
      message: id + " — значение @" + name + " вне поддерживаемой точности",
    }), literals);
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
  const names = new Map(), pendingNames = new Set();
  function reference(type) {
    if (parameterTypes.has(type)) return parameterTypes.get(type);
    if (names.has(type)) return names.get(type);
    if (pendingNames.has(type) || pendingNames.size >= 256) {
      throw new TypeLimit("Слишком глубокий или циклический идентификатор типа");
    }
    pendingNames.add(type);
    try {
      const name = buildName(type);
      if (name.length > 65_536) throw new TypeLimit("Слишком длинный идентификатор типа");
      names.set(type, name);
      return name;
    } finally {
      pendingNames.delete(type);
    }
  }

  function joined(parts, sep) {
    let size = 0;
    for (const part of parts) {
      size += part.length + sep.length;
      if (size - sep.length > 65_536) throw new TypeLimit("Слишком длинный идентификатор типа");
    }
    return parts.join(sep);
  }

  function buildName(type) {
    if (type.kind === "UnionVariant") return reference(type.type);
    if (type.kind === "Union" && !type.name) {
      return joined([...type.variants.values()].map(v => reference(v.type)), " | ");
    }
    if (type.kind === "Tuple") return "[" + joined(type.values.map(reference), ", ") + "]";
    if (type.kind !== "Model" && type.kind !== "Union") return typeName(type);
    const args = type.templateMapper?.args.map(arg =>
      arg.entityKind === "Type" ? reference(arg) : tsp.getEntityName(arg)) ?? [];
    const suffix = args.length ? "<" + joined(args, ", ") + ">" : "";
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
    if (args.length && type.name) {
      // Не раскрываем аргументы ещё раз внутри getTypeName.
      return typeName({ ...type, templateMapper: undefined }).split("<", 1)[0] + suffix;
    }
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
  }
  const namespaces = [program.getGlobalNamespaceType()];
  while (namespaces.length) {
    const ns = namespaces.pop();
    collect(ns);
    for (const child of [...ns.namespaces.values()].reverse()) namespaces.push(child);
  }

  // Метод может быть унаследован через несколько поверхностей. Каждую
  // ступень рассматриваем один раз, независимо от порядка объявлений.
  const depths = new Map();
  function depth(op) {
    const stack = [op];
    while (stack.length) {
      const current = stack.at(-1);
      if (!depths.has(current)) {
        if (!current.interface || current.node.parent === current.interface.node) {
          depths.set(current, 0);
        } else {
          let closest = Infinity, added = false;
          for (const base of current.interface.sourceInterfaces) {
            const parent = base.operations.get(current.name);
            if (parent?.node !== current.node) continue;
            if (depths.has(parent)) closest = Math.min(closest, depths.get(parent));
            else { stack.push(parent); added = true; }
          }
          if (added) continue;
          depths.set(current, closest + 1);
        }
      }
      stack.pop();
    }
    return depths.get(op);
  }
  const concrete = [];
  for (const group of groups.values()) {
    let original = group[0];
    for (let i = 1; i < group.length; i++) {
      const op = group[i], distance = depth(op), best = depth(original);
      if (distance < best || distance === best && typeName(op).localeCompare(typeName(original)) < 0) original = op;
    }
    concrete.push(original);
    const canonical = typeName(original);
    for (const op of group) {
      opNames.set(typeName(op), canonical);
      parameterTypes.set(op.parameters, canonical + "::parameters");
      for (const iface of op.interface?.sourceInterfaces ?? []) {
        const baseOp = iface.operations.get(op.name);
        if (baseOp?.node === op.node) opNames.set(typeName(baseOp), canonical);
      }
    }
  }
  ir.operationAliases = Object.fromEntries(opNames);

  function namespace(ns) {
    if (!ns?.name) return "";
    const id = typeName(ns);
    if (!graph.hasNode(id) || !graph.getNodeAttribute(id, "kind")) {
      let child = id;
      while (true) {
        node(child, "Namespace");
        ns = ns.namespace;
        if (!ns?.name) break;
        const parent = typeName(ns);
        const done = graph.hasNode(parent) && graph.getNodeAttribute(parent, "kind");
        edge(parent, "contains", child);
        if (done) break;
        child = parent;
      }
    }
    return id;
  }

  function parameter(p, owner, isArg, type, inherited = false) {
    const key = owner + (isArg ? "::parameters." : ".") + p.name;
    const details = { name: p.name, optional: p.optional, type, ...checked(p, key) };
    if (inherited) details.inherited = true;
    node(key, isArg ? "Parameter" : "Property", {...details, source: source(p)});
    edge(owner, isArg ? "hasParameter" : "hasProperty", key);
    edge(key, "hasType", details.type);
    return details;
  }

  // Явный стек сохраняет порядок обхода и регистрацию до спуска в
  // циклическую ссылку. Родитель получает id уже обработанного потомка.
  function visit(type) {
    const stack = [];
    while (true) {
      let id = reference(type);
      if (type.kind === "Operation") id = opNames.get(id) ?? id;
      else if (!seen.has(id)) {
        seen.add(id);
        stack.push(describe(type, id));
      }
      while (stack.length) {
        const step = stack.at(-1).next(id);
        if (!step.done) { type = step.value; break; }
        stack.pop();
        id = step.value;
      }
      if (!stack.length) return id;
    }
  }

  function* describe(type, id) {
    const item = {id, kind: type.kind};
    if (local(type)) item.source = source(type);
    node(id, type.kind);
    switch (type.kind) {
      case "Scalar": {
        if (type.baseScalar) {
          item.base = yield type.baseScalar;
          edge(id, "extends", item.base);
        }
        Object.assign(item, checked(type, id));
        break;
      }
      case "Model": {
        if (!type.name) item.anonymous = true;
        if (tsp.isTemplateDeclaration(type)) item.template = true;
        Object.assign(item, checked(type, id));
        if (type.baseModel) {
          item.base = yield type.baseModel;
          edge(id, "extends", item.base);
          // У наследника массива TypeSpec оставляет индексатор на предке.
          const base = descriptions.get(item.base);
          if (!type.indexer && type.properties.size === 0 && base?.kind === "Array") {
            item.kind = "Array";
            item.element = base.element;
            edge(id, "element", item.element);
          }
        }
        if (type.sourceModel) edge(id, "is", yield type.sourceModel);
        if (type.indexer?.value) {
          item.kind = tsp.isArrayModelType(type) ? "Array" : "Record";
          item.element = yield type.indexer.value;
          edge(id, "element", item.element);
        }
        if (item.kind !== "Array") {
          item.properties = [];
          for (const p of tsp.walkPropertiesInherited(type)) {
            item.properties.push(parameter(p, id, false, yield p.type, !type.properties.has(p.name)));
          }
          if (tsp.isErrorModel(program, type)) item.error = true;
        }
        if (type.templateMapper) {
          const declaration = type.namespace?.models.get(type.name);
          if (declaration && local(declaration)) edge(id, "specializes", yield declaration);
          for (const arg of type.templateMapper.args) {
            if (arg.entityKind === "Type") edge(id, "references", yield arg);
          }
        }
        break;
      }
      case "Union": {
        item.variants = [];
        for (const v of type.variants.values()) item.variants.push(yield v.type);
        for (const variant of item.variants) edge(id, "hasVariant", variant);
        if (type.templateMapper) {
          const declaration = type.namespace?.unions.get(type.name);
          if (declaration && local(declaration)) edge(id, "specializes", yield declaration);
        }
        break;
      }
      case "Tuple": {
        item.elements = [];
        for (const value of type.values) item.elements.push(yield value);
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
        for (const base of type.sourceInterfaces) edge(id, "extends", yield base);
        for (const op of type.operations.values()) {
          const canonical = yield op;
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

  const outcomesByType = new Map();
  function outcomes(type) {
    if (type.kind !== "Union") return [type];
    if (outcomesByType.has(type)) return outcomesByType.get(type);
    const visited = new Set(), leaves = [], pending = [type];
    while (pending.length) {
      const current = pending.pop();
      if (visited.has(current)) continue;
      visited.add(current);
      if (current.kind !== "Union") leaves.push(current);
      else for (const v of [...current.variants.values()].reverse()) pending.push(v.type);
    }
    outcomesByType.set(type, leaves);
    return leaves;
  }
  for (const op of [...templates.values(), ...concrete]) {
    const id = typeName(op);
    const parameters = [...op.parameters.properties.values()].map(p => parameter(p, id, true, visit(p.type)));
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
    const pending = [script];
    while (pending.length) {
      const n = pending.pop();
      if (n.kind === SyntaxKind.AliasStatement && !n.templateParameters.length) {
        const symbol = program.checker.getTypeForNode(n);
        if (!symbol?.kind) continue;
        const id = "alias:" + n.id.sv + "@" + unix(relative(root, script.file.path)) + "#" + n.pos;
        node(id, "Alias", {name: n.id.sv, source: source(n)});
        edge(id, "references", visit(symbol));
      }
      if (n === script || n.kind === SyntaxKind.NamespaceStatement) {
        const children = [];
        visitChildren(n, child => {
          if (child.kind === SyntaxKind.NamespaceStatement || child.kind === SyntaxKind.AliasStatement) children.push(child);
        });
        for (const child of children.reverse()) pending.push(child);
      }
    }
  }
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

  const rules = new Map(), exceptions = new Map();
  for (const [target, records] of program.stateMap(ruleKey)) {
    // У анонимной модели и конкретной специализации владелец совпадает
    // с узлом структурного графа. Сведения о self не меняют args операции.
    let subject;
    if (target.kind === "Model") subject = { kind: target.kind, type: reference(target) };
    if (target.kind === "ModelProperty") subject = { kind: target.kind, name: target.name,
      model: reference(target.model), type: reference(target.type) };
    const owner = subject?.model ? subject.model + "." + subject.name :
      subject?.type ?? opNames.get(typeName(target)) ?? typeName(target);
    for (const record of records) {
      const loc = source(record.node) ?? source(target);
      if (record.kind === "formalizationException") {
        const reason = record.args[0].trim();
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
        const args = normalize(record, reference);
        // Модель снимка (например, специализация) может не встречаться в сигнатуре.
        if (record.kind === "snapshot") {
          edge(owner, "snapshot", visit(record.args[0]));
          if (record.args[1]) edge(owner, "snapshotScope", visit(record.args[1]));
        }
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
        if (!rules.has(id)) rules.set(id, {id, owner, kind: record.kind, args, source: loc,
          ...(subject && record.kind === "invariant" && {subject})});
      } catch (error) {
        ir.diagnostics.push({code: "contract-argument", severity: "error", message: error.message, source: loc});
      }
    }
  }
  ir.types = [...descriptions.values()];
  ir.formalizationExceptions = [...exceptions.values()];
  ir.rules = [...rules.values()].sort((a,b) => a.source.file.localeCompare(b.source.file) ||
    a.source.line - b.source.line || a.source.column - b.source.column);
}

/** Компиляция точек входа одной программой, без записи файлов. */
export async function compileSpec({root, entries}) {
  root = await realpath(root);
  if (!Array.isArray(entries) || !entries.length) throw new TypeError("Не заданы точки входа TypeSpec");
  const lines = [], unique = new Set();
  for (const entry of entries) {
    if (typeof entry !== "string") throw new TypeError("Ожидается путь к файлу TypeSpec");
    unique.add(entry);
  }
  for (const entry of [...unique].sort()) {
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
  const empty = diagnostics => ({operations: [], operationAliases: {}, types: [], rules: [], formalizationExceptions: [],
    diagnostics, structural: new MultiDirectedGraph()});
  try {
    const program = await tsp.compile(host, virtual, {noEmit: true});
    const ir = empty(program.diagnostics.map(({code, severity, message, target}) => ({
      code, severity, message, source: location(root, target),
    })));
    if (!program.hasError()) extract(program, root, ir);
    return ir;
  } catch (error) {
    if (error instanceof TypeLimit) return empty([{severity:"error", code:"TYPESPEC_LIMIT", message:error.message}]);
    // При преобразовании valueof в аргумент JS TypeSpec 1.19 сам
    // прерывает компиляцию ещё до вызова нашего декоратора.
    if (/^Numeric value '.*' is not able to convert to a number without losing precision\.$/.test(error.message)) {
      return empty([{severity:"error", code:"contract-argument",
        message:"Число нельзя точно представить в JSON. В условии укажите большое целое строкой в integer."}]);
    }
    if (!(error instanceof RangeError && /call stack/i.test(error.message))) throw error;
    return empty([{severity:"error", code:"TYPESPEC_DEPTH",
      message:"Глубина вложенных ссылок при компиляции или извлечении модели превысила стек Node.js. Проверьте цепочки типов и циклические зависимости."}]);
  }
}
