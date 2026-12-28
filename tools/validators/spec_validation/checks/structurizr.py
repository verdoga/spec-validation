"""Проверки модели Structurizr по данным официального JSON-экспорта."""
import graphlib
import json
import re
import subprocess
import tempfile
from pathlib import Path

from ..runtime import structurizr_war
from .files import entries, files, local_file


def sources(root, workspace, relationships=None):
    seen = set()
    allowed = local_file(root, relationships) if relationships else None

    def visit(path):
        path = local_file(root, path)
        if path in seen:
            raise ValueError(f"Повторное подключение {path}")
        seen.add(path)
        for number, line in enumerate(path.read_text(encoding="utf-8-sig").splitlines(), 1):
            line = line.strip()
            if line.startswith(("//", "#")):
                continue
            include = re.match(r'^!include\s+(?:"([^"]+)"|(\S+))', line)
            if include:
                child = (path.parent / (include[1] or include[2])).resolve()
                if not child.is_relative_to(root):
                    raise ValueError(f"Внешнее подключение {child}")
                if child.is_dir():
                    for part in sorted(child.glob("*.dsl")):
                        visit(part)
                else:
                    visit(child)
            if allowed and path != allowed and "->" in re.sub(r'"(?:\\.|[^"\\])*"|//.*', "", line):
                raise ValueError(f"{path}:{number} — связи разрешены только в {relationships}")

    visit(workspace)
    return seen


def export(root, workspace):
    war = structurizr_war()
    with tempfile.TemporaryDirectory() as temp:
        for args in (["validate"], ["export", "-f", "json", "-o", temp]):
            command = ["java", "-jar", str(war), *args, "-w", str(workspace)]
            run = subprocess.run(command, cwd=root, capture_output=True, text=True, timeout=120)
            if run.returncode:
                raise ValueError(f"Structurizr {args[0]} — {workspace}\n{run.stdout}{run.stderr}")
        outputs = list(Path(temp).glob("*.json"))
        if len(outputs) != 1:
            raise ValueError(f"Ожидался один JSON-экспорт {workspace}")
        return json.loads(outputs[0].read_text(encoding="utf-8"))["model"]


def elements(model):
    for key in ("people", "softwareSystems", "containers", "components",
                "deploymentNodes", "infrastructureNodes", "softwareSystemInstances", "containerInstances"):
        for item in model.get(key, []):
            yield key, item
            yield from elements(item)


def inspect(model, rules):
    items = list(elements(model))
    ids = {item["id"]: item.get("properties", {}).get("structurizr.dsl.identifier", item["id"])
           for _, item in items}
    graph = {name: set() for name in ids.values()}
    if len(graph) != len(ids) and any(k in rules for k in ("nodes", "acyclic", "components")):
        raise ValueError("Для проверки графа нужны уникальные идентификаторы DSL")
    if "containerCount" in rules:
        count = sum(kind == "containers" for kind, _ in items)
        if count != rules["containerCount"]:
            raise ValueError(f"Контейнеров {count}, ожидается {rules['containerCount']}")
    if "components" in rules:
        actual = {ids[item["id"]] for kind, item in items if kind == "components"}
        diff = actual ^ set(rules["components"])
        if diff:
            raise ValueError("Расхождение компонентов — " + ", ".join(sorted(diff)))
    nodes = rules.get("nodes", {})
    for _, item in items:
        source = ids[item["id"]]
        rule = nodes.get(source, {})
        if "group" in rule and item.get("group") != rule["group"]:
            raise ValueError(f"{source} вне группы {rule['group']}")
        for rel in item.get("relationships", []):
            target = ids[rel["destinationId"]]
            graph[source].add(target)
            if "technology" in rule and rel.get("technology") != rule["technology"]:
                raise ValueError(f"{source} -> {target} — требуется {rule['technology']}")
    for source, rule in nodes.items():
        required = {source, *rule.get("only", []), *rule.get("forbid", [])}
        missing = required - graph.keys()
        if missing:
            raise ValueError("В модели нет узлов — " + ", ".join(sorted(missing)))
        if "only" in rule and graph[source] != set(rule["only"]):
            raise ValueError(f"{source} — ожидается {rule['only']}, получено {sorted(graph[source])}")
        forbidden = graph[source].intersection(rule.get("forbid", []))
        if forbidden:
            raise ValueError(f"{source} — запрещённые связи {sorted(forbidden)}")
    if rules.get("acyclic"):
        try:
            graphlib.TopologicalSorter(graph).prepare()
        except graphlib.CycleError as exc:
            raise ValueError("Цикл — " + " -> ".join(exc.args[1])) from exc
    return sum(map(len, graph.values()))


def check(root, options):
    points = entries(root, ".dsl", options.get("entries"))
    loaded = set()
    edges = 0
    for workspace in points:
        if options.get("allSources") or options.get("relationshipsIn"):
            loaded.update(sources(root, workspace, options.get("relationshipsIn")))
        edges += inspect(export(root, workspace), options)
    if options.get("allSources"):
        missing = set(files(root, ".dsl")) - loaded
        if missing:
            raise ValueError(f"Не подключён {min(missing)}")
    return f"моделей {len(points)}, связей {edges}" + (f", DSL-файлов {len(loaded)}" if loaded else "")
