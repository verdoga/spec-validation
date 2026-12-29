"""Вызов той же цепочки Node.js, что доступна через spec-contracts."""
import json
import os
import subprocess

from ..runtime import TOOLKIT
from ..timeouts import CONTRACT_PHASES, Deadline, TimedOut


def progress(stderr):
    """При TimeoutExpired stderr может быть в байтах, оборванных посреди символа."""
    if isinstance(stderr, bytes):
        stderr = stderr.decode("utf-8", errors="replace")
    prefix = "SPEC_VALIDATION_PHASE="
    active = None
    errors = []
    for line in (stderr or "").splitlines():
        if line.startswith(prefix):
            phase = line[len(prefix):]
            if phase in CONTRACT_PHASES or phase == "report":
                active = phase
        else:
            errors.append(line)
    return active, "\n".join(errors).strip()


def list_stages(output, *, vocabulary=False):
    module = TOOLKIT / "tools/contracts/src/cli.mjs"
    flag = "--vocabulary" if vocabulary else "--list-stages"
    return subprocess.run(["node", str(module), flag, "--format", output], timeout=30).returncode


def mutation_line(data):
    percent = "без оценки" if data["percent"] is None else f"{data['percent']:.2f}%"
    return (f"{data['detected']}/{data['total']} ({percent}), пропущено {data['survived']}, "
            f"без проверки {data['untested']}, исключено {data['skipped']}")


def formalization_lines(report):
    if report["status"] != "evaluated":
        yield "Формализация — " + report["reason"]
        return
    for key, name in (("operations", "операции"), ("models", "модели"), ("properties", "свойства")):
        group = report[key]
        rate = "нет требований" if group["percent"] is None else f"{group['percent']:.2f}%"
        missing, exempt = group["missing"], group["exempt"]
        missing_count = group.get("missingCount", len(missing))
        exempt_count = group.get("exemptCount", len(exempt))
        yield (f"Формализация, {name} — {group['covered']}/{group['total']} ({rate}), "
               f"пропущено {missing_count}, исключено {exempt_count}")
        for item in exempt[:5]:
            yield f"  Исключение {item['id']} — {item['reason']}"
        for item in missing[:5]:
            loc = item.get("source") or {}
            place = ":".join(str(loc[k]) for k in ("file", "line", "column") if k in loc)
            yield f"  Нет правила {item['id']} {place}"
        if missing_count > 5 or exempt_count > 5:
            yield "  Все записи — --format json"


def diagnostic_lines(diagnostics):
    groups = {}
    for index, item in enumerate(diagnostics):
        owner, message = item.get("owner"), item["message"]
        loc = item.get("source") or {}
        prefix = f"{owner} — "
        cause = message[len(prefix):] if owner and message.startswith(prefix) else None
        coords = tuple(loc.get(k) for k in ("file", "line", "column"))
        key = (item["severity"], item["code"], *coords, cause) if cause and all(coords) else index
        group = groups.setdefault(key, dict(first=item, cause=cause, owners=set(), unchecked=0))
        group["owners"].add(owner)
        group["unchecked"] += item.get("uncheckedCount", len(item.get("uncheckedPaths", [])))
    for group in groups.values():
        item = group["first"]
        loc = item.get("source") or {}
        place = ":".join(str(loc[k]) for k in ("file", "line", "column") if k in loc)
        count = len(group["owners"])
        message = item["message"]
        if count > 1:
            message = f"{group['cause']}. Специализаций {count}, пример — {item['owner']}"
        if group["unchecked"]:
            message += f". Непроверенных путей {group['unchecked']}"
        yield " ".join(filter(None, (item["severity"], item["code"], place, message)))


def summary(report):
    lines = []
    if "stage" in report:
        lines.append("Этап " + report["stage"])
    if report.get("overrides"):
        lines.append("Изменены настройки набора — " + ", ".join(report["overrides"]))
    if "cache" in report:
        cache = report["cache"]
        lines.append(f"Кеш ({cache['status']}) — {cache['file']}")
    if report.get("stage") == "clear-cache" or "error" in report:
        lines.extend(diagnostic_lines(report.get("diagnostics", [])))
        return "\n".join(lines)
    metrics = report.get("metrics", {})
    if "operations" in metrics:
        lines.append(f"операций {metrics['operations']}, правил {metrics['rules']}")
    if "formalization" in report:
        lines.extend(formalization_lines(report["formalization"]))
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
        if "keptCount" in section:
            labels.append(f"kept={section['keptCount']}")
        elif "kept" in section:
            labels.append(f"kept={len(section['kept'])}")
        lines.append(name+" — "+", ".join(labels))
        if name == "impact":
            lines.extend(section.get("lines", ()))
    for name in ("gherkin", "coverage", "mutations", "sensitivity"):
        if report.get(name, {}).get("reason"):
            lines.append(f"{name} — {report[name]['reason']}")
    lines.extend(diagnostic_lines(report.get("diagnostics", [])))
    return "\n".join(lines)


def check(root, options, *, text=False, report_file=None, limits=None):
    """По умолчанию API возвращает полный словарь. Для CLI достаточно сводки."""
    limits = limits or {}
    deadline = Deadline("contracts", limits.get("contracts"))
    module = TOOLKIT / "tools/contracts/src/cli.mjs"
    if not module.is_file():
        raise FileNotFoundError(f"Не найден {module}. Проверьте SPEC_VALIDATION_HOME.")
    cmd = ["node", str(module), "--root", str(root), "--format", "json"]
    # Передаём путь как есть. Node отсчитывает его от cwd и сам проверяет файл.
    for key, flag in (("prepare", "prepare"), ("prepared", "prepared"), ("clearCache", "clear-cache")):
        if key in options:
            cmd.append(f"--{flag}={options[key]}")
    if "stage" in options:
        cmd.append("--stage=" + options["stage"])
    phases = {name: value for name, value in limits.items() if name in CONTRACT_PHASES}
    for name, value in phases.items():
        cmd.extend(["--timeout", f"{name}={value}"])
    for entry in options.get("entries", ()):
        cmd.append("--entry=" + entry)
    for feature in options.get("features", ()):
        cmd.append("--feature=" + feature)
    for kind in options.get("mutationKinds", ()):
        cmd.append("--mutation-kind=" + kind)
    if options.get("strong"):
        cmd.append("--strong")
    if options.get("requireFormalization"):
        cmd.append("--require-formalization")
    if options.get("specOnly"):
        cmd.append("--spec-only")
    for target in options.get("targets", ()):
        cmd.append("--target=" + target)
    for key, flag in (("depth", "depth"), ("explorationBudget", "exploration-budget"),
                      ("mutationBudget", "mutation-budget")):
        if key in options:
            value = options[key]
            # Строковые параметры CLI валидирует сам Node. Числа набора уже проверены схемой.
            cmd.append(f"--{flag}={value if isinstance(value, str) else int(value)}")
    for metric, minimum in options.get("thresholds", {}).items():
        cmd.append(f"--threshold={metric}={minimum}")
    if options.get("graphs"):
        cmd.append("--graphs")
    env = os.environ.copy()
    env["SPEC_VALIDATION_PHASE_PROGRESS"] = "1"
    bridge = "SPEC_VALIDATION_PYTHON_BRIDGE"
    if text or report_file is not None:
        env[bridge] = json.dumps(dict(format="text" if text else "json", overrides=options.get("overrides")))
    else:
        env.pop(bridge, None)
    # Явные лимиты этапов заменяют старый предел в 300 с, но не явный общий лимит.
    try:
        result = deadline.run(cmd, text=True, encoding="utf-8", stdout=report_file or subprocess.PIPE,
                              stderr=subprocess.PIPE, default=None if phases else 300, env=env)
    except TimedOut as exc:
        failure = exc.result()
        active, _ = progress(exc.stderr)
        if active:
            failure["activePhase"] = active
            failure["message"] += f", текущая фаза — {active}"
        return failure
    _, stderr = progress(result.stderr)
    if report_file is not None:
        report_file.seek(0)
        first = report_file.readline()
    else:
        first = result.stdout
    if not first or first.isspace():
        raise ValueError(stderr or f"Node.js завершился с кодом {result.returncode}")
    report = json.loads(first)
    # При ошибке параметров Node возвращает обычный короткий JSON без второй строки.
    streamed = report_file is not None and "summary" in report
    if streamed:
        report = report["summary"]
        start = report_file.tell()
        report_file.seek(os.fstat(report_file.fileno()).st_size - 2)
        if result.returncode != (0 if report["ok"] else 1) or report_file.tell() < start or report_file.read() != "}\n":
            raise ValueError(stderr or "Не получен полный отчёт контрактов")
        report_file.seek(start)
    if options.get("overrides"):
        report["overrides"] = options["overrides"]
    item = dict(id="contracts", ok=report["ok"] and not result.returncode, message=summary(report),
                report=report_file if streamed else report)
    for error in report.get("diagnostics", ()):
        if error["code"] == "TIMEOUT":
            item.update({key: error[key] for key in ("code", "phase", "timeoutSeconds", "message")})
            break
    if result.returncode == 2:
        item["inputError"] = True
    deadline.remaining()
    return item
