import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { CompilerHost } from "@typespec/compiler";
import { PROJECT, TOOLKIT } from "../runtime.mjs";
import { targetPath } from "./files.mjs";

function findOnPath(name: string): string | undefined {
  if (basename(name) !== name) return;
  const suffixes = process.platform === "win32" ? (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";") : [];
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    for (const suffix of ["", ...suffixes]) {
      const path = join(dir, name + suffix);
      try {
        accessSync(path, constants.X_OK);
        if (statSync(path).isFile()) return realpathSync(path);
      } catch {
        // Продолжаем поиск исполняемого файла в следующем каталоге PATH.
      }
    }
  }
}

export function compiler(): string {
  const override = process.env.TSP_BIN;
  if (override) {
    const path = findOnPath(override) ?? targetPath(process.cwd(), override.replace(/^~(?=$|[\\/])/, () => homedir()));
    if (statSync(path, { throwIfNoEntry: false })?.isFile()) return path;
    throw new Error("TSP_BIN не найден — " + override);
  }
  const name = process.platform === "win32" ? "tsp.cmd" : "tsp";
  for (const folder of [PROJECT, TOOLKIT]) {
    const path = join(folder, "node_modules", ".bin", name);
    if (statSync(path, { throwIfNoEntry: false })?.isFile()) return path;
  }
  throw new Error("Не найден TypeSpec. Выполните npm ci в spec-validation или задайте TSP_BIN.");
}

export const version = "1.19.0";
const contractModule = pathToFileURL(join(TOOLKIT, "tools", "contracts", "src", "compiler.mjs"));

// API компилятора и синтаксического дерева берём из одной установки, в том числе при TSP_BIN.
export async function loadCompiler(root: string, bin: string) {
  const require = createRequire(realpathSync(bin));
  const tsp: typeof import("@typespec/compiler") = await import(pathToFileURL(require.resolve("@typespec/compiler")).href);
  if (tsp.MANIFEST.version !== version) throw new Error("Нужен TypeSpec " + version + ", найден " + tsp.MANIFEST.version);
  const metadata = pathToFileURL(require.resolve("@typespec/compiler/package.json"));
  const pkg: typeof import("@typespec/compiler/package.json") = require("@typespec/compiler/package.json");
  const ast: typeof import("@typespec/compiler/ast") = await import(new URL(pkg.exports["./ast"].import, metadata).href);

  let host = tsp.NodeHost;
  if (existsSync(contractModule)) {
    const plugin: { contractHost(root: string, host: CompilerHost): CompilerHost } = await import(contractModule.href);
    host = plugin.contractHost(root, host);
  }
  return { tsp, ast, host };
}

export type PatternTest = (source: string, options: { flags: "u" | "iu" }) => (value: string) => boolean | undefined;

export async function loadPatternTest(): Promise<PatternTest> {
  const plugin: { patternTest: PatternTest } = await import(new URL("./pattern-test.mjs", contractModule).href);
  return plugin.patternTest;
}
