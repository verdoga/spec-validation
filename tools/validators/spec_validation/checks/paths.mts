import { lstatSync, readlinkSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";

const separator = sep === "/" ? /\// : /[\\/]/;

// Если промежуточный сегмент — обычный файл, конечной цели тоже не существует.
export function fileInfo(path: string, follow = true) {
  try {
    return (follow ? statSync : lstatSync)(path, { throwIfNoEntry: false });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOTDIR") return undefined;
    throw error;
  }
}

/** Обрабатываем .. после раскрытия симлинков, включая ссылки на отсутствующие файлы. */
export function targetPath(base: string, path: string): string {
  let directory = isAbsolute(path) ? parse(path).root : base;
  let parts = path.slice(isAbsolute(path) ? directory.length : 0).split(separator).reverse();
  let links = 0;
  while (parts.length) {
    const name = parts.pop()!;
    if (!name || name === ".") continue;
    if (name === "..") {
      directory = dirname(directory);
      continue;
    }
    const next = join(directory, name);
    if (!fileInfo(next, false)?.isSymbolicLink()) {
      directory = next;
      continue;
    }
    if (++links > 40) throw new Error(`Слишком много символических ссылок — ${path}`);
    const link = readlinkSync(next);
    const root = parse(link).root;
    if (root) directory = root;
    parts = parts.concat(link.slice(root.length).split(separator).reverse());
  }
  return directory;
}

export function inside(root: string, path: string): boolean {
  const local = relative(root, path);
  return local !== ".." && !local.startsWith(".." + sep) && !isAbsolute(local);
}

export function localFile(root: string, path: string): string {
  const target = targetPath(resolve(root), path);
  if (!inside(root, target)) throw new Error(`Путь за пределами проекта — ${path}`);
  if (!fileInfo(target)?.isFile()) throw new Error(`Файл не найден — ${target}`);
  return target;
}
