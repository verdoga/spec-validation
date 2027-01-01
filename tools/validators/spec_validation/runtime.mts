import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { targetPath } from "./checks/paths.mjs";
import { TimedOut } from "./process.mjs";

function expand(path: string): string {
  const expanded = path.replace(/^~(?=$|[\\/])/, () => homedir());
  return targetPath(process.cwd(), expanded);
}

export const PROJECT = dirname(import.meta.dirname);
export const TOOLKIT = expand(process.env.SPEC_VALIDATION_HOME ?? dirname(dirname(PROJECT)));

// Общие модули берём из той же установки, что и CLI контрактов.
// При отдельной подстановке исполняемого файла используем пакет workspace.
export function contractSource(name: "compare-cli" | "compute-limits" | "entry-pattern" | "fixture-cli" | "skip-plan" | "stages"): string {
  const path = join(TOOLKIT, "tools", "contracts", "src", name + ".mjs");
  return existsSync(path) ? pathToFileURL(path).href : "@spec-validation/contracts/src/" + name + ".mjs";
}

export function structurizrWar(): string {
  const path = expand(process.env.STRUCTURIZR_WAR ?? join(TOOLKIT, ".tools", "structurizr.war"));
  if (!statSync(path, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Не найден ${path}. Задайте STRUCTURIZR_WAR.`);
  }
  return path;
}

/** Остаток в миллисекундах для child_process. Ноль оставляет команду без лимита. */
export function deadline(phase: string, seconds?: number): () => number {
  if (!seconds) return () => 0;
  const end = performance.now() + seconds * 1000;
  return () => {
    const left = end - performance.now();
    if (left <= 0) throw new TimedOut(phase, seconds);
    return Math.ceil(left);
  };
}
