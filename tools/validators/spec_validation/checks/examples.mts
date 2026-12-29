import type { Program } from "@typespec/compiler";
import type { ExampleCase, Examples, RejectedValue } from "../typespec-options.mjs";
import type { Context } from "./typespec.mjs";

// Проверяем код, строку и файл одновременно. Ошибка в импорте не заменяет ожидаемый отказ.
export async function assertLines({ tsp, virtual, describe }: Context, lines: string[],
                                  expected = new Map<number, string>(), labels = new Map<number, string>()): Promise<void> {
  const { program, source } = await virtual(lines);
  const errors: string[] = [];
  let total = 0;
  for (const diagnostic of program.diagnostics) {
    const location = tsp.getSourceLocation(diagnostic.target);
    if (location?.file.path === source.path) {
      const row = source.getLineAndCharacterOfPosition(location.pos).line;
      if (diagnostic.severity === "error" && expected.get(row) === diagnostic.code) {
        expected.delete(row);
        continue;
      }
      if (++total > 10) continue;
      const label = labels.get(row) ?? lines[row].slice(0, 180);
      errors.push(label + " — " + diagnostic.code + " — " + diagnostic.message);
    } else {
      if (++total <= 10) errors.push(describe(diagnostic));
    }
  }
  total += expected.size;
  for (const [row, code] of expected) {
    if (errors.length >= 10) break;
    const label = labels.get(row) ?? "Строка " + (row + 1);
    errors.push(label + " — ожидалась " + code + " — " + lines[row].slice(0, 180));
  }
  if (total) throw new Error(errors.join("\n") + "\nОшибок " + total);
}

function enumMembers(program: Program, name?: string): Iterable<string | null> {
  if (!name) return [null];
  const [type] = program.resolveTypeReference(name);
  if (type?.kind !== "Enum" || !type.members.size) throw new Error("Нет элементов enum " + name);
  return type.members.keys();
}

function literal(item: ExampleCase, value: RejectedValue, label: string): string {
  if (typeof value === "string") return value;
  const base = item.accept?.[value.from];
  if (!base || base.indexOf(value.replace) < 0 || base.indexOf(value.replace) !== base.lastIndexOf(value.replace)) {
    throw new Error(label + " — нужна единственная подстрока " + value.replace + " в accept[" + value.from + "]");
  }
  if (value.replace === value.with) throw new Error(label + " — замена без изменений");
  return base.replace(value.replace, () => value.with);
}

export async function checkExamples(context: Context, data: Examples): Promise<string> {
  const lines = [...context.imports, ...(data.declarations ?? [])];
  const expected = new Map<number, string>();
  const labels = new Map<number, string>();
  function add(label: string, line: string, error?: string) {
    if (error) expected.set(lines.length, error);
    labels.set(lines.length, label);
    lines.push(line);
  }
  for (const [i, { type, error }] of (data.expressions ?? []).entries()) {
    add("expressions[" + i + "]", "alias SpecType" + i + " = " + type + ";", error);
  }
  for (const [i, item] of (data.cases ?? []).entries()) {
    const key = "cases[" + i + "]";
    for (const member of enumMembers(context.program, item.each)) {
      const fill = (text: string) => member === null ? text : text.replaceAll("{member}", member);
      const test = (value: string, label: string, error?: string) => {
        const sample = "const specSample" + labels.size + ": " + fill(item.type) + " = " + fill(value) + ";";
        add(label + (member ? " (" + member + ")" : ""), sample, error);
      };
      for (const [j, value] of (item.accept ?? []).entries()) test(value, key + ".accept[" + j + "]");
      for (const [code, values] of Object.entries(item.reject ?? {})) {
        for (const [j, value] of values.entries()) {
          const label = key + ".reject." + code + "[" + j + "]";
          test(literal(item, value, label), label, code);
        }
      }
    }
  }
  const rejected = expected.size;
  await assertLines(context, lines, expected, labels);
  return "проверок " + labels.size + ", ожидаемых отказов " + rejected;
}
