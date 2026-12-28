"""Разрешить точки входа и передать их официальному компилятору TypeSpec."""
import json

from .. import runtime, suite
from .files import entries, files


def check(root, options):
    points = entries(root, ".tsp", options.get("entries"))
    payload = {
        "compiler": str(runtime.compiler()),
        "contractModule": str(runtime.TOOLKIT / "tools/contracts/src/compiler.mjs"),
        "root": str(root),
        "options": options,
        "entries": [str(path) for path in points],
        "sources": [str(path) for path in files(root, ".tsp")],
    }
    output = suite.node("typespec.mjs", payload, timeout=120 * (1 + len(points) + len(options.get("examples", []))))
    return json.loads(output)
