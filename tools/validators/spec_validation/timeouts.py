"""Лимиты времени CLI и набора. Значения по умолчанию задают сами проверки."""
import subprocess
from time import monotonic

MAX_SECONDS = 2_147_483
CONTRACT_PHASES = (
    "input", "cache", "compile", "check", "graphs", "formalization", "scenarios", "sensitivity",
    "mutations", "boundaries", "termination", "exploration", "impact", "complexity",
    "minimize", "quality", "gherkin", "coverage", "reachability", "counterexamples",
    "structural", "data", "behavior",
)
NAMES = ("schema", "typespec", "structurizr", "links", "contracts", *CONTRACT_PHASES)


def validate(settings):
    if not isinstance(settings, dict) or not settings:
        raise ValueError("timeouts — требуется непустой объект")
    for name, value in settings.items():
        if name not in NAMES:
            raise ValueError(f"timeouts — неизвестная проверка или этап {name!r}")
        if type(value) is not int or not 0 <= value <= MAX_SECONDS:
            raise ValueError(f"timeouts.{name} — нужны целые секунды от 0 до {MAX_SECONDS}")


def parse(values):
    settings = {}
    for value in values:
        name, _, seconds = value.partition("=")
        if not name or not seconds.isascii() or not seconds.isdecimal():
            raise ValueError(f"Ожидается --timeout NAME=SECONDS, получено {value!r}")
        if name in settings:
            raise ValueError(f"Повтор --timeout для {name}")
        # Не передаём int() строку из тысяч цифр.
        digits = seconds.lstrip("0") or "0"
        if len(digits) > len(str(MAX_SECONDS)):
            raise ValueError(f"--timeout {name} — максимум {MAX_SECONDS} секунд")
        settings[name] = int(digits)
    if settings:
        validate(settings)
    return settings


class TimedOut(Exception):
    def __init__(self, phase, seconds, *, stderr=None):
        self.phase = phase
        self.seconds = seconds
        self.stderr = stderr
        super().__init__(f"Превышен лимит времени этапа {phase} — {seconds} с")

    def result(self):
        return dict(id=self.phase, ok=False, code="TIMEOUT", phase=self.phase,
                    timeoutSeconds=self.seconds, message=str(self))


def checked(items, deadline):
    """Проверять время и при долгом обходе дерева без подходящих исходников."""
    if deadline is None or deadline.end is None:
        yield from items
        return
    for item in items:
        deadline.remaining()
        yield item


class Deadline:
    """Один явный лимит на всю проверку. Без него сохраняем лимиты отдельных команд."""

    def __init__(self, phase, seconds=None):
        self.phase = phase
        self.seconds = seconds
        self.end = monotonic() + seconds if seconds else None

    def remaining(self, *, stderr=None):
        if self.end is not None:
            left = self.end - monotonic()
            if left <= 0:
                raise TimedOut(self.phase, self.seconds, stderr=stderr)
            return left
        return None

    def run(self, command, *, default=None, **kwargs):
        timeout = default if self.seconds is None else self.remaining()
        try:
            result = subprocess.run(command, timeout=timeout, **kwargs)
        except subprocess.TimeoutExpired as exc:
            seconds = self.seconds if self.seconds is not None else default
            raise TimedOut(self.phase, seconds, stderr=exc.stderr) from exc
        self.remaining(stderr=result.stderr)
        return result
