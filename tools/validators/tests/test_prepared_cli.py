"""Публичный Python CLI, изолированный проект и файл кеша вне проекта."""
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from spec_validation.runtime import PROJECT

EXAMPLES = PROJECT.parent / "contracts/examples"


class PreparedCliTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.work = Path(folder.name).resolve()
        self.root = self.work / "проект"
        self.cache = self.work / "сохранённые графы.cache"

    def cli(self, *args, status=0, text=False, project=True):
        cmd = [sys.executable, "-B", str(PROJECT / "validate.py"), "--format", "text" if text else "json"]
        if project:
            cmd.extend(["--root", self.root.name])
        result = subprocess.run([*cmd, *args], cwd=self.work, capture_output=True, encoding="utf-8", timeout=60)
        self.assertEqual(result.returncode, status, result.stderr + result.stdout[:1000])
        if text:
            return result.stderr if status else result.stdout
        data = json.loads(result.stdout)
        if isinstance(data, list):
            return data
        self.assertEqual(data["ok"], status == 0)
        if status == 2:
            if "error" in data:
                return data["error"]
            error = data["results"][-1]
            self.assertTrue(error["inputError"])
            return error["report"]["error"]
        return data["results"]

    def report(self, *args, status=0):
        item, = self.cli(*args, status=status)
        self.assertEqual(item["id"], "contracts")
        return item["report"]

    def test_contract_masks_without_an_explicit_stage(self):
        shutil.copytree(EXAMPLES / "approval", self.root)
        strict = self.report("--strong", "--entry", "main.*")
        self.assertEqual((strict["stage"], strict["entries"]), ("strong", ["main.tsp"]))
        normal = self.report("--check", "contracts", "--entry", "mai*")
        self.assertEqual(normal["entries"], strict["entries"])
        self.assertIn("по маске", self.cli("--strong", "--entry", "absent.*", status=2))
        self.assertIn("расширение", self.cli("--check", "typespec", "--check", "contracts",
                                           "--entry", "main.*", status=2))
        mixed = self.cli("--check", "contracts", "--entry", "main.tsp", "--entry", "missing.dsl", status=1)
        self.assertEqual([(item["id"], item["ok"]) for item in mixed], [("contracts", True), ("structurizr", False)])
        self.assertIn(".dsl", mixed[1]["message"])

    def test_impact_text_includes_operations_and_chains_without_changing_json(self):
        shutil.copytree(EXAMPLES / "dispatch", self.root)
        args = ["--stage", "impact", "--target", "Parcel.Label.id"]
        target = "Parcel.Label.id → Parcel.prepare, Parcel.send, Parcel.dispatch"
        chain = "Parcel.dispatch — Parcel.prepare::result:Parcel.Label → Parcel.send::parameters.label (2 наблюдений)"
        text = self.cli(*args, text=True)
        self.assertIn(target, text)
        self.assertIn(chain, text)
        report = self.report(*args)
        self.assertNotIn("lines", report["impact"])
        self.assertEqual(report["impact"]["results"][0]["chains"][0]["caller"], "Parcel.dispatch")
        partial = self.cli(*args, "--target", "Missing.field", status=1, text=True)
        self.assertIn("impact.unknown", partial)
        self.assertIn(target, partial)
        (self.root / "main.tsp").write_text("op invalid():Missing;", encoding="utf-8")
        blocked = self.cli(*args, status=1, text=True)
        self.assertIn("invalid-ref", blocked)
        self.assertNotIn(target, blocked)

    def test_all_listed_stages_use_the_same_prepared_model(self):
        shutil.copytree(EXAMPLES / "approval", self.root)
        stages = self.cli("--list-stages", project=False)
        self.assertEqual(len(stages), 21)
        steps = self.cli("--vocabulary", project=False)
        self.assertTrue(steps and "ru" in steps[0] and "en" in steps[0])
        report = self.report("--stage", "check", "--prepare", self.cache.name, "--entry", "main.*", "--graphs")
        self.assertEqual(report["cache"], {"status": "created", "file": str(self.cache)})
        before = self.cache.read_bytes()
        for stage in stages:
            with self.subTest(stage=stage["id"]):
                result = self.report("--prepared", self.cache.name, "--stage", stage["id"])
                self.assertEqual(result["stage"], stage["id"])
                if stage["typespec"]:
                    self.assertEqual(result["cache"], {"status": "reused", "file": str(self.cache)})
                else:
                    self.assertNotIn("cache", result)
                if stage["id"] in ("structural", "data", "behavior"):
                    name = stage["id"]
                    self.assertEqual(result["graphs"], {name: report["graphs"][name]})
        self.assertEqual(self.report("--prepared", self.cache.name)["stage"], "all")
        self.assertEqual(self.cache.read_bytes(), before)
        cleared, = self.cli("--clear-cache", self.cache.name, "--timeout", "cache=30")
        self.assertEqual(cleared["report"]["cache"], {"status": "cleared", "file": str(self.cache)})
        self.assertNotIn("Покрытие", cleared["message"])
        self.assertFalse(self.cache.exists())

    def test_text_discloses_stage_and_cache_status_and_rejects_stale_input(self):
        shutil.copytree(EXAMPLES / "approval", self.root)
        created = self.cli("--prepare", self.cache.name, "--suite", "suite.json", text=True)
        self.assertIn("Этап check", created)
        self.assertIn("настройки набора — strong", created)
        self.assertIn(f"Кеш (created) — {self.cache}", created)
        reused = self.cli("--prepared", self.cache.name, "--stage", "data", text=True)
        self.assertIn(f"Кеш (reused) — {self.cache}", reused)
        self.assertEqual(list(json.loads(reused.splitlines()[-1])), ["data"])
        with (self.root / "main.tsp").open("a", encoding="utf-8") as source:
            source.write("\n")
        self.assertIn("устарел", self.cli("--prepared", self.cache.name, "--stage", "check", status=2))
        cleared = self.cli("--clear-cache", self.cache.name, text=True)
        self.assertIn(f"Кеш (cleared) — {self.cache}", cleared)
        self.assertNotIn("Покрытие", cleared)
        self.assertFalse(self.cache.exists())

    def test_entries_fallback_isolated_stage_and_full_strong(self):
        shutil.copytree(EXAMPLES / "approval", self.root)
        (self.root / "main.tsp").rename(self.root / "service.tsp")
        (self.root / "main.tsp").write_text("op invalid():Missing;", encoding="utf-8")
        (self.root / "doc.md").write_text("# API", encoding="utf-8")
        config = {"version": 1, "typespec": {"entries": ["serv*.tsp"]}, "links": True,
                  "timeouts": {"cache": 30}}
        suite = self.root / "suite.json"
        suite.write_text(json.dumps(config), encoding="utf-8")
        created = self.report("--suite", suite.name, "--prepare", self.cache.name)
        self.assertEqual(created["entries"], ["service.tsp"])
        args = ["--suite", suite.name, "--prepared", self.cache.name]
        self.assertTrue(self.report(*args, "--stage", "strong")["strong"])
        all_checks = self.cli(*args, "--strong", "--check", "contracts")
        self.assertEqual([item["id"] for item in all_checks], ["typespec", "links", "contracts"])
        self.assertEqual(all_checks[-1]["report"]["cache"]["status"], "reused")
        config["contracts"] = {}
        suite.write_text(json.dumps(config), encoding="utf-8")
        self.assertIn("точки входа", self.cli(*args, "--stage", "check", status=2))
        explicit = self.report(*args, "--stage", "check", "--entry", "serv*")
        self.assertEqual(explicit["entries"], ["service.tsp"])

    def test_stage_filters_only_inherited_settings_and_honors_explicit_choices(self):
        shutil.copytree(EXAMPLES / "dispatch", self.root)
        suite = self.root / "suite.json"
        data = json.loads(suite.read_text(encoding="utf-8"))
        data["contracts"].update(features=["missing.feature"], depth=3, targets=["other"], explorationBudget=1,
                                 thresholds={"branches": 100, "boundaries": 100, "sensitivity": 100},
                                 mutationKinds=["removeCall"], mutationBudget=0)
        suite.write_text(json.dumps(data), encoding="utf-8")
        snapshot = suite.read_bytes()
        created = self.report("--suite", suite.name, "--prepare", self.cache.name)
        self.assertEqual(created["features"], [])
        self.assertIn("thresholds.branches", created["overrides"])
        args = ["--suite", suite.name, "--prepared", self.cache.name]
        gherkin = self.report(*args, "--stage", "gherkin", "--feature", "dispatch.feature")
        self.assertEqual(gherkin["entries"], [])
        self.assertEqual(gherkin["features"], ["dispatch.feature"])
        impact = self.report(*args, "--stage", "impact", "--spec-only", "--target", "Parcel.Label.id")
        self.assertEqual(impact["impact"]["total"], 1)
        self.assertEqual(impact["coverage"]["reason"], "spec-only")
        paths = self.report(*args, "--stage", "reachability", "--spec-only", "--depth", "1",
                            "--exploration-budget", "0")
        self.assertEqual(paths["reachability"]["attempts"], 0)
        sensitivity = self.report(*args, "--stage", "sensitivity", "--feature", "dispatch.feature", status=1)
        self.assertEqual(sensitivity["diagnostics"][-1]["code"], "SENSITIVITY_LOW")
        scores = self.report(*args, "--stage", "mutations", "--feature", "dispatch.feature",
                             "--feature", "rejection.feature", "--mutation-kind", "transitionTarget",
                             "--mutation-budget", "10", "--threshold", "sensitivity=0", "--threshold", "mutations=100")
        self.assertEqual(scores["mutations"]["budget"], 10)
        self.assertEqual(scores["mutations"]["detected"], 3)
        self.assertIn("thresholds.boundaries", scores["overrides"])
        self.assertIn("thresholds.sensitivity", scores["overrides"])
        self.assertNotIn("thresholds.branches", scores["overrides"])
        self.assertEqual(suite.read_bytes(), snapshot)

    def test_conflicting_options_cannot_create_or_remove_files(self):
        shutil.copytree(EXAMPLES / "approval", self.root)
        create = ["--prepare", self.cache.name]
        self.assertIn("--root", self.cli(*create, project=False, status=2))
        for args, message in (
            (["--stage", "missing"], "Неизвестный этап"),
            (["--stage", "check", "--stage", "all"], "--stage"),
            (["--stage", "all", "--check", "links"], "--check"),
            (["--stage", "impact", "--entry", "model.dsl"], ".dsl"),
            (["--stage", "check", "--strong"], "--strong"),
            (["--stage", "gherkin", "--entry", "main.tsp"], "точки входа"),
            (["--stage", "check", "--threshold", "operations=100"], "Пороги"),
            (["--threshold", "branches=0", "--threshold", "branches=30"], "повторный"),
            (["--stage", "impact", "--depth", "1"], "depth"),
            (["--strong", "--suite", "suite.json", "--feature", "approval.feature"], "--feature"),
            (["--strong", "--suite", "suite.json", "--stage", "all", "--entry", "main.tsp"], "--entry"),
            ([*create, "--strong"], "--prepare"),
            ([*create, "--stage", "all"], "--prepare"),
            ([*create, "--prepared", self.cache.name], "--prepare"),
            ([*create, *create], "--prepare"),
            ([*create, "--feature", "*.feature"], "сценарии"),
            ([*create, "--spec-only"], "specOnly"),
        ):
            with self.subTest(args=args):
                self.assertIn(message, self.cli(*args, status=2))
                self.assertFalse(self.cache.exists())
        self.report(*create)
        before = self.cache.read_bytes()
        clear = ["--clear-cache", self.cache.name]
        for extra in (["--stage", "check"], ["--suite", "suite.json"], ["--check", "contracts"],
                      ["--strong"], ["--graphs"], ["--entry", "main.tsp"], ["--vocabulary"], clear):
            with self.subTest(extra=extra):
                self.assertIn("--clear-cache", self.cli(*clear, *extra, status=2))
        suite = self.root / "suite.json"
        suite.write_text(json.dumps({"version": 1, "contracts": {"clearCache": self.cache.name}}), encoding="utf-8")
        self.assertIn(suite.name, self.cli("--suite", suite.name, "--stage", "check", status=2))
        self.assertEqual(self.cache.read_bytes(), before)
