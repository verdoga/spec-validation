import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import * as tsp from "@typespec/compiler";
import { SyntaxKind, visitChildren, type AliasStatementNode, type Node } from "@typespec/compiler/ast";
import { restoreConditionDag } from "./condition-dag.mjs";
import { contractGraph } from "./contract-graph.mjs";
import { extractRules } from "./extractor-rules.mjs";
import { constraintReader, location, parameterModelReader, TypeLimit, typeName, typeNames, unix } from "./extractor-typespec.mjs";
import { maxTypeId } from "./type-ids.mjs";
import type { CompiledSpec, Diagnostic, Operation, Parameter, SpecType, StructuralNode, TypeDescription } from "./model.mjs";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));

// Виртуальное подключение только своего пакета. Файлы проверяемого
// проекта не дополняются зависимостями, каталог node_modules не создаётся.
export function contractHost(root: string, host: tsp.CompilerHost = tsp.NodeHost): tsp.CompilerHost {
  const virtual = join(root, "node_modules", "@spec-validation", "contracts");
  const map = (file: string) => {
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


type Declaration = tsp.TemplatedType | tsp.Enum;
type Description = Generator<tsp.Type | [tsp.Type, Node | undefined], string, string>;

// В TypeSpec 1.19 привязка объявления доступна как node.symbol в binder.js.
// У blockless namespace синтаксическим родителем alias остаётся файл.
interface BoundSymbol {
  name: string;
  declarations: readonly Node[];
  parent?: BoundSymbol;
}

function aliasNames() {
  const namespaces = new Map<BoundSymbol, string>();
  return (node: AliasStatementNode) => {
    const symbol = (node as AliasStatementNode & {symbol?: BoundSymbol}).symbol;
    if (!symbol) return;
    const path: string[] = [];
    let parent = symbol.parent;
    while (parent?.declarations[0]?.kind === SyntaxKind.NamespaceStatement && !namespaces.has(parent)) {
      path.push(tsp.printIdentifier(parent.name));
      parent = parent.parent;
    }
    const prefix = parent && namespaces.get(parent);
    if (prefix) path.push(prefix);
    const namespace = path.reverse().join(".");
    if (symbol.parent && !namespaces.has(symbol.parent)) {
      namespaces.set(symbol.parent, namespace);
    }
    const name = (namespace ? namespace + "." : "") + tsp.printIdentifier(symbol.name);
    if (name.length <= maxTypeId) return name;
  };
}

function extract(program: tsp.Program, root: string, ir: CompiledSpec) {
  const graph = ir.structural;
  const seen = new Set<string>();
  const descriptions = new Map<string, SpecType>();
  const opNames = new Map<string, string>();
  const parameterTypes = new Map<tsp.Type, string>();
  const groups = new Map<string, tsp.Operation[]>();
  const templates = new Map<tsp.Operation["node"], tsp.Operation>();
  const declarations: Declaration[] = [];
  const interfaces: tsp.Interface[] = [];
  const aliases: {id: string; node: AliasStatementNode; symbol: tsp.Type}[] = [];
  const owners = new Set<tsp.Type>();
  function reach(type?: tsp.Entity) {
    if (!type || type.entityKind !== "Type" || owners.has(type)) return false;
    if (type.kind !== "Model" && type.kind !== "Tuple" && type.kind !== "Union") return false;
    owners.add(type);
    return true;
  }
  const source = (target: tsp.DiagnosticTarget) => location(root, target);
  const local = (type: tsp.Type) => type.node && tsp.getLocationContext(program, type).type === "project";
  const checked = constraintReader(program, source, ir.diagnostics);
  const parameterModel = parameterModelReader(program);
  const { names, reference, joined, typeArguments, nameInterfaces } = typeNames(program, source, parameterTypes);

  function propertyType(p: tsp.ModelProperty) {
    return parameterModel(p.type, p.node?.kind === SyntaxKind.ModelProperty ? p.node.value : undefined);
  }

  function node(id: string, kind: string, attrs: Partial<StructuralNode> = {}) {
    if (id) graph.mergeNode(id, {kind, ...attrs});
  }
  function edge(from: string, kind: string, to: string) {
    if (!from || !to) return;
    const key = JSON.stringify([from, kind, to]);
    // По ключу Graphology отличает повтор от параллельной связи другого вида.
    if (graph.hasEdge(key)) return;
    graph.mergeDirectedEdgeWithKey(key, from, to, {kind});
  }

  // Сначала регистрируем именно объявления. Наследующая поверхность
  // ссылается на тот же узел, без дубликата в знаменателе покрытия.
  function collect(ns: tsp.Namespace) {
    for (const section of ["scalars", "models", "unions", "enums", "interfaces", "operations"] as const) {
      for (const decl of ns[section].values()) {
        if (!local(decl)) continue;
        declarations.push(decl);
        if (decl.kind === "Interface") interfaces.push(decl);
        for (const op of decl.kind === "Interface" ? decl.operations.values() : [decl]) {
          if (op.kind !== "Operation") continue;
          // После подстановки аргументов интерфейса у метода могут
          // остаться свои параметры. Предпочитаем исходное объявление
          // независимо от порядка обхода наследников.
          if (op.templateMapper?.partial || tsp.isTemplateDeclaration(op) || tsp.isTemplateDeclaration(op.interface ?? op)) {
            if (!templates.has(op.node) || op.node?.parent === op.interface?.node) templates.set(op.node, op);
            continue;
          }
          const args = op.templateMapper?.args.map(arg =>
            arg.entityKind === "Type" ? reference(arg, op.node) : tsp.getEntityName(arg)) ?? [];
          const key = JSON.stringify([source(op), args]);
          const group = groups.get(key);
          if (group) group.push(op);
          else groups.set(key, [op]);
        }
      }
    }
  }
  const namespaces = [program.getGlobalNamespaceType()];
  while (namespaces.length) {
    const ns = namespaces.pop()!;
    collect(ns);
    for (const child of [...ns.namespaces.values()].reverse()) namespaces.push(child);
  }

  // Даже без наследника специализация из alias может быть целью @call.
  // Учитываем её имя до привязки методов, а узлы добавляем после операций.
  for (const script of program.sourceFiles.values()) {
    if (program.getSourceFileLocationContext(script.file).type !== "project") continue;
    const pending: Node[] = [script];
    while (pending.length) {
      const n = pending.pop()!;
      if (n.kind === SyntaxKind.AliasStatement && !n.templateParameters.length) {
        const symbol = parameterModel(program.checker.getTypeForNode(n), n.value);
        if (!symbol?.kind) continue;
        const id = "alias:" + n.id.sv + "@" + unix(relative(root, script.file.path)) + "#" + n.pos;
        aliases.push({id, node: n, symbol});
        if (symbol.kind === "Interface") interfaces.push(symbol);
        if (symbol.kind === "Operation" && symbol.interface) interfaces.push(symbol.interface);
      }
      if (n === script || n.kind === SyntaxKind.NamespaceStatement) {
        const children: Node[] = [];
        visitChildren(n, child => {
          if (child.kind === SyntaxKind.NamespaceStatement || child.kind === SyntaxKind.AliasStatement) children.push(child);
        });
        for (const child of children.reverse()) pending.push(child);
      }
    }
  }
  nameInterfaces(interfaces);

  // Метод может быть унаследован через несколько поверхностей. Каждую
  // ступень рассматриваем один раз, независимо от порядка объявлений.
  const depths = new Map<tsp.Operation, number>();
  function depth(op: tsp.Operation) {
    const stack = [op];
    while (stack.length) {
      const current = stack[stack.length - 1];
      if (!depths.has(current)) {
        if (!current.interface || current.node?.parent === current.interface.node) {
          depths.set(current, 0);
        } else {
          let closest = Infinity, added = false;
          for (const base of current.interface.sourceInterfaces) {
            const parent = base.operations.get(current.name);
            if (!parent || parent.node !== current.node) continue;
            const distance = depths.get(parent);
            if (distance !== undefined) closest = Math.min(closest, distance);
            else { stack.push(parent); added = true; }
          }
          if (added) continue;
          depths.set(current, closest + 1);
        }
      }
      stack.pop();
    }
    return depths.get(op)!;
  }
  const concrete: tsp.Operation[] = [];
  for (const group of groups.values()) {
    let original = group[0];
    for (let i = 1; i < group.length; i++) {
      const op = group[i], distance = depth(op), best = depth(original);
      if (distance < best || distance === best && reference(op).localeCompare(reference(original)) < 0) original = op;
    }
    concrete.push(original);
    const canonical = reference(original);
    for (const op of group) {
      owners.add(op);
      parameterTypes.set(op.parameters, canonical + "::parameters");
    }
    // Специализация промежуточного интерфейса может не иметь собственного
    // объявления. Проходим до исходного метода, общих предков — один раз.
    const surfaces = new Set(group);
    for (const op of surfaces) {
      opNames.set(reference(op), canonical);
      for (const iface of op.interface?.sourceInterfaces ?? []) {
        const baseOp = iface.operations.get(op.name);
        if (baseOp && baseOp.node === op.node) surfaces.add(baseOp);
      }
    }
  }
  ir.operationAliases = Object.fromEntries(opNames);

  function namespace(ns?: tsp.Namespace) {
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

  function parameter(p: tsp.ModelProperty, owner: string, isArg: boolean, type: string, inherited = false) {
    const key = owner + (isArg ? "::parameters." : ".") + p.name;
    const details: Parameter = { name: p.name, optional: p.optional, type, ...checked(p, key) };
    if (inherited) details.inherited = true;
    // Поле модели ::parameters использует тот же узел, что и параметр операции.
    if (isArg || !graph.hasNode(key) || graph.getNodeAttribute(key, "kind") !== "Parameter") {
      node(key, isArg ? "Parameter" : "Property", {...details, source: source(p)});
    }
    edge(owner, isArg ? "hasParameter" : "hasProperty", key);
    edge(key, "hasType", details.type);
    return details;
  }

  // Явный стек сохраняет порядок обхода и регистрацию до спуска в
  // циклическую ссылку. Родитель получает id уже обработанного потомка.
  function visit(type: tsp.Type, fallback: Node | undefined = type.node): string {
    const stack: Description[] = [];
    while (true) {
      let id = reference(type, fallback);
      if (type.kind === "Operation") {
        // У sourceOperation для First.save<int32> TypeSpec теряет
        // интерфейс, но сохраняет узел исходного шаблона метода.
        const template = templates.get(type.node);
        id = template && tsp.isTemplateDeclarationOrInstance(type) ? reference(template) : opNames.get(id) ?? id;
      } else if (!seen.has(id)) {
        seen.add(id);
        stack.push(describe(type, id));
      }
      while (stack.length) {
        const step = stack[stack.length - 1].next(id);
        if (!step.done) {
          // У литерала нет собственного узла в AST. Для него передаём место объявления.
          if (Array.isArray(step.value)) [type, fallback] = step.value;
          else type = step.value;
          break;
        }
        stack.pop();
        id = step.value;
      }
      if (!stack.length) return id;
    }
  }

  function* describe(type: tsp.Type, id: string): Description {
    const item: TypeDescription & { kind: string } = {id, kind: type.kind};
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
        // У пересечения TypeSpec копирует поля, но правила самих моделей
        // остаются на операндах. Храним прямые связи с подставленными типами.
        for (const { usage, model } of type.sourceModels) if (usage === "intersection") {
          const operand = yield model;
          (item.intersections ??= []).push(operand);
          edge(id, "intersection", operand);
        }
        if (type.indexer?.value) {
          item.kind = tsp.isArrayModelType(type) ? "Array" : "Record";
          const element = type.indexer.value;
          // Для Record<A> & Record<B> TypeSpec создаёт A & B в том же
          // узле синтаксиса. По одним координатам словарь стал бы своим элементом.
          if (item.intersections && element !== type && element.kind === "Model" &&
              !element.name && element.node === type.node && !names.has(element)) {
            names.set(element, joined(type, [id, "element"], "::"));
          }
          item.element = yield element;
          edge(id, "element", item.element);
        }
        if (item.kind !== "Array") {
          item.properties = [];
          for (const p of tsp.walkPropertiesInherited(type)) {
            item.properties.push(parameter(p, id, false, yield [propertyType(p), p.node], !type.properties.has(p.name)));
          }
          if (tsp.isErrorModel(program, type)) item.error = true;
        }
        if (type.templateMapper) {
          const declaration = type.namespace?.models.get(type.name);
          if (declaration && local(declaration)) edge(id, "specializes", yield declaration);
          for (const arg of typeArguments(type)) {
            if (arg.entityKind === "Type") edge(id, "references", yield arg);
          }
        }
        break;
      }
      case "Union": {
        if (!type.name) item.anonymous = true;
        item.variants = [];
        for (const v of type.variants.values()) item.variants.push(yield [v.type, v.node]);
        for (const variant of item.variants) edge(id, "hasVariant", variant);
        if (type.templateMapper) {
          const declaration = type.name && type.namespace?.unions.get(type.name);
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
          edge(id, reference(op) === canonical ? "declares" : "inherits", canonical);
        }
        break;
      }
      default: return id;
    }
    // При спуске сохраняем в граф только идентификатор. К этому моменту
    // завершены и зависящие от вида поля, в том числе у наследника массива.
    descriptions.set(id, item as SpecType);
    node(id, item.kind, item);
    return id;
  }

  for (const decl of declarations) {
    const id = visit(decl);
    reach(decl);
    edge(namespace(decl.namespace), decl.kind === "Operation" ? "declares" : "contains", id);
  }

  const outcomesByType = new Map<tsp.Union, tsp.Type[]>();
  function outcomes(type: tsp.Type): tsp.Type[] {
    if (type.kind !== "Union") return [type];
    const known = outcomesByType.get(type);
    if (known) return known;
    const visited = new Set<tsp.Type>(), leaves: tsp.Type[] = [], pending: tsp.Type[] = [type];
    while (pending.length) {
      const current = pending.pop()!;
      if (visited.has(current)) continue;
      visited.add(current);
      if (current.kind !== "Union") leaves.push(current);
      else for (const v of [...current.variants.values()].reverse()) pending.push(v.type);
    }
    outcomesByType.set(type, leaves);
    return leaves;
  }
  for (const op of [...templates.values(), ...concrete]) {
    const id = reference(op), template = templates.get(op.node);
    if (template === op) {
      for (const p of op.parameters.properties.values()) reach(propertyType(p));
      reach(op.returnType);
    }
    const parameters = [...op.parameters.properties.values()].map(p => parameter(p, id, true, visit(propertyType(p), p.node)));
    const returns = [...new Set(outcomes(op.returnType).map(type => visit(type, op.node)))];
    const record: Operation = {id, parameters, returns, source: source(op)};
    if (template !== op) {
      ir.operations.push(record);
      if (template) edge(id, "specializes", reference(template));
    }
    node(id, template === op ? "OperationTemplate" : "Operation", record);
    edge(id, "returnType", visit(op.returnType));
    for (const value of returns) {
      edge(id, "returns", value);
      if (descriptions.get(value)?.error) edge(id, "mayReturnError", value);
    }
    if (op.sourceOperation) edge(id, "specializes", visit(op.sourceOperation));
  }
  const qualifiedAlias = aliasNames(), typeAliases = new Map<string, string | undefined>();
  for (const {id, node: n, symbol} of aliases) {
    node(id, "Alias", {name: n.id.sv, source: source(n)});
    const canonical = visit(symbol, n);
    edge(id, "references", canonical);
    reach(symbol);
    if (["Interface", "Namespace", "Operation"].includes(symbol.kind)) continue;
    const name = qualifiedAlias(n);
    if (name !== undefined) {
      typeAliases.set(name, !typeAliases.has(name) || typeAliases.get(name) === canonical ? canonical : undefined);
    }
  }

  extractRules(program, ir, {owners, reach, opNames, parameterTypes, propertyType, source, visit, reference, typeArguments, edge});
  ir.types = [...descriptions.values()];
  const canonicalNames = new Set<string>();
  if (typeAliases.size) {
    for (const type of ir.types) if (type.kind === "Enum") for (const id of type.members) {
      if (typeAliases.has(id)) canonicalNames.add(id);
    }
    for (const op of ir.operations) for (const id of op.returns) {
      if (typeAliases.has(id)) canonicalNames.add(id);
    }
  }
  const equivalent: [string, string][] = [];
  for (const [name, id] of typeAliases) {
    // В seen есть параметры шаблонов, которые не обозначают тип сценария.
    if (id !== undefined && (name === id || !descriptions.has(name) && !canonicalNames.has(name))) {
      equivalent.push([name, id]);
    }
  }
  if (equivalent.length) ir.typeAliases = Object.fromEntries(equivalent);
}

export interface CompileOptions {
  root: string;
  entries: readonly string[];
  prepare?: string | boolean;
}

const compilerRoot = resolve(tsp.NodeHost.getExecutionRoot()) + sep;
const decorators = fileURLToPath(new URL("./decorators.mjs", import.meta.url));

type ImportTracker = ReturnType<typeof import("./prepared-cache.mjs").trackImports>;

async function compileFresh(options: CompileOptions, tracker?: ImportTracker): Promise<CompiledSpec> {
  const {startWorker} = await import("./start-worker.mjs");
  const {restoreTypes} = await import("./report-transfer.mjs");
  const worker = startWorker(new URL("./compile-worker.mjs", import.meta.url), options);
  const {model, types, inputs, conditionRoots} = await new Promise<import("./compile-worker.mjs").Compilation>((resolve, reject) => {
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", code => reject(new Error("Поток компиляции завершился без модели, код " + code)));
  }).finally(() => worker.terminate());
  restoreTypes(types);
  for (const root of conditionRoots ?? []) restoreConditionDag(root);
  const structural = contractGraph<StructuralNode, {kind:string}>().import(model.structural);
  const ir = {...model, structural};
  if (inputs) tracker?.remember(ir, inputs);
  return ir;
}

/** Компиляция точек входа одной программой, без записи файлов. */
export function compileSpec(options: CompileOptions): Promise<CompiledSpec> {
  return compile(options, false);
}

export function compileInWorker(options: CompileOptions): Promise<CompiledSpec> {
  return compile(options, true);
}

async function compile({root, entries, prepare}: CompileOptions, isolated: boolean): Promise<CompiledSpec> {
  root = await realpath(root);
  if (!Array.isArray(entries) || !entries.length) throw new TypeError("Не заданы точки входа TypeSpec");
  const lines: string[] = [], unique = new Set<string>();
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
  // Наблюдаем реальные чтения после подстановки пакета, до добавления
  // виртуальной точки входа со случайным именем. Обычный запуск не затронут.
  const inputs = prepare ? (await import("./prepared-cache.mjs")).trackImports(tsp.NodeHost) : undefined;
  const base = contractHost(root, inputs ? inputs.host : tsp.NodeHost);
  const isolate = Symbol();
  const host: tsp.CompilerHost = {
    ...base,
    // TypeSpec 1.19 перехватывает ошибки getJsImport как диагностики.
    // Прерываем загрузку раньше, до первого исполнения кода проекта.
    getSourceFileKind(path) {
      const kind = base.getSourceFileKind(path);
      if (!isolated && kind === "js") {
        const file = resolve(path);
        if (file !== decorators && !file.startsWith(compilerRoot)) throw isolate;
      }
      return kind;
    },
    readFile: p => p === virtual ? Promise.resolve(file) : base.readFile(p),
    realpath: p => p === virtual ? Promise.resolve(virtual) : base.realpath(p),
    stat: p => p === virtual ? Promise.resolve({isFile: () => true, isDirectory: () => false}) : base.stat(p),
  };
  const empty = (diagnostics: Diagnostic[]): CompiledSpec => ({operations: [], operationAliases: {}, types: [], rules: [], formalizationExceptions: [],
    diagnostics, structural: contractGraph()});
  try {
    const program = await tsp.compile(host, virtual, {noEmit: true});
    const ir = empty(program.diagnostics.map(({code, severity, message, target}) => ({
      code, severity, message, source: location(root, target),
    })));
    if (!program.hasError()) extract(program, root, ir);
    if (inputs) inputs.remember(ir);
    return ir;
  } catch (error) {
    if (error === isolate) return compileFresh({root, entries:[...unique], prepare}, inputs);
    if (error instanceof TypeLimit) return empty([error.diagnostic(root)]);
    // При преобразовании valueof в аргумент JS TypeSpec 1.19 сам
    // прерывает компиляцию ещё до вызова нашего декоратора.
    if (error instanceof Error && /^Numeric value '.*' is not able to convert to a number without losing precision\.$/.test(error.message)) {
      return empty([{severity:"error", code:"contract-argument",
        message:"Число нельзя точно представить в JSON. В условии укажите большое целое строкой в integer."}]);
    }
    if (!(error instanceof RangeError && /call stack/i.test(error.message))) throw error;
    return empty([{severity:"error", code:"TYPESPEC_DEPTH",
      message:"Глубина вложенных ссылок при компиляции или извлечении модели превысила стек Node.js. Проверьте цепочки типов и циклические зависимости."}]);
  }
}
