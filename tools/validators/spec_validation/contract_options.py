"""Выбор отдельного этапа и совмещение его параметров с набором версии 1."""


def add_arguments(parser):
    group = parser.add_argument_group("Этапы контрактов и сохранённые графы")
    group.add_argument("--stage", action="append", metavar="NAME",
                       help="выбрать один этап из --list-stages, без остальных проверок набора")
    group.add_argument("--prepare", action="append", metavar="FILE",
                       help="на этапе check создать новый файл кеша относительно текущего каталога")
    group.add_argument("--prepared", action="append", metavar="FILE",
                       help="использовать подготовленную модель и графы из файла кеша")
    group.add_argument("--clear-cache", action="append", metavar="FILE",
                       help="удалить указанный кеш проекта, допустимы только --root, --format и --timeout")
    group.add_argument("--feature", action="append", metavar="PATTERN",
                       help="файл или маска Gherkin от корня проекта, можно повторить")
    group.add_argument("--threshold", action="append", metavar="METRIC=PERCENT",
                       help="порог показателя, можно повторить для разных имён")
    group.add_argument("--graphs", action="store_true", help="включить графы в отчёт")
    group.add_argument("--target", action="append", metavar="NAME", help="цель для impact, можно повторить")
    group.add_argument("--depth", action="append", metavar="N", help="глубина поиска")
    group.add_argument("--exploration-budget", action="append", metavar="N", help="лимит попыток поиска")
    group.add_argument("--mutation-kind", action="append", metavar="KIND", help="вид мутаций, можно повторить")
    group.add_argument("--mutation-budget", action="append", metavar="N", help="лимит повторов мутаций")
    group.add_argument("--vocabulary", action="store_true", help="словарь шагов Gherkin")


def isolated(args):
    return not args.strong and (args.stage is not None or args.prepare is not None)


def validate(args):
    """Исключить неоднозначность до чтения проекта и любых операций с кешем."""
    modes = ("prepare", "prepared", "clear_cache")
    cache = [key for key in modes if getattr(args, key) is not None]
    if len(cache) > 1:
        raise ValueError("Выберите только один из --prepare, --prepared, --clear-cache")
    for name in (*modes, "root", "stage", "depth", "exploration_budget", "mutation_budget"):
        values = getattr(args, name)
        if values is not None:
            if len(values) > 1 and (name != "root" or cache):
                raise ValueError("Задайте --" + name.replace("_", "-") + " только один раз")
            setattr(args, name, values[-1])
    used = {name for name, value in vars(args).items() if value not in (None, False, [])}
    if args.clear_cache is not None and used - {"root", "format", "timeout", "clear_cache"}:
        raise ValueError("С --clear-cache можно указать только --root, --format и --timeout")
    if (args.list or args.list_stages or args.vocabulary) and len(used - {"format"}) > 1:
        raise ValueError("Со списком или словарём можно указать только --format")
    if args.prepare is not None and (args.strong or args.stage not in (None, "check")):
        raise ValueError("С --prepare допустим только этап check без strong")
    if args.strong and args.stage not in (None, "all", "strong"):
        raise ValueError("С --strong допустимы только этапы all и strong")
    if isolated(args):
        if set(args.check or ()) - {"contracts"}:
            raise ValueError("Отдельный этап совместим только с --check contracts")
    elif args.suite and args.entry:
        raise ValueError("--entry с --suite допустим только для отдельного этапа без --strong")


def from_cli(args):
    """Сохраняем исходные значения параметров для общей проверки в Node.js."""
    values = {
        "prepare": args.prepare, "prepared": args.prepared, "stage": args.stage,
        "features": args.feature, "targets": args.target, "graphs": args.graphs,
        "depth": args.depth, "explorationBudget": args.exploration_budget,
        "mutationKinds": args.mutation_kind, "mutationBudget": args.mutation_budget,
        "specOnly": args.spec_only, "requireFormalization": args.require_formalization,
    }
    if args.prepare is not None:
        values["stage"] = "check"
    if args.strong:
        values.update(stage="strong", strong=True)
    if args.threshold:
        thresholds = {}
        for raw in args.threshold:
            metric, sep, minimum = raw.partition("=")
            if not sep or not metric or metric in thresholds:
                raise ValueError("Неверный или повторный порог " + raw)
            thresholds[metric] = minimum
        values["thresholds"] = thresholds
    return {key: value for key, value in values.items() if value is not None and value is not False}


def for_stage(options, stage, explicit):
    """Отсекаем только унаследованные параметры. Ошибки явного выбора проверяет Node."""
    def drop(*names):
        for key in names:
            options.pop(key, None)

    thresholds = options.get("thresholds", {})
    if stage == "strong":
        drop("mutationBudget", "mutationKinds", "targets", "depth", "explorationBudget", "specOnly")
        options["strong"] = True
        for name in thresholds:
            thresholds[name] = 100
        return
    if options.get("strong"):
        drop("strong")
    if stage == "gherkin":
        drop("entries", "requireFormalization")
    if stage in ("compile", "check", "formalization", "graphs", "structural", "data",
                 "behavior", "complexity", "termination") or explicit.get("specOnly"):
        drop("features")
    if stage not in ("all", "impact", "boundaries", "reachability", "counterexamples"):
        drop("specOnly")
    if stage not in ("all", "impact"):
        drop("targets")
    if stage not in ("all", "reachability", "counterexamples"):
        drop("depth", "explorationBudget")
    if stage not in ("coverage", "mutations", "minimize", "all"):
        drop("mutationKinds", "mutationBudget")
        for name in list(thresholds):
            if stage not in ("boundaries", "sensitivity") or name != stage:
                del thresholds[name]
    if stage in ("coverage", "mutations"):
        thresholds.pop("boundaries", None)


def merge(config, explicit):
    original = config.get("contracts", {})
    if "contracts" not in config and "entries" in config.get("typespec", {}):
        original = {"entries": config["typespec"]["entries"]}
    options = dict(original)
    options["thresholds"] = dict(original.get("thresholds", {}))
    if "stage" in explicit:
        for_stage(options, explicit["stage"], explicit)
    if "features" in explicit:
        options.pop("specOnly", None)
    options["thresholds"].update(explicit.get("thresholds", {}))
    if not options["thresholds"]:
        del options["thresholds"]
    options.update({key: value for key, value in explicit.items() if key != "thresholds"})
    changes = []
    for key, value in original.items():
        if key == "thresholds":
            for name, minimum in value.items():
                if str(options.get(key, {}).get(name)) != str(minimum):
                    changes.append("thresholds." + name)
        elif options.get(key) != value:
            changes.append(key)
    if changes:
        options["overrides"] = changes
    return options
