"""Разрешить точки входа и передать их официальному компилятору TypeSpec."""
import json

from .. import runtime, suite
from .files import entries, files


def check(root, options):
    sources = list(files(root, ".tsp"))
    points = entries(root, ".tsp", options.get("entries"), sources=sources)
    payload = {
        "compiler": str(runtime.compiler()),
        "contractModule": str(runtime.TOOLKIT / "tools/contracts/src/compiler.mjs"),
        "root": str(root),
        "options": options,
        "entries": [str(path) for path in points],
        "sources": [str(path) for path in sources],
    }
    output = suite.node("typespec.mjs", payload, timeout=120 * (1 + len(points) + len(options.get("examples", []))))
    return json.loads(output)
