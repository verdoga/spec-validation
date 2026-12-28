import { assertLines } from "./examples.mjs";

function projectTypes({ tsp, program }, kind) {
  const types = new Map();
  tsp.navigateProgram(program, {
    [kind](type) {
      if (!type.name || !type.node || type.templateMapper) return;
      const location = tsp.getSourceLocation(type);
      if (program.getSourceFileLocationContext(location.file).type === "project") {
        types.set(tsp.getTypeName(type), type);
      }
    },
  });
  return types;
}

function matches(name, glob) {
  if (glob.endsWith(".*")) return name.startsWith(glob.slice(0, -1));
  return name === glob;
}

export async function checkModels(context, rules) {
  const { tsp, imports } = context;
  const models = projectTypes(context, "model");
  const aliases = [...imports];
  const seen = new Set();
  let instantiations = 0;
  for (const [index, rule] of rules.entries()) {
    const select = rule.select;
    let matched = 0;
    for (const [name, type] of models) {
      const base = type.baseModel && tsp.getTypeName(type.baseModel);
      const error = type.decorators.some(d => d.definition?.name === "@error");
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
        const [wanted] = context.program.resolveTypeReference(expected);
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
  const { tsp, ast, program } = context;
  const types = projectTypes(context, "scalar");
  const rules = new Map();
  const byField = new Map();
  for (const [name, type] of types) {
    const pattern = tsp.getPattern(program, type);
    if (pattern === undefined) continue;
    if (data.coverAll && !Object.hasOwn(data.scalars, name)) {
      throw new Error("Нет примеров @pattern для " + name);
    }
    const test = data.scalars[name];
    const forbidden = (test?.forbid ?? []).map(value => new RegExp(value, "iu"));
    const regex = new RegExp(pattern, "u");
    rules.set(type, value => regex.test(value) && !forbidden.some(re => re.test(value.trim())));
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
    ast.visitChildren(node, visit);
  }
  for (const script of program.sourceFiles.values()) {
    if (program.getSourceFileLocationContext(script.file).type === "project") visit(script);
  }
  return "скаляров " + Object.keys(data.scalars).length + ", примеров " + total;
}
