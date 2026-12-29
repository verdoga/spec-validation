"""Командный интерфейс независимых проверок спецификаций."""
import argparse
import contextlib
import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from . import contract_options, suite, timeouts
from .checks import contracts, links, structurizr, typespec
from .checks.files import files

CHECKS = {
    "typespec": "Компиляция TypeSpec и проверка контрактов",
    "contracts": "Графы контрактов TypeSpec, сценарии Gherkin, покрытие и мутации",
    "structurizr": "Проверка Structurizr DSL и графа связей",
    "links": "Локальные ссылки Markdown и якоря",
}


def plan(args, root, config):
    if args.clear_cache is not None:
        return [("contracts", {"clearCache": args.clear_cache})]
    selected = list(dict.fromkeys(args.check or ()))
    explicit = contract_options.from_cli(args)
    isolated = contract_options.isolated(args)
    if isolated:
        selected = ["contracts"]
    inherited = config.get("contracts", {})
    strict = args.strong or (not isolated and (inherited.get("strong") or inherited.get("stage") == "strong"))
    if args.spec_only and (strict or args.stage == "strong"):
        raise ValueError("--spec-only несовместим с режимом strong")
    if strict and args.suite and args.feature:
        raise ValueError("Нельзя менять выбор сценариев набора через --feature при полном запуске strong")
    if strict or explicit:
        if args.suite and (strict or not selected):
            missing = [key for key in selected if key not in config and key != "contracts"]
            if missing:
                raise ValueError("В наборе отсутствуют проверки — " + ", ".join(missing))
            selected = [key for key in CHECKS if key in config]
        if "contracts" not in selected:
            selected.append("contracts")
    entries = args.entry or ()
    if entries and selected == ["contracts"]:
        # Для одних контрактов маску (например, main.*) разрешает Node.
        # Явный DSL в смешанном запуске по-прежнему выбирает Structurizr.
        if any(Path(path).suffix == ".dsl" for path in entries):
            if isolated or args.prepared is not None:
                raise ValueError("Этап контрактов не поддерживает точки входа .dsl")
        else:
            explicit["entries"] = entries
            entries = ()
    if strict or explicit:
        config["contracts"] = contract_options.merge(config, explicit)
    for path in entries:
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


def run(root, checks, *, text=False, open_report=None, limits=None):
    limits = limits or {}
    for name, options in checks:
        try:
            if name == "contracts":
                try:
                    report_file = open_report() if open_report else None
                    yield contracts.check(root, options, text=text, report_file=report_file, limits=limits)
                except OSError as exc:
                    if not open_report:
                        raise
                    raise ValueError(f"Не удалось сформировать отчёт контрактов — {exc}") from exc
                continue
            if name == "typespec":
                yield from typespec.check(root, options, timeout=limits.get(name))
                continue
            if name == "structurizr":
                message = structurizr.check(root, options, timeout=limits.get(name))
            else:
                message = links.check(root, timeout=limits.get(name))
            yield dict(id=name, ok=True, message=message)
        except timeouts.TimedOut as exc:
            yield exc.result()
        except Exception as exc:
            yield dict(id=name, ok=False, message=str(exc) or type(exc).__name__)


def write_results(ok, results, report_file):
    """Вставить уже сформированный JSON без повторного разбора всех узлов в Python."""
    if report_file is None:
        json.dump(dict(ok=ok, results=results), sys.stdout, ensure_ascii=False, indent=2)
        print()
        return
    print('{"ok": ' + json.dumps(ok) + ', "results": [', end="")
    for i, item in enumerate(results):
        if i:
            print(",", end="")
        if item.get("report") is report_file:
            fields = {k: v for k, v in item.items() if k != "report"}
            print(json.dumps(fields, ensure_ascii=False)[:-1] + ', "report": ', end="")
            shutil.copyfileobj(report_file, sys.stdout)
            print("}", end="")
        else:
            json.dump(item, sys.stdout, ensure_ascii=False)
    print("]}")


def main(argv=None):
    parser = argparse.ArgumentParser(prog="spec-validate", description=__doc__, allow_abbrev=False)
    parser.add_argument("--root", action="append", metavar="DIR", help="каталог проверяемого проекта")
    parser.add_argument("--suite", type=Path, help="JSON-набор относительно корня проекта или абсолютный путь")
    parser.add_argument("--entry", action="append", help="файл или маска от корня, можно повторить. "
                        "С --suite только для отдельного этапа контрактов без --strong")
    parser.add_argument("--check", action="append", choices=CHECKS, help="выбрать проверку, можно повторить")
    parser.add_argument("--timeout", action="append", default=[], metavar="NAME=SECONDS",
                        help=f"целые секунды от 0 до {timeouts.MAX_SECONDS}, 0 отключает. "
                             "Любая настройка фазы снимает стандартный лимит contracts в 300 с, "
                             "даже если фаза не запущена. Явный --timeout contracts=N сохраняется. "
                             "Можно повторить для разных имён — "
                             + ", ".join(timeouts.NAMES))
    parser.add_argument("--strong", action="store_true", help="все проверки набора и строгий анализ контрактов")
    parser.add_argument("--require-formalization", action="store_true",
                        help="требовать поведенческий контракт или обоснованное исключение для каждой операции")
    parser.add_argument("--spec-only", action="store_true", help="проверить контракты без Gherkin")
    parser.add_argument("--list", action="store_true", help="показать доступные проверки")
    parser.add_argument("--list-stages", action="store_true", help="перечислить этапы проверки контрактов")
    parser.add_argument("--format", choices=("text", "json"), default="text", help="формат отчёта")
    contract_options.add_arguments(parser)
    args = parser.parse_args(argv)
    try:
        contract_options.validate(args)
        overrides = timeouts.parse(args.timeout)
        if args.list_stages or args.vocabulary:
            return contracts.list_stages(args.format, vocabulary=args.vocabulary)
        if args.list:
            print(json.dumps(CHECKS, ensure_ascii=False) if args.format == "json" else
                  "\n".join(f"{key:14} {value}" for key, value in CHECKS.items()))
            return 0
        if not args.root or not Path(args.root).is_dir():
            raise ValueError("Укажите существующий каталог проекта через --root")
        root = Path(args.root).resolve()
        config = {}
        if args.suite:
            config = suite.load((root / args.suite).resolve(), schema_timeout=overrides.get("schema"))
        limits = {**config.get("timeouts", {}), **overrides}
        checks = plan(args, root, config)
    except timeouts.TimedOut as exc:
        if args.format == "json":
            write_results(False, [exc.result()], None)
        else:
            print(f"FAIL {exc.phase} — {exc}", file=sys.stderr)
        return 1
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as exc:
        if args.format == "json":
            print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False))
        else:
            print(f"Ошибка параметров — {exc}", file=sys.stderr)
        return 2
    text = args.format == "text"
    with contextlib.ExitStack() as scope:
        report_file = None

        def open_report():
            nonlocal report_file
            report_file = scope.enter_context(tempfile.TemporaryFile(mode="w+", encoding="utf-8"))
            return report_file

        results = []
        for item in run(root, checks, text=text, open_report=None if text else open_report, limits=limits):
            results.append(item)
            if text:
                status = "OK  " if item["ok"] else "FAIL"
                print(f"{status} {item['id']} — {item['message']}",
                      file=sys.stdout if item["ok"] else sys.stderr, flush=True)
                if "graphs" in item.get("report", {}):
                    json.dump(item["report"]["graphs"], sys.stdout, ensure_ascii=False)
                    print()
        ok = bool(results) and all(item["ok"] for item in results)
        if not text:
            write_results(ok, results, report_file)
    if any(item.get("inputError") for item in results):
        return 2
    return 0 if ok else 1
