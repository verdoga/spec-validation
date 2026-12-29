"""Разрешить точки входа и передать их официальному компилятору TypeSpec."""
import json

from .. import runtime, suite
from ..timeouts import Deadline
from .files import entries, files


def check(root, options, *, timeout=None):
    deadline = Deadline("typespec", timeout)
    sources = list(files(root, ".tsp", deadline=deadline))
    points = entries(root, ".tsp", options.get("entries"), sources=sources, deadline=deadline)
    payload = {
        "compiler": str(runtime.compiler()),
        "contractModule": str(runtime.TOOLKIT / "tools/contracts/src/compiler.mjs"),
        "root": str(root),
        "options": options,
        "entries": [str(path) for path in points],
        "sources": [str(path) for path in sources],
    }
    default = 120 * (1 + len(points) + len(options.get("examples", [])))
    output = suite.node("typespec.mjs", payload, deadline=deadline, default=default)
    results = json.loads(output)
    deadline.remaining()
    return results
