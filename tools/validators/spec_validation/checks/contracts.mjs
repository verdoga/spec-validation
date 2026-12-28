import { assertLines } from "./examples.mjs";

function projectTypes({ tsp, program }, kind) {
  const types = new Map();
  // Нужны именованные объявления. Повторно обходить их ссылки и базовые
  // типы не требуется, в том числе у длинных или циклических цепочек.
  const pending = [program.getGlobalNamespaceType()];
  while (pending.length) {
    const ns = pending.pop();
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

function matches(name, glob) {
  if (glob.endsWith(".*")) return name.startsWith(glob.slice(0, -1));
  return name === glob;
}

// Индексируем только те группы, которые запрашивают правила.
function modelIndex(context, rules) {
  const all = [], exact = new Map(), bases = new Map(), fields = new Map(), spaces = new Map();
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
    bases.get(base)?.push(row);
    if (fields.size) for (const key of type.properties.keys()) fields.get(key)?.push(row);
    if (spaces.size) for (let i = name.indexOf("."); i >= 0; i = name.indexOf(".", i + 1)) {
      spaces.get(name.slice(0, i))?.push(row);
    }
  }
  return select => {
    if (select.name && !select.name.endsWith(".*")) return exact.has(select.name) ? [exact.get(select.name)] : [];
    return bases.get(select.base) ?? fields.get(select.has) ?? spaces.get(select.name?.slice(0, -2)) ?? all;
  };
}

export async function checkModels(context, rules) {
  const { tsp, imports } = context;
  const candidates = modelIndex(context, rules);
  const references = new Map();
  const aliases = [...imports];
  const seen = new Set();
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
        if (!references.has(expected)) references.set(expected, context.program.resolveTypeReference(expected)[0]);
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
        const fill = text => text.replaceAll("{type}", name).replaceAll("{namespace}", tsp.getNamespaceFullName(type.namespace));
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

// TypeSpec не применяет @pattern при присваивании литералов. Проверяем всю цепочку scalar.
export function checkPatterns(context, data) {
  const { tsp, ast, program, patternTest } = context;
  const types = projectTypes(context, "scalars");
  const rules = new Map();
  const byField = new Map();
  for (const [name, type] of types) {
    const pattern = tsp.getPattern(program, type);
    if (pattern === undefined) continue;
    if (data.coverAll && !Object.hasOwn(data.scalars, name)) {
      throw new Error("Нет примеров @pattern для " + name);
    }
    const test = data.scalars[name];
    function checked(source, label, flags) {
      const matches = patternTest(source, {flags});
      return value => {
        const result = matches(value);
        if (result === undefined) throw new Error(name + " — превышен лимит проверки " + label);
        return result;
      };
    }
    const forbidden = (test?.forbid ?? []).map((value, i) => checked(value, "forbid[" + i + "]", "iu"));
    const matches = checked(pattern, "@pattern", "u");
    rules.set(type, value => matches(value) && !forbidden.some(check => check(value.trim())));
    if (test?.field) {
      if (byField.has(test.field)) throw new Error("Неоднозначное правило для поля " + test.field);
      byField.set(test.field, type);
    }
  }

  function accepts(type, value) {
    for (let current = type; current; current = current.baseScalar) {
      if (rules.has(current) && !rules.get(current)(value)) return false;
    }
    return true;
  }

  let total = 0;
  for (const [name, test] of Object.entries(data.scalars)) {
    const type = types.get(name);
    if (!rules.has(type)) throw new Error(name + " — отсутствует скаляр с @pattern");
    if (test.pattern !== undefined && tsp.getPattern(program, type) !== test.pattern) {
      throw new Error(name + " — изменён @pattern");
    }
    if (test.minLength !== undefined && tsp.getMinLength(program, type) !== test.minLength) {
      throw new Error(name + " — изменён @minLength");
    }
    for (const [values, expected] of [[test.accept, true], [test.reject, false]]) {
      for (const value of values ?? []) {
        total++;
        if (accepts(type, value) !== expected) {
          throw new Error(name + " — " + (expected ? "отклонено " : "принято ") + JSON.stringify(value));
        }
      }
    }
  }

  const { SyntaxKind: K } = ast;
  function visit(node) {
    let type;
    if (node.kind === K.ConstStatement && node.type && node.value.kind === K.StringLiteral) {
      type = program.checker.getTypeForNode(node.type);
    } else if ((node.kind === K.ObjectLiteralProperty || node.kind === K.ModelProperty)
                && node.value.kind === K.StringLiteral) {
      type = byField.get(node.id.sv);
    }
    if (type?.kind === "Scalar" && !accepts(type, node.value.value)) {
      const { file, pos } = tsp.getSourceLocation(node);
      const line = file.getLineAndCharacterOfPosition(pos).line + 1;
      throw new Error(file.path + ":" + line + " — недопустимое значение " + tsp.getTypeName(type));
    }
  }
  for (const script of program.sourceFiles.values()) {
    if (program.getSourceFileLocationContext(script.file).type !== "project") continue;
    const pending = [script];
    while (pending.length) {
      const node = pending.pop();
      visit(node);
      const children = [];
      ast.visitChildren(node, child => { children.push(child); });
      for (let i = children.length - 1; i >= 0; i--) pending.push(children[i]);
    }
  }
  return "скаляров " + Object.keys(data.scalars).length + ", примеров " + total;
}
