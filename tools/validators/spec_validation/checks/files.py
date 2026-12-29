"""Обход дерева исходников без каталогов зависимостей и VCS."""
import os
import re
from fnmatch import fnmatch
from pathlib import Path

from ..timeouts import checked

SKIP = {".git", ".hg", ".svn", ".venv", "__pycache__", "node_modules", ".tools"}


def files(root: Path, suffix: str, *, deadline=None):
    def children(path):
        with os.scandir(path) as items:
            return sorted(checked(items, deadline), key=lambda item: item.name, reverse=True)

    pending = children(root)
    while pending:
        if deadline:
            deadline.remaining()
        item = pending.pop()
        if item.name in SKIP or item.is_symlink():
            continue
        if item.is_dir():
            pending.extend(children(item.path))
        elif item.name.endswith(suffix) and item.is_file() and Path(item.name).suffix == suffix:
            yield Path(item.path)


def local_file(root: Path, path: Path) -> Path:
    target = (root / path).resolve()
    if not target.is_relative_to(root):
        raise ValueError(f"Путь за пределами проекта — {path}")
    if not target.is_file():
        raise FileNotFoundError(f"Файл не найден — {target}")
    return target


def matches(parts, pattern):
    """Маска относительно корня. ** поглощает целые каталоги, без рекурсии glob."""
    i = j = 0
    star = None
    while i < len(parts):
        if j < len(pattern) and pattern[j] == "**":
            star, start = j, i
            j += 1
        elif j < len(pattern) and fnmatch(parts[i], pattern[j]):
            i += 1
            j += 1
        elif star is not None and start < len(parts) - 1:
            start += 1
            i, j = start, star + 1
        else:
            return False
    return j == len(pattern)


def workspace(path, *, deadline=None):
    with path.open(encoding="utf-8-sig") as source:
        return any(re.match(r"^\s*workspace\b", line) for line in checked(source, deadline))


def entries(root, suffix, patterns=(), *, sources=None, deadline=None):
    """Явные пути и маски отсчитываются от проверяемого корня."""
    if sources is None:
        sources = list(files(root, suffix, deadline=deadline))
    if not sources:
        raise ValueError(f"В {root} нет файлов {suffix}")
    if not patterns:
        if suffix == ".dsl":
            workspaces = [p for p in checked(sources, deadline) if workspace(p, deadline=deadline)]
            if not workspaces:
                raise ValueError("Не найдено объявление workspace. Укажите --entry.")
            return workspaces
        return [p for p in sources if p.name == "main.tsp"] or sources
    found = set()
    available = set(sources)
    for pattern in checked(patterns, deadline):
        relative = Path(pattern)
        if relative.is_absolute() or ".." in relative.parts:
            raise ValueError(f"Ожидается относительный путь внутри проекта — {pattern}")
        if any("**" in part and part != "**" for part in relative.parts):
            raise ValueError(f"** должна занимать целый сегмент пути — {pattern}")
        if str(pattern).endswith((os.sep, os.altsep or os.sep)):
            matched = set()
        elif any(c in str(pattern) for c in "*?["):
            matched = {p for p in checked(sources, deadline) if matches(p.relative_to(root).parts, relative.parts)}
        else:
            matched = available.intersection((root / relative,))
        if not matched:
            raise ValueError(f"Не найдено точек входа {suffix} по маске {pattern}")
        found.update(matched)
    return sorted(found)
