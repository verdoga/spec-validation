"""Командный интерфейс независимых проверок спецификаций."""
import argparse
import json
import subprocess
import sys
from pathlib import Path

from . import suite
from .checks import contracts, links, structurizr, typespec
from .checks.files import files

CHECKS = {
    "typespec": "Компиляция TypeSpec и проверка контрактов",
    "contracts": "Графы контрактов TypeSpec, сценарии Gherkin, покрытие и мутации",
    "structurizr": "Проверка Structurizr DSL и графа связей",
    "links": "Локальные ссылки Markdown и якоря",
}


def plan(args, root):
    config = suite.load((root / args.suite).resolve()) if args.suite else {}
    selected = list(dict.fromkeys(args.check or ()))
    contract_options = config.get("contracts", {})
    strict = args.strong or contract_options.get("strong") or contract_options.get("stage") == "strong"
    if strict:
        if args.suite:
            missing = [key for key in selected if key not in config and key != "contracts"]
            if missing:
                raise ValueError("В наборе отсутствуют проверки — " + ", ".join(missing))
            selected = [key for key in CHECKS if key in config]
        if "contracts" not in selected:
            selected.append("contracts")
        # Унаследовать явные точки входа, если у набора ещё нет раздела contracts.
        if "contracts" not in config and "entries" in config.get("typespec", {}):
            contract_options["entries"] = config["typespec"]["entries"]
        config["contracts"] = contract_options
        if args.strong:
            changes = []
            for name in ("mutationBudget", "mutationKinds", "targets", "depth", "explorationBudget", "specOnly"):
                if name in contract_options:
                    changes.append(name)
                    del contract_options[name]
            if contract_options.get("stage", "all") not in ("all", "strong"):
                changes.append("stage")
            for name, value in contract_options.get("thresholds", {}).items():
                if value < 100:
                    changes.append("thresholds." + name)
                    contract_options["thresholds"][name] = 100
            contract_options.update(stage="strong", strong=True, overrides=changes)
    for path in args.entry or []:
        kind = {".tsp": "typespec", ".dsl": "structurizr"}.get(Path(path).suffix)
        if not kind:
            raise ValueError(f"Точка входа должна иметь расширение .tsp или .dsl — {path}")
        if kind == "typespec" and "contracts" in selected:
            config.setdefault("contracts", {}).setdefault("entries", []).append(path)
            if kind not in selected:
                continue
        if kind not in selected:
            selected.append(kind)
        config.setdefault(kind, {}).setdefault("entries", []).append(path)
    if not selected:
        if args.suite:
            selected = [name for name in CHECKS if name in config]
        else:
            for name, suffix in (("typespec", ".tsp"), ("structurizr", ".dsl")):
                if next(files(root, suffix), None):
                    selected.append(name)
    if args.suite:
        missing = [key for key in selected if key not in config]
        if missing:
            raise ValueError("В наборе отсутствуют проверки — " + ", ".join(missing))
    if not selected:
        raise ValueError("Не найдены .tsp или .dsl. Для документов укажите --check links.")
    return [(name, config.get(name, {})) for name in selected]


def run(root, checks):
    for name, options in checks:
        try:
            if name == "contracts":
                yield contracts.check(root, options)
                continue
            if name == "typespec":
                yield from typespec.check(root, options)
                continue
            if name == "structurizr":
                message = structurizr.check(root, options)
            else:
                message = links.check(root)
            yield dict(id=name, ok=True, message=message)
        except Exception as exc:
            yield dict(id=name, ok=False, message=str(exc) or type(exc).__name__)


def main(argv=None):
    parser = argparse.ArgumentParser(prog="spec-validate", description=__doc__, allow_abbrev=False)
    parser.add_argument("--root", type=Path, help="каталог проверяемого проекта")
    source = parser.add_mutually_exclusive_group()
    source.add_argument("--suite", type=Path, help="JSON-набор относительно корня проекта или абсолютный путь")
    source.add_argument("--entry", action="append", help="файл .tsp или .dsl относительно корня, можно повторить")
    parser.add_argument("--check", action="append", choices=CHECKS, help="выбрать проверку, можно повторить")
    parser.add_argument("--strong", action="store_true", help="все проверки набора и строгий анализ контрактов")
    parser.add_argument("--list", action="store_true", help="показать доступные проверки")
    parser.add_argument("--list-stages", action="store_true", help="перечислить этапы проверки контрактов")
    parser.add_argument("--format", choices=("text", "json"), default="text", help="формат отчёта")
    args = parser.parse_args(argv)
    if args.list_stages:
        return contracts.list_stages(args.format)
    if args.list:
        print(json.dumps(CHECKS, ensure_ascii=False) if args.format == "json" else
              "\n".join(f"{key:14} {value}" for key, value in CHECKS.items()))
        return 0
    try:
        if not args.root or not args.root.is_dir():
            raise ValueError("Укажите существующий каталог проекта через --root")
        root = args.root.resolve()
        checks = plan(args, root)
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as exc:
        if args.format == "json":
            print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False))
        else:
            print(f"Ошибка параметров — {exc}", file=sys.stderr)
        return 2
    results = []
    for item in run(root, checks):
        results.append(item)
        if args.format == "text":
            status = "OK  " if item["ok"] else "FAIL"
            print(f"{status} {item['id']} — {item['message']}",
                  file=sys.stdout if item["ok"] else sys.stderr, flush=True)
            if "graphs" in item.get("report", {}):
                print(json.dumps(item["report"]["graphs"], ensure_ascii=False))
    ok = bool(results) and all(item["ok"] for item in results)
    if args.format == "json":
        print(json.dumps(dict(ok=ok, results=results), ensure_ascii=False, indent=2))
    if any(item.get("inputError") for item in results):
        return 2
    return 0 if ok else 1
