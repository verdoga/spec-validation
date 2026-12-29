import { randomUUID } from "node:crypto";
import { join, relative, resolve, sep } from "node:path";
import type { CompilerHost, CompilerOptions, Diagnostic, Program, SourceFile } from "@typespec/compiler";
import { deadline } from "../runtime.mjs";
import type { TypeSpecOptions } from "../typespec-options.mjs";
import { compiler, loadCompiler, loadPatternTest, version } from "./compiler-location.mjs";
import { checkModels, checkPatterns } from "./contracts.mjs";
import { checkExamples } from "./examples.mjs";
import { entries as resolveEntries, files } from "./files.mjs";

type Compiler = Awaited<ReturnType<typeof loadCompiler>>;
export interface Context {
  tsp: Compiler["tsp"];
  ast: Compiler["ast"];
  program: Program;
  imports: string[];
  describe(diagnostic: Diagnostic): string;
  virtual(lines: readonly string[]): Promise<{ program: Program; source: SourceFile }>;
}

interface Result {
  id: string;
  ok: boolean;
  message: string;
}

const flags: CompilerOptions = {
  noEmit: true,
  warningAsError: true,
  linterRuleSet: { extends: ["@typespec/compiler/all"] },
};

async function compileEntries(root: string, options: TypeSpecOptions, entries: string[], sources: string[],
                              { tsp, host: compilerHost }: Compiler, describe: Context["describe"]): Promise<string> {
  const local = (file: string) => relative(root, file).split(sep).join("/");
  const remaining = new Set(sources.map(local));
  const dependencies = new Map((options.dependencies ?? []).map(rule => [rule.entry, rule]));
  const errors: string[] = [];
  for (const entry of entries) {
    const name = local(entry);
    const [config, diagnostics] = await tsp.resolveCompilerOptions(compilerHost, {
      entrypoint: entry, cwd: root, env: process.env,
    });
    const program = await tsp.compile(compilerHost, entry, { ...config, ...flags });
    for (const group of [diagnostics, program.diagnostics]) {
      for (const d of group) errors.push(name + "\n" + describe(d));
    }
    const rule = dependencies.get(name);
    const loaded = new Set<string>();
    for (const [file, script] of program.sourceFiles) {
      if (program.getSourceFileLocationContext(script.file).type !== "project") continue;
      const path = local(file);
      remaining.delete(path);
      if (rule) loaded.add(path);
    }
    if (!rule) continue;
    dependencies.delete(name);
    const allowed = new Set(rule.allow);
    const dirs = new Set(rule.allow.map(dir => dir.replace(/\/$/, "") + "/"));
    for (const path of loaded) {
      if (path === name || allowed.has(path)) continue;
      let ok = false;
      for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) {
        if (dirs.has(path.slice(0, i + 1))) {
          ok = true;
          break;
        }
      }
      if (!ok) errors.push(name + " — недопустимый импорт " + path);
    }
    for (const path of rule.require ?? []) {
      if (!loaded.has(path)) errors.push(name + " — отсутствует обязательный импорт " + path);
    }
  }
  for (const name of dependencies.keys()) errors.push("Не проверена точка входа " + name);
  if (options.allSources && remaining.size) errors.push("Не подключены — " + [...remaining].join(", "));
  if (errors.length) throw new Error(errors.join("\n"));
  return "TypeSpec " + version + ", точек входа " + entries.length + ", исходников " + (sources.length - remaining.size);
}

export async function check(root: string, options: TypeSpecOptions, timeout?: number,
                            defaultDeadline?: (seconds: number) => void): Promise<Result[]> {
  const tick = deadline("typespec", timeout);
  const sources = files(root, ".tsp", tick);
  const entries = resolveEntries(root, ".tsp", options.entries, sources, tick);
  const bin = compiler();
  tick();
  if (timeout === undefined) defaultDeadline?.(120 * (1 + entries.length + (options.examples?.length ?? 0)));

  const session = await loadCompiler(root, bin);
  const { tsp, ast, host: compilerHost } = session;
  const describe = (diagnostic: Diagnostic) => tsp.formatDiagnostic(diagnostic, { pretty: false });
  const results: Result[] = [];

  async function run(id: string, action: () => Promise<string>) {
    tick();
    try {
      results.push({ id, ok: true, message: await action() });
    } catch (error) {
      results.push({ id, ok: false, message: error instanceof Error ? error.message : String(error) });
    }
    tick();
  }

  await run("typespec", () => compileEntries(root, options, entries, sources, session, describe));
  const { models, patterns, examples } = options;
  if (!models && !patterns && !examples) return results;

  // Синтетическая точка входа существует только в памяти. Исходники остаются на диске без изменений.
  const imports = entries.map(file => "import " + JSON.stringify(file.split(sep).join("/")) + ";");
  async function virtual(lines: readonly string[]) {
    const file = join(root, "spec-validation-" + randomUUID() + ".tsp");
    const source = tsp.createSourceFile(lines.join("\n") + "\n", file.split(sep).join("/"));
    const host: CompilerHost = {
      ...compilerHost,
      readFile: async path => resolve(path) === file ? source : compilerHost.readFile(path),
      stat: async path => resolve(path) === file
        ? { isFile: () => true, isDirectory: () => false } : compilerHost.stat(path),
      realpath: async path => resolve(path) === file ? source.path : compilerHost.realpath(path),
    };
    return { program: await tsp.compile(host, source.path, flags), source };
  }

  const { program } = await virtual(imports);
  tick();
  if (program.diagnostics.length) {
    results.push({ id: "imports", ok: false, message: program.diagnostics.map(describe).join("\n") });
    return results;
  }
  const context = { tsp, ast, program, virtual, imports, describe };
  if (models) await run("models", () => checkModels(context, models));
  if (patterns) await run("patterns", async () => checkPatterns({ ...context, patternTest: await loadPatternTest() }, patterns));
  for (const { name, data } of examples ?? []) {
    await run("examples/" + name, () => checkExamples(context, data));
  }
  return results;
}
