"""Check repository-relative inline links and Markdown heading fragments."""
import re
import sys
from pathlib import Path
from urllib.parse import unquote, urlsplit

from ..runtime import PROJECT
from ..timeouts import Deadline
from .files import files


def prose(path):
    with path.open(encoding="utf-8") as source:
        yield from lines(source)


def lines(source):
    fence = None
    for number, line in enumerate(source, 1):
        line = line.rstrip("\r\n")
        if fence:
            if re.fullmatch(fence, line):
                fence = None
            continue
        start = re.match(r"^ {0,3}(`{3,}|~{3,})", line)
        if start:
            token = start[1]
            fence = r" {0,3}" + token[0] + "{%d,}" % len(token) + r"\s*"
        elif not line.startswith(("    ", "\t")):
            yield number, line


def anchors(path):
    names = set()
    counters = {}
    for _, line in prose(path):
        if re.match(r"^#{1,6} ", line):
            base = re.sub(r"[^\w -]", "", line.lstrip("# ").lower()).replace(" ", "-")
            name = base
            i = counters.get(base, 0)
            while name in names:
                i += 1
                name = f"{base}-{i}"
            counters[base] = i
            names.add(name)
    return names


def check(root, *, timeout=None):
    if timeout:
        # Отдельный процесс позволяет прервать и чтение, и поиск по строке на любой ОС.
        command = [sys.executable, "-B", "-E", "-X", "utf8", "-m", __name__, str(root.resolve())]
        result = Deadline("links", timeout).run(command, cwd=PROJECT, capture_output=True, encoding="utf-8")
        if result.returncode:
            raise ValueError(result.stderr.strip() or f"Python завершился с кодом {result.returncode}")
        return result.stdout.strip()
    count = 0
    cache = {}
    found = False
    for path in files(root, ".md"):
        found = True
        for number, line in prose(path):
            line = re.sub(r"`[^`]*`", "", line)
            for href in re.findall(r"\]\(([^\s)]*)", line):
                url = urlsplit(href)
                if url.scheme or url.netloc:
                    continue
                dest = unquote(url.path)
                target = (path.parent / dest).resolve() if dest else path
                where = f"{path}:{number} — {href}"
                if not href or Path(dest).is_absolute() or not target.is_relative_to(root):
                    raise ValueError(f"DOC-004 {where}")
                if not target.exists():
                    raise ValueError(f"DOC-005 {where}")
                if url.fragment and target.suffix == ".md" and target.is_file():
                    if target not in cache:
                        cache[target] = anchors(target)
                    if unquote(url.fragment) not in cache[target]:
                        raise ValueError(f"DOC-005 {where}")
                count += 1
    if not found:
        raise ValueError("Нет документов Markdown")
    return f"{count} ссылок"


if __name__ == "__main__":
    try:
        print(check(Path(sys.argv[1])))
    except Exception as exc:
        sys.exit(str(exc) or type(exc).__name__)
