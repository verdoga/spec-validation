"""Исполняемые файлы берём из инструментария или из явно заданного окружения."""
import os
import shutil
from pathlib import Path

PROJECT = Path(__file__).resolve().parents[1]
TOOLKIT = Path(os.environ.get("SPEC_VALIDATION_HOME", PROJECT.parent.parent)).expanduser().resolve()


def compiler() -> Path:
    override = os.environ.get("TSP_BIN")
    if override:
        path = Path(shutil.which(override) or override).expanduser().resolve()
        if path.is_file():
            return path
        raise FileNotFoundError(f"TSP_BIN не найден — {override}")

    name = "tsp.cmd" if os.name == "nt" else "tsp"
    for folder in (PROJECT, TOOLKIT):
        path = folder / "node_modules" / ".bin" / name
        if path.is_file():
            return path
    raise FileNotFoundError("Не найден TypeSpec. Выполните npm ci в spec-validation или задайте TSP_BIN.")


def structurizr_war() -> Path:
    path = Path(os.environ.get("STRUCTURIZR_WAR", TOOLKIT / ".tools/structurizr.war")).expanduser().resolve()
    if not path.is_file():
        raise FileNotFoundError(f"Не найден {path}. Задайте STRUCTURIZR_WAR.")
    return path
