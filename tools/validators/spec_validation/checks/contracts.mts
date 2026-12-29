import type { Model, Scalar, Type } from "@typespec/compiler";
import type { Node } from "@typespec/compiler/ast";
import type { ModelRule, Patterns } from "../typespec-options.mjs";
import type { PatternTest } from "./compiler-location.mjs";
import type { Context } from "./typespec.mjs";
import { assertLines } from "./examples.mjs";

function projectTypes(context: Context, kind: "models"): Map<string, Model>;
function projectTypes(context: Context, kind: "scalars"): Map<string, Scalar>;
function projectTypes({ tsp, program }: Context, kind: "models" | "scalars") {
  const types = new Map<string, Model | Scalar>();
  // Нужны именованные объявления. Повторно обходить их ссылки и базовые
  // типы не требуется, в том числе у длинных или циклических цепочек.
  const pending = [program.getGlobalNamespaceType()];
  while (pending.length) {
    const ns = pending.pop()!;
    for (const type of ns[kind].values()) {
      if (!type.name || !type.node || type.templateMapper || kind === "models" && !type.isFinished) continue;
      const location = tsp.getSourceLocation(type);
      if (program.getSourceFileLocationContext(location.file).type === "project") {
        types.set(tsp.getTypeName(type), type);
      }
    }
    for (const child of [...ns.namespaces.values()].reverse()) {
      if (ns.name !== "TypeSpec" || child.name !== "Prototypes") pending.push(child);
    }
  }
  return types;
}

function matches(name: string, glob: string) {
  if (glob.endsWith(".*")) return name.startsWith(glob.slice(0, -1));
  return name === glob;
}

interface ModelRow {
  name: string;
  type: Model;
  base?: string;
  error: boolean;
}

// Индексируем только те группы, которые запрашивают правила.
function modelIndex(context: Context, rules: ModelRule[]) {
  const all: ModelRow[] = [];
  const exact = new Map<string, ModelRow>();
  const bases = new Map<string, ModelRow[]>(), fields = new Map<string, ModelRow[]>(), spaces = new Map<string, ModelRow[]>();
  for (const {select} of rules) {
    if (select.base) bases.set(select.base, []);
    if (select.has) fields.set(select.has, []);
    if (select.name?.endsWith(".*")) spaces.set(select.name.slice(0, -2), []);
  }
  for (const [name, type] of projectTypes(context, "models")) {
    const base = type.baseModel && context.tsp.getTypeName(type.baseModel);
    const error = type.decorators.some(d => d.definition?.name === "@error");
    const row = {name, type, base, error};
    all.push(row);
    exact.set(name, row);
    if (base) bases.get(base)?.push(row);
    if (fields.size) for (const key of type.properties.keys()) fields.get(key)?.push(row);
    if (spaces.size) for (let i = name.indexOf("."); i >= 0; i = name.indexOf(".", i + 1)) {
      spaces.get(name.slice(0, i))?.push(row);
    }
  }
  return (select: ModelRule["select"]): ModelRow[] => {
    if (select.name && !select.name.endsWith(".*")) {
      const row = exact.get(select.name);
      return row ? [row] : [];
    }
    if (select.base) return bases.get(select.base) ?? [];
    if (select.has) return fields.get(select.has) ?? [];
    if (select.name) return spaces.get(select.name.slice(0, -2)) ?? [];
    return all;
  };
}

export async function checkModels(context: Context, rules: ModelRule[]): Promise<string> {
  const { tsp, imports, program } = context;
  const candidates = modelIndex(context, rules);
  const references = new Map<string, Type | undefined>();
  const standard = program.getGlobalNamespaceType().namespaces.get("TypeSpec")?.scalars;
  const aliases = [...imports];
  const seen = new Set<string>();
  let instantiations = 0;
  for (const [index, rule] of rules.entries()) {
    const select = rule.select;
    let matched = 0;
    for (const {name, type, base, error} of candidates(select)) {
      if (select.name && !matches(name, select.name)) continue;
      if (select.except?.some(pattern => matches(name, pattern))) continue;
      if (select.base && base !== select.base) continue;
      if (select.error !== undefined && error !== select.error) continue;
      if (select.has && !type.properties.has(select.has)) continue;
      matched++;
      seen.add(name);
      if (rule.base && base !== rule.base) throw new Error(name + " — требуется extends " + rule.base);
      if (rule.error !== undefined && error !== rule.error) throw new Error(name + " — проверьте @error");
      for (const [key, expected] of Object.entries(rule.fields ?? {})) {
        const prop = type.properties.get(key);
        if (!references.has(expected)) {
          // Вне файла resolveTypeReference не видит неявный using TypeSpec.
          const [resolved] = program.resolveTypeReference(expected);
          const scalar = standard?.get(expected);
          const builtin = scalar && program.getSourceFileLocationContext(tsp.getSourceLocation(scalar).file).type === "compiler";
          references.set(expected, resolved ?? (builtin ? scalar : undefined));
        }
        const wanted = references.get(expected);
        if (!prop || prop.optional || !wanted || (prop.type !== wanted && tsp.getTypeName(prop.type) !== expected)) {
          throw new Error(name + " — требуется поле " + key + " типа " + expected);
        }
      }
      for (const key of rule.inherited ?? []) {
        const prop = tsp.getProperty(type, key);
        if (!prop || prop.optional || type.properties.has(key)) {
          throw new Error(name + " — требуется унаследованное обязательное поле " + key);
        }
      }
      if (rule.idField) {
        const prop = type.properties.get(rule.idField);
        if (!prop || prop.optional || prop.type.kind !== "String" || prop.type.value !== name) {
          throw new Error(name + " — поле " + rule.idField + " должно содержать полное имя модели");
        }
      }
      for (const template of rule.instantiate ?? []) {
        instantiations++;
        const namespace = type.namespace ? tsp.getNamespaceFullName(type.namespace) : "";
        const fill = (text: string) => text.replaceAll("{type}", name).replaceAll("{namespace}", namespace);
        let expr = fill(template.type);
        if (template.extends) {
          const helper = "SpecBound" + aliases.length;
          aliases.push("alias " + helper + "<T extends " + fill(template.extends) + "> = T;");
          expr = helper + "<" + expr + ">";
        }
        aliases.push("alias SpecCheck" + aliases.length + " = " + expr + ";");
      }
    }
    if (!matched) throw new Error("Правило models[" + index + "] не выбрало ни одной модели");
  }
  if (aliases.length > imports.length) await assertLines(context, aliases);
  return "моделей " + seen.size + ", подстановок типов " + instantiations;
}

interface PatternRule {
  test(value: string): boolean;
  base?: PatternRule;
}

// TypeSpec не применяет @pattern при присваивании литералов. Проверяем всю цепочку scalar.
export function checkPatterns(context: Context & { patternTest: PatternTest }, data: Patterns): string {
  const { tsp, ast, program, patternTest } = context;
  const types = projectTypes(context, "scalars");
  const rules = new Map<Scalar, PatternRule | undefined>();
  const byField = new Map<string, Scalar>();

  function compile(name: string, pattern: string, forbid: string[] = []) {
    function checked(source: string, label: string, flags: "u" | "iu") {
      // Проверяем и те выражения, до которых сопоставление может не дойти.
      if (source.length > 16_384) throw new Error(name + " — превышен лимит проверки " + label);
      const matches = patternTest(source, { flags });
      return (value: string) => {
        const result = matches(value);
        if (result === undefined) throw new Error(name + " — превышен лимит проверки " + label);
        return result;
      };
    }
    const forbidden = forbid.map((value, i) => checked(value, "forbid[" + i + "]", "iu"));
    const matches = checked(pattern, "@pattern", "u");
    return (value: string) => matches(value) && !forbidden.some(check => check(value.trim()));
  }

  // Общие основания, в том числе из библиотек, готовим один раз. Скаляры
  // без собственного шаблона ссылаются на ближайшее ограничение предка.
  function chain(type: Scalar) {
    if (rules.has(type)) return rules.get(type);
    const path: Scalar[] = [];
    let current: Scalar | undefined = type;
    while (current && !rules.has(current)) {
      path.push(current);
      current = current.baseScalar;
    }
    let rule = current && rules.get(current);
    while (path.length) {
      const scalar = path.pop()!;
      const pattern = tsp.getPattern(program, scalar);
      if (pattern !== undefined) {
        const name = tsp.getTypeName(scalar);
        const forbid = types.get(name) === scalar ? data.scalars[name]?.forbid : undefined;
        rule = { test: compile(name, pattern, forbid), base: rule };
      }
      rules.set(scalar, rule);
    }
    return rule;
  }

  for (const [name, type] of types) {
    if (tsp.getPattern(program, type) === undefined) continue;
    if (data.coverAll && !Object.hasOwn(data.scalars, name)) {
      throw new Error("Нет примеров @pattern для " + name);
    }
    chain(type);
    const test = data.scalars[name];
    if (test?.field) {
      if (byField.has(test.field)) throw new Error("Неоднозначное правило для поля " + test.field);
      byField.set(test.field, type);
    }
  }

  function accepts(type: Scalar, value: string) {
    for (let rule = chain(type); rule; rule = rule.base) {
      if (!rule.test(value)) return false;
    }
    return true;
  }

  let total = 0;
  for (const [name, test] of Object.entries(data.scalars)) {
    const type = types.get(name);
    const pattern = type && tsp.getPattern(program, type);
    if (!type || pattern === undefined) throw new Error(name + " — отсутствует скаляр с @pattern");
    if (test.pattern !== undefined && pattern !== test.pattern) {
      throw new Error(name + " — изменён @pattern");
    }
    if (test.minLength !== undefined && tsp.getMinLength(program, type) !== test.minLength) {
      throw new Error(name + " — изменён @minLength");
    }
    for (const [values, expected] of [[test.accept, true], [test.reject, false]] as const) {
      for (const value of values ?? []) {
        total++;
        if (accepts(type, value) !== expected) {
          throw new Error(name + " — " + (expected ? "отклонено " : "принято ") + JSON.stringify(value));
        }
      }
    }
  }

  const { SyntaxKind: K } = ast;
  function literal(node: Node, type: Type) {
    if (node.kind === K.StringLiteral && type.kind === "Scalar" && !accepts(type, node.value)) {
      const { file, pos } = tsp.getSourceLocation(node);
      const line = file.getLineAndCharacterOfPosition(pos).line + 1;
      throw new Error(file.path + ":" + line + " — недопустимое значение " + tsp.getTypeName(type));
    }
  }

  // Передаём тип от аннотации const только явным элементам литерала.
  // Не выбираем ветвь union и не раскрываем ссылки на другие значения.
  const expected = new WeakMap<Node, Type>();
  function visit(node: Node) {
    if (node.kind === K.ConstStatement && node.type) {
      expected.set(node.value, program.checker.getTypeForNode(node.type));
    }
    if (node.kind === K.ModelProperty || node.kind === K.ObjectLiteralProperty) {
      const field = byField.get(node.id.sv);
      if (field && field !== expected.get(node.value)) literal(node.value, field);
      if (field && node.kind === K.ModelProperty && node.default) literal(node.default, field);
    }
    const type = expected.get(node);
    if (!type) return;
    if (node.kind === K.ObjectLiteral && type.kind === "Model") {
      for (const property of node.properties) {
        if (property.kind !== K.ObjectLiteralProperty) continue;
        const member = tsp.getProperty(type, property.id.sv)?.type ?? type.indexer?.value;
        if (member) expected.set(property.value, member);
      }
    } else if (node.kind === K.ArrayLiteral) {
      const item = type.kind === "Model" && tsp.isArrayModelType(type) ? type.indexer.value : undefined;
      for (const [index, value] of node.values.entries()) {
        const element = type.kind === "Tuple" ? type.values[index] : item;
        if (element) expected.set(value, element);
      }
    } else {
      literal(node, type);
    }
  }
  for (const script of program.sourceFiles.values()) {
    if (program.getSourceFileLocationContext(script.file).type !== "project") continue;
    const pending: Node[] = [script];
    while (pending.length) {
      const node = pending.pop()!;
      visit(node);
      const children: Node[] = [];
      ast.visitChildren(node, child => { children.push(child); });
      for (let i = children.length - 1; i >= 0; i--) pending.push(children[i]);
    }
  }
  return "скаляров " + Object.keys(data.scalars).length + ", примеров " + total;
}
