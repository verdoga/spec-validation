// Компиляция и тесты используют один экземпляр API закреплённого компилятора.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { checkModels, checkPatterns } from "./contracts.mjs";
import { checkExamples } from "./examples.mjs";

const { compiler, contractModule, root, entries, sources, options } = JSON.parse(readFileSync(0, "utf8"));
const require = createRequire(realpathSync(compiler));
const tsp = await import(pathToFileURL(require.resolve("@typespec/compiler")));
const compilerHost = contractModule && existsSync(contractModule)
  ? (await import(pathToFileURL(contractModule))).contractHost(root, tsp.NodeHost)
  : tsp.NodeHost;
const metadata = pathToFileURL(require.resolve("@typespec/compiler/package.json"));
const ast = await import(new URL(require("@typespec/compiler/package.json").exports["./ast"].import, metadata));
const version = "1.19.0";
if (tsp.MANIFEST.version !== version) {
  throw new Error("Нужен TypeSpec " + version + ", найден " + tsp.MANIFEST.version);
}

const results = [];
const local = file => relative(root, file).split(sep).join("/");
const describe = diagnostic => tsp.formatDiagnostic(diagnostic, { pretty: false });

async function run(id, check) {
  try {
    results.push({ id, ok: true, message: await check() });
  } catch (error) {
    results.push({ id, ok: false, message: error.message });
  }
}

const flags = {
  noEmit: true,
  warningAsError: true,
  linterRuleSet: { extends: ["@typespec/compiler/all"] },
};

async function compileEntries() {
  const remaining = new Set(sources.map(local));
  const dependencies = new Map((options.dependencies ?? []).map(rule => [rule.entry, rule]));
  const errors = [];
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
    const loaded = new Set();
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

// Синтетическая точка входа существует только в памяти. Исходники остаются на диске без изменений.
const imports = entries.map(file => "import " + JSON.stringify(file.split(sep).join("/")) + ";");
async function virtual(lines) {
  const file = join(root, "spec-validation-" + randomUUID() + ".tsp");
  const source = tsp.createSourceFile(lines.join("\n") + "\n", file.split(sep).join("/"));
  const host = {
    ...compilerHost,
    readFile: async path => resolve(path) === file ? source : compilerHost.readFile(path),
    stat: async path => resolve(path) === file
      ? { isFile: () => true, isDirectory: () => false } : compilerHost.stat(path),
    realpath: async path => resolve(path) === file ? source.path : compilerHost.realpath(path),
  };
  return { program: await tsp.compile(host, source.path, flags), source };
}

await run("typespec", compileEntries);
if (options.patterns || options.models || options.examples) {
  const { program } = await virtual(imports);
  if (program.diagnostics.length) {
    results.push({ id: "imports", ok: false, message: program.diagnostics.map(describe).join("\n") });
  } else {
    const context = { tsp, ast, program, virtual, imports, describe };
    if (options.models) await run("models", () => checkModels(context, options.models));
    if (options.patterns) await run("patterns", async () => {
      const source = new URL("./pattern-test.mjs", pathToFileURL(contractModule));
      const { patternTest } = await import(source);
      return checkPatterns({...context, patternTest}, options.patterns);
    });
    for (const { name, data } of options.examples ?? []) {
      await run("examples/" + name, () => checkExamples(context, data));
    }
  }
}
process.stdout.write(JSON.stringify(results));
