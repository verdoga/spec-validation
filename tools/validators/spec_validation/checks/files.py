"""Обход дерева исходников без каталогов зависимостей и VCS."""
import re
from pathlib import Path

SKIP = {".git", ".hg", ".svn", ".venv", "__pycache__", "node_modules", ".tools"}


def files(root: Path, suffix: str):
    for path in sorted(root.iterdir()):
        if path.name in SKIP or path.is_symlink():
            continue
        if path.is_dir():
            yield from files(path, suffix)
        elif path.suffix == suffix and path.is_file():
            yield path


def local_file(root: Path, path: Path) -> Path:
    target = (root / path).resolve()
    if not target.is_relative_to(root):
        raise ValueError(f"Путь за пределами проекта — {path}")
    if not target.is_file():
        raise FileNotFoundError(f"Файл не найден — {target}")
    return target


def entries(root, suffix, patterns=()):
    """Явные пути и маски отсчитываются от проверяемого корня."""
    sources = list(files(root, suffix))
    if not sources:
        raise ValueError(f"В {root} нет файлов {suffix}")
    if not patterns:
        if suffix == ".dsl":
            workspaces = [p for p in sources if re.search(
                r"^\s*workspace\b", p.read_text(encoding="utf-8-sig"), re.MULTILINE)]
            if not workspaces:
                raise ValueError("Не найдено объявление workspace. Укажите --entry.")
            return workspaces
        return [p for p in sources if p.name == "main.tsp"] or sources
    found = set()
    for pattern in patterns:
        if Path(pattern).is_absolute() or ".." in Path(pattern).parts:
            raise ValueError(f"Ожидается относительный путь внутри проекта — {pattern}")
        matches = set(root.glob(pattern)).intersection(sources)
        if not matches:
            raise ValueError(f"Не найдено точек входа {suffix} по маске {pattern}")
        found.update(matches)
    return sorted(found)
