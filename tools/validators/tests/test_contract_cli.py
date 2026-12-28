"""Внешний проект без node_modules и совместимость набора версии 1."""
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


VALIDATORS = Path(__file__).resolve().parents[1]


class ContractCliTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name) / "чужие спецификации"
        shutil.copytree(VALIDATORS.parent / "contracts/examples/dispatch", self.root)

    def cli(self, *args, status=0):
        proc = subprocess.run(
            [sys.executable, "-B", str(VALIDATORS / "validate.py"),
             "--root", str(self.root), "--format", "json", *args],
            cwd=self.root, capture_output=True, text=True, encoding="utf-8", timeout=90)
        self.assertEqual(proc.returncode, status, proc.stdout + proc.stderr)
        output = json.loads(proc.stdout)
        self.assertEqual(output["ok"], status == 0)
        return output

    def suite(self, section):
        data = {"version": 1, "contracts": section}
        (self.root / "suite.json").write_text(json.dumps(data), encoding="utf-8")

    def snapshot(self):
        return {p: p.read_bytes() if p.is_file() else None for p in self.root.rglob("*")}

    def test_existing_and_new_checks_share_project_without_writes(self):
        snapshot = self.snapshot()
        result = self.cli("--suite", "suite.json")["results"]
        self.assertEqual({item["id"] for item in result}, {"typespec", "contracts"})
        self.assertEqual(result[-1]["report"]["sensitivity"]["percent"], 100)
        one = self.cli("--check", "contracts", "--entry", "main.tsp")["results"]
        self.assertEqual([item["id"] for item in one], ["contracts"])
        self.assertEqual(one[0]["report"]["coverage"]["flows"]["percent"], 100)
        self.assertEqual(snapshot, self.snapshot())

    def test_existing_type_tests_resolve_import_in_virtual_entrypoint(self):
        shutil.copytree(VALIDATORS / "examples/inventory", self.root, dirs_exist_ok=True)
        path = self.root / "catalog.tsp"
        path.write_text('import "@spec-validation/contracts";\n' +
                        path.read_text(encoding="utf-8"), encoding="utf-8")
        suite_file = self.root / "suite.json"
        data = json.loads(suite_file.read_text(encoding="utf-8"))
        data["typespec"]["entries"].append("main.tsp")
        suite_file.write_text(json.dumps(data), encoding="utf-8")
        snapshot = self.snapshot()
        result = self.cli("--suite", "suite.json", "--check", "typespec")["results"]
        self.assertEqual([r["id"] for r in result], ["typespec", "models", "patterns", "examples/orders.json"])
        self.assertEqual(snapshot, self.snapshot())

    def test_reject_bad_thresholds_and_stages(self):
        for config in ({"thresholds": {"unknown": 10}}, {"thresholds": {"sensitivity": 110}},
                       {"stage": "compile", "features": ["*.feature"]}, {"unrecognized": True}):
            self.suite(config)
            self.assertIn("suite.json", self.cli("--suite", "suite.json", status=2)["error"])
        self.suite({"stage": "coverage", "features": ["dispatch.feature"], "thresholds": {"sensitivity": 100}})
        report = self.cli("--suite", "suite.json", status=1)["results"][0]["report"]
        self.assertEqual(report["diagnostics"][-1]["code"], "SENSITIVITY_LOW")
        self.assertEqual(report["sensitivity"]["status"], "partial")
        self.suite({"stage": "graphs", "entries": ["../outside.tsp"]})
        invalid = self.cli("--suite", "suite.json", status=2)
        self.assertTrue(invalid["results"][0]["inputError"])

    def test_select_mutations_and_combine_thresholds(self):
        config = {"stage": "mutations", "mutationBudget": 10, "mutationKinds": ["transitionTarget"],
                  "thresholds": {"mutations": 100, "sensitivity": 100}}
        self.suite(config)
        snapshot = self.snapshot()
        item = self.cli("--suite", "suite.json")["results"][0]
        self.assertEqual(snapshot, self.snapshot())
        self.assertIn("transitionTarget", item["message"])
        score = item["report"]["mutations"]
        self.assertEqual((score["budget"], score["detected"], score["total"]), (10, 3, 3))
        self.assertEqual({r["kind"] for r in score["results"]}, {"transitionTarget"})
        self.suite(dict(config, features=["dispatch.feature"]))
        item = self.cli("--suite", "suite.json", status=1)["results"][0]
        self.assertEqual([d["code"] for d in item["report"]["diagnostics"]],
                         ["SENSITIVITY_LOW", "MUTATIONS_LOW"])
        self.assertIn("untested transitionTarget", item["message"])
        self.suite(dict(config, mutationBudget=0, thresholds={"mutations": 0}))
        item = self.cli("--suite", "suite.json", status=1)["results"][0]
        self.assertEqual(item["report"]["diagnostics"][-1]["code"], "MUTATIONS_MISSING")
        self.assertIsNone(item["report"]["mutations"]["percent"])
        self.assertEqual(item["report"]["sensitivity"]["percent"], 100)

    def test_schema_rejects_invalid_mutation_options(self):
        for config, key in (
            ({"mutationKinds": []}, "mutationKinds"),
            ({"mutationKinds": ["removeCall", "removeCall"]}, "mutationKinds"),
            ({"mutationKinds": ["changeCounter"]}, "mutationKinds"),
            ({"mutationBudget": -1}, "mutationBudget"),
            ({"mutationBudget": 1.5}, "mutationBudget"),
            ({"stage": "gherkin", "mutationBudget": 1}, "contracts"),
            ({"stage": "graphs", "mutationKinds": ["reverseOrder"]}, "contracts"),
            ({"thresholds": {"mutations": 101}}, "thresholds"),
        ):
            with self.subTest(section=config):
                self.suite(config)
                message = self.cli("--suite", "suite.json", status=2)["error"]
                self.assertIn("suite.json", message)
                self.assertIn(key, message)

    def test_strong_enforces_suite_and_shows_overrides(self):
        project = VALIDATORS.parent / "contracts/examples/approval"
        self.root = self.root.parent / "approval"
        shutil.copytree(project, self.root)
        normal = self.cli("--suite", "suite.json")["results"][0]["report"]
        self.assertEqual(normal["stage"], "strong")
        self.assertEqual(normal["boundaries"]["percent"], 100)
        self.assertTrue(normal["minimize"]["verified"])
        self.assertEqual(normal["mutations"]["detected"], 12)
        data = {"version":1, "typespec":{"entries":["main.tsp"]},
                "contracts":{"stage":"coverage", "thresholds":{"branches":1}, "mutationBudget":0}}
        (self.root / "suite.json").write_text(json.dumps(data),encoding="utf-8")
        snapshot = self.snapshot()
        items = self.cli("--strong","--suite","suite.json","--check","contracts")["results"]
        self.assertEqual([x["id"] for x in items],["typespec","contracts"])
        strict = items[-1]["report"]
        self.assertEqual(set(strict.pop("overrides")),{"thresholds.branches","mutationBudget","stage"})
        self.assertEqual(strict,normal)
        self.assertEqual(snapshot,self.snapshot())

    def test_design_parameters_and_invalid_combinations(self):
        self.suite({"stage":"impact","targets":["Parcel.Label.id"]})
        report = self.cli("--suite","suite.json")["results"][0]["report"]
        self.assertEqual(report["impact"]["total"],1)
        self.assertEqual(report["impact"]["results"][0]["indirect"],["Parcel.dispatch"])
        self.suite({"stage":"reachability","depth":1,"explorationBudget":0,"specOnly":True})
        report = self.cli("--suite","suite.json")["results"][0]["report"]
        self.assertEqual(report["coverage"]["reason"],"spec-only")
        self.assertEqual(report["reachability"]["attempts"],0)
        for section in ({"stage":"check","targets":["Parcel.Label"]},
                        {"stage":"impact","depth":1}, {"stage":"minimize","specOnly":True},
                        {"stage":"strong","mutationBudget":2},{"strong":True,"thresholds":{"states":10}},
                        {"stage":"strong","strong":False}, {"stage":"termination", "features":["*.feature"]}):
            with self.subTest(section=section):
                self.suite(section)
                self.assertIn("suite.json",self.cli("--suite","suite.json",status=2)["error"])

    def test_formalization_in_suite_and_standalone(self):
        source = 'import "@spec-validation/contracts"; using Spec; namespace Wire;\n'
        path = self.root / "main.tsp"
        path.write_text(source + 'op feed():void;', encoding="utf-8")
        self.suite({"stage": "formalization"})
        section = self.cli("--suite", "suite.json")["results"][0]["report"]["formalization"]
        self.assertEqual(section["operations"]["percent"], 0)
        self.assertFalse(section["required"])
        self.suite({"requireFormalization": True, "specOnly": True})
        snapshot = self.snapshot()
        item = self.cli("--suite", "suite.json", status=1)["results"][0]
        self.assertIn("Формализация, операции", item["message"])
        error = item["report"]["diagnostics"][0]
        self.assertEqual((error["code"], error["operation"]), ("formalization.missing", "Wire.feed"))
        self.assertEqual(error["source"], {"file": "main.tsp", "line": 2, "column": 1})
        self.assertEqual(snapshot, self.snapshot())
        path.write_text(source + '@formalizationException("Внешний источник") op feed():void;', encoding="utf-8")
        item = self.cli("--require-formalization", "--spec-only")["results"][0]
        self.assertIn("Исключение Wire.feed — Внешний источник", item["message"])
        self.assertIsNone(item["report"]["formalization"]["operations"]["percent"])
        self.assertEqual(item["report"]["coverage"]["reason"], "spec-only")

    def test_formalization_combines_with_strong_and_rejects_bad_options(self):
        for section in ({"requireFormalization": 1}, {"stage": "gherkin", "requireFormalization": True},
                        {"stage": "formalization", "features": ["*.feature"]}):
            self.suite(section)
            self.assertIn("suite.json", self.cli("--suite", "suite.json", status=2)["error"])
        self.assertIn("strong", self.cli("--spec-only", "--strong", status=2)["error"])
        self.root = self.root.parent / "approval"
        shutil.copytree(VALIDATORS.parent / "contracts/examples/approval", self.root)
        report = self.cli("--strong", "--require-formalization", status=1)["results"][0]["report"]
        self.assertEqual(report["formalization"]["operations"]["percent"], 40)
        self.assertEqual(report["coverage"]["operations"]["percent"], 100)
        self.assertTrue(all(d["code"] == "formalization.missing" for d in report["diagnostics"]))
