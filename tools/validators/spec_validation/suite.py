"""Явная загрузка входных данных. Проверяемый проект не определяет команды запуска."""
import json
import os
import subprocess
from pathlib import Path

from .checks.files import local_file
from .runtime import TOOLKIT


def unique(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"Повтор ключа JSON — {key}")
        result[key] = value
    return result


def node(script, payload, timeout):
    module = Path(__file__).parent / "checks" / script
    env = dict(os.environ, NODE_PATH=str(TOOLKIT / "node_modules"))
    result = subprocess.run(
        # Непарные суррогаты в отрицательных примерах передаются как JSON-экранирование.
        ["node", str(module)], input=json.dumps(payload), text=True, encoding="utf-8",
        capture_output=True, timeout=timeout, env=env,
    )
    if result.returncode:
        raise ValueError(result.stderr.strip() or f"Node.js завершился с кодом {result.returncode}")
    return result.stdout


def load(path):
    records = []

    def read(kind, file):
        try:
            data = json.loads(file.read_text(encoding="utf-8"), object_pairs_hook=unique)
        except RecursionError as exc:
            raise ValueError(f"{file} — слишком глубокая вложенность JSON") from exc
        except ValueError as exc:
            raise ValueError(f"{file} — {exc}") from exc
        records.append(dict(kind=kind, path=str(file), data=data))
        return data

    config = read("suite", path)
    node("schema.mjs", records, 15)
    records.clear()
    options = config.get("typespec", {})
    dependencies = [rule["entry"] for rule in options.get("dependencies", [])]
    if len(set(dependencies)) != len(dependencies):
        raise ValueError("Повтор точки входа в dependencies")
    if "patterns" in options:
        options["patterns"] = read("patterns", local_file(path.parent, options["patterns"]))
    if "examples" in options:
        options["examples"] = [
            dict(name=name, data=read("examples", local_file(path.parent, name)))
            for name in options["examples"]
        ]
    if records:
        node("schema.mjs", records, 30)
    return config
