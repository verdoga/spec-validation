"""Проверки модели Structurizr по данным официального JSON-экспорта."""
import graphlib
import json
import re
import tempfile
from pathlib import Path

from ..runtime import structurizr_war
from ..timeouts import Deadline, checked
from .files import entries, files, local_file


def sources(root, workspace, relationships=None, *, deadline=None):
    seen = set()
    allowed = local_file(root, relationships) if relationships else None
    pending = [(workspace, False)]
    while pending:
        if deadline:
            deadline.remaining()
        path, include = pending.pop()
        if include:
            path = path.resolve()
            if not path.is_relative_to(root):
                raise ValueError(f"Внешнее подключение {path}")
            if path.is_dir():
                pending.extend((part, False) for part in sorted(path.glob("*.dsl"), reverse=True))
                continue
        if isinstance(path, ValueError):
            raise path
        path = local_file(root, path)
        if path in seen:
            raise ValueError(f"Повторное подключение {path}")
        seen.add(path)
        # Закрываем файл до обработки дочернего, сохраняя порядок подключений и ошибок.
        children = []
        with path.open(encoding="utf-8-sig") as source:
            for number, line in enumerate(checked(source, deadline), 1):
                line = line.strip()
                if line.startswith(("//", "#")):
                    continue
                include = re.match(r'^!include\s+(?:"([^"]+)"|(\S+))', line)
                if include:
                    children.append((path.parent / (include[1] or include[2]), True))
                if allowed and path != allowed and "->" in line and "->" in re.sub(r'"(?:\\.|[^"\\])*"|//.*', "", line):
                    children.append((ValueError(f"{path}:{number} — связи разрешены только в {relationships}"), False))
                    break
        pending.extend(reversed(children))
    return seen


def export(root, workspace, *, deadline=None):
    deadline = deadline or Deadline("structurizr")
    war = structurizr_war()
    with tempfile.TemporaryDirectory() as temp:
        for args in (["validate"], ["export", "-f", "json", "-o", temp]):
            command = ["java", "-jar", str(war), *args, "-w", str(workspace)]
            run = deadline.run(command, cwd=root, capture_output=True, text=True, default=120)
            if run.returncode:
                raise ValueError(f"Structurizr {args[0]} — {workspace}\n{run.stdout}{run.stderr}")
        outputs = list(Path(temp).glob("*.json"))
        if len(outputs) != 1:
            raise ValueError(f"Ожидался один JSON-экспорт {workspace}")
        try:
            return json.loads(outputs[0].read_text(encoding="utf-8"))["model"]
        except RecursionError as exc:
            raise ValueError(f"Structurizr — слишком глубокая вложенность JSON в экспорте {workspace}") from exc


def children(model):
    for key in ("people", "softwareSystems", "containers", "components",
                "deploymentNodes", "infrastructureNodes", "softwareSystemInstances", "containerInstances"):
        for item in model.get(key, []):
            yield key, item


def elements(model):
    stack = [children(model)]
    while stack:
        entry = next(stack[-1], None)
        if entry is None:
            stack.pop()
            continue
        yield entry
        stack.append(children(entry[1]))


def inspect(model, rules, *, deadline=None):
    ids, actual = {}, set()
    count = 0
    for kind, item in checked(elements(model), deadline):
        name = item.get("properties", {}).get("structurizr.dsl.identifier", item["id"])
        ids[item["id"]] = name
        if kind == "containers":
            count += 1
        if kind == "components" and "components" in rules:
            actual.add(name)
    graph = dict.fromkeys(ids.values(), frozenset())
    if len(graph) != len(ids) and any(k in rules for k in ("nodes", "acyclic", "components")):
        raise ValueError("Для проверки графа нужны уникальные идентификаторы DSL")
    if "containerCount" in rules:
        if count != rules["containerCount"]:
            raise ValueError(f"Контейнеров {count}, ожидается {rules['containerCount']}")
    if "components" in rules:
        diff = actual ^ set(rules["components"])
        if diff:
            raise ValueError("Расхождение компонентов — " + ", ".join(sorted(diff)))
    nodes = rules.get("nodes", {})
    for _, item in checked(elements(model), deadline):
        source = ids[item["id"]]
        rule = nodes.get(source, {})
        if "group" in rule and item.get("group") != rule["group"]:
            raise ValueError(f"{source} вне группы {rule['group']}")
        for rel in checked(item.get("relationships", []), deadline):
            target = ids[rel["destinationId"]]
            if not graph[source]:
                graph[source] = set()
            graph[source].add(target)
            if "technology" in rule and rel.get("technology") != rule["technology"]:
                raise ValueError(f"{source} -> {target} — требуется {rule['technology']}")
    for source, rule in checked(nodes.items(), deadline):
        required = {source, *rule.get("only", []), *rule.get("forbid", [])}
        missing = {name for name in required if name not in graph}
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


def check(root, options, *, timeout=None):
    deadline = Deadline("structurizr", timeout)
    paths = list(files(root, ".dsl", deadline=deadline))
    points = entries(root, ".dsl", options.get("entries"), sources=paths, deadline=deadline)
    loaded = set()
    edges = 0
    for workspace in points:
        if options.get("allSources") or options.get("relationshipsIn"):
            loaded.update(sources(root, workspace, options.get("relationshipsIn"), deadline=deadline))
        model = export(root, workspace, deadline=deadline)
        edges += inspect(model, options, deadline=deadline)
    if options.get("allSources"):
        missing = set(paths) - loaded
        if missing:
            raise ValueError(f"Не подключён {min(missing)}")
    deadline.remaining()
    return f"моделей {len(points)}, связей {edges}" + (f", DSL-файлов {len(loaded)}" if loaded else "")
