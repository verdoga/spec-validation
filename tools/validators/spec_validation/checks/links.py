"""Check repository-relative inline links and Markdown heading fragments."""
import re
from pathlib import Path
from urllib.parse import unquote, urlsplit

from .files import files


def prose(path):
    fence = None
    for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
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
    for _, line in prose(path):
        if re.match(r"^#{1,6} ", line):
            base = re.sub(r"[^\w -]", "", line.lstrip("# ").lower()).replace(" ", "-")
            name = base
            i = 0
            while name in names:
                i += 1
                name = f"{base}-{i}"
            names.add(name)
    return names


def check(root):
    count = 0
    cache = {}
    paths = list(files(root, ".md"))
    if not paths:
        raise ValueError("Нет документов Markdown")
    for path in paths:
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
    return f"{count} ссылок"
