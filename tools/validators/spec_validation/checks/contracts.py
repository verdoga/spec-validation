"""Вызов той же цепочки Node.js, что доступна через spec-contracts."""
import json
import subprocess

from ..runtime import TOOLKIT


def list_stages(output):
    module = TOOLKIT / "tools/contracts/src/cli.mjs"
    return subprocess.run(["node", str(module), "--list-stages", "--format", output], timeout=30).returncode


def mutation_line(data):
    percent = "без оценки" if data["percent"] is None else f"{data['percent']:.2f}%"
    return (f"{data['detected']}/{data['total']} ({percent}), пропущено {data['survived']}, "
            f"без проверки {data['untested']}, исключено {data['skipped']}")


def summary(report):
    lines = []
    if report.get("overrides"):
        lines.append("Режим strong усилил настройки — " + ", ".join(report["overrides"]))
    metrics = report.get("metrics", {})
    if "operations" in metrics:
        lines.append(f"операций {metrics['operations']}, правил {metrics['rules']}")
    for name in ("structural", "data", "behavior", "scenarios"):
        if name in metrics:
            g = metrics[name]
            lines.append(f"{name} — узлов {g['nodes']}, рёбер {g['edges']}, "
                         f"ветвлений {g['branches']}, циклических компонент {g['cyclic']}, ранг {g['rank']}")
    coverage = report.get("coverage", {})
    if coverage.get("status") == "evaluated":
        lines.append("Покрытие — " + ", ".join(
            f"{name} {value['covered']}/{value['total']}"
            for name, value in coverage.items() if name != "status"))
    else:
        lines.append("Покрытие не оценивалось")
    sensitivity = report.get("sensitivity", {})
    if sensitivity.get("status") in ("evaluated", "partial"):
        lines.append(f"Подмены состояний ({sensitivity['status']}) — обнаружено "
                     f"{sensitivity['detected']} из {sensitivity['total']}, "
                     f"пропущено {sensitivity['survived']}, без проверки {sensitivity['untested']}")
    mutations = report.get("mutations", {})
    if "results" in mutations:
        details = report["stage"] == "mutations"
        lines.append(f"Мутации ({mutations['status']}) — обнаружено {mutation_line(mutations)}")
        limit = ", достигнут лимит" if mutations["truncated"] else ""
        budget = ", без стандартной отсечки" if report.get("strong") else f"/{mutations['budget']}"
        lines.append(f"  Повторов {mutations['replays']}{budget}{limit}")
        for kind, data in mutations["byKind"].items():
            if details or data["total"] or data["skipped"]:
                lines.append(f"  {kind} — {mutation_line(data)}")
        if details:
            for item in mutations["results"]:
                if item["status"] != "detected":
                    lines.append("  " + " ".join(item[k] for k in ("status", "kind", "rule", "reason")
                                                   if item.get(k)))
    for name in ("impact", "complexity", "termination", "reachability", "counterexamples", "boundaries", "minimize"):
        if name not in report:
            continue
        section = report[name]
        labels = [section["status"]]
        if section.get("reason"):
            labels.append(section["reason"])
        if name == "impact" and "mode" in section:
            labels.extend((f"формат {section['mode']}", f"обработано {section['processed']}/{section['total']}"))
        for key in ("total", "withoutExit", "confirmed", "unknown", "covered", "calls", "cyclic", "verified"):
            if key in section:
                if key == "total" and name == "impact" and "mode" in section:
                    continue
                labels.append(f"{key}={section[key]}")
        if "kept" in section:
            labels.append(f"kept={len(section['kept'])}")
        lines.append(name+" — "+", ".join(labels))
    for name in ("gherkin", "coverage", "mutations", "sensitivity"):
        if report.get(name, {}).get("reason"):
            lines.append(f"{name} — {report[name]['reason']}")
    for item in report.get("diagnostics", []):
        loc = item.get("source") or {}
        place = ":".join(str(loc[k]) for k in ("file", "line", "column") if k in loc)
        lines.append(" ".join(filter(None, (item["severity"], item["code"], place, item["message"]))))
    return "\n".join(lines)


def check(root, options):
    module = TOOLKIT / "tools/contracts/src/cli.mjs"
    if not module.is_file():
        raise FileNotFoundError(f"Не найден {module}. Проверьте SPEC_VALIDATION_HOME.")
    cmd = ["node", str(module), "--root", str(root), "--stage", options.get("stage", "all"),
           "--format", "json"]
    for entry in options.get("entries", ()):
        cmd.append("--entry=" + entry)
    for feature in options.get("features", ()):
        cmd.append("--feature=" + feature)
    for kind in options.get("mutationKinds", ()):
        cmd.append("--mutation-kind=" + kind)
    if options.get("strong"):
        cmd.append("--strong")
    if options.get("specOnly"):
        cmd.append("--spec-only")
    for target in options.get("targets", ()):
        cmd.append("--target=" + target)
    if "depth" in options:
        cmd.append(f"--depth={int(options['depth'])}")
    if "explorationBudget" in options:
        cmd.append(f"--exploration-budget={int(options['explorationBudget'])}")
    if "mutationBudget" in options:
        cmd.append(f"--mutation-budget={int(options['mutationBudget'])}")
    for metric, minimum in options.get("thresholds", {}).items():
        cmd.append(f"--threshold={metric}={minimum}")
    if options.get("graphs"):
        cmd.append("--graphs")
    result = subprocess.run(cmd, text=True, encoding="utf-8", capture_output=True, timeout=300)
    if not result.stdout.strip():
        raise ValueError(result.stderr.strip() or f"Node.js завершился с кодом {result.returncode}")
    report = json.loads(result.stdout)
    if options.get("overrides"):
        report["overrides"] = options["overrides"]
    item = dict(id="contracts", ok=report["ok"] and not result.returncode, message=summary(report), report=report)
    if result.returncode == 2:
        item["inputError"] = True
    return item
