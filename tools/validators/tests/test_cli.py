"""Проверки CLI на копиях нейтрального проекта. Нужен npm ci."""
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from spec_validation.runtime import structurizr_war

PROJECT = Path(__file__).resolve().parents[1]


class CommandTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name)
        self.root = self.folder / "тест проекта"
        self.root.mkdir()

    def demo(self):
        shutil.copytree(PROJECT / "examples/inventory", self.root, dirs_exist_ok=True)

    def write(self, name, data):
        (self.root / name).write_text(data, encoding="utf-8")

    def change(self, name, before, after):
        source = (self.root / name).read_text(encoding="utf-8")
        self.assertIn(before, source)
        self.write(name, source.replace(before, after))

    def cli(self, *args, status=0):
        result = subprocess.run(
            [sys.executable, "-B", str(PROJECT / "validate.py"), "--root", self.root.name,
             "--format", "json", *args], cwd=self.folder, capture_output=True,
            text=True, encoding="utf-8", timeout=90,
        )
        self.assertEqual(result.returncode, status, result.stdout + result.stderr)
        output = json.loads(result.stdout)
        self.assertEqual(output["ok"], status == 0)
        if status == 2:
            return output["error"]
        return {item["id"]: item for item in output["results"]}

    def contracts(self, status=0):
        return self.cli("--suite", "suite.json", "--check", "typespec", status=status)

    def snapshot(self):
        return {p: p.read_bytes() if p.is_file() else None for p in self.root.rglob("*")}

    def test_unrelated_projects_and_no_writes(self):
        self.demo()
        for version in (1, 2):
            if version == 2:
                for file in ("src/types.tsp", "catalog.tsp", "patterns.json", "orders.json", "suite.json"):
                    self.change(file, "Shop", "Library")
                (self.root / "catalog.tsp").rename(self.root / "library.tsp")
                self.change("suite.json", "catalog.tsp", "library.tsp")
                (self.root / "src").rename(self.root / "contracts")
                self.change("library.tsp", "./src/", "./contracts/")
                self.change("suite.json", "src", "contracts")
            self.write("notes.md", "### Произвольный заголовок\n[нет файла](unknown)")
            before = self.snapshot()
            checks = self.contracts()
            self.assertEqual(set(checks), {"typespec", "models", "patterns", "examples/orders.json"})
            self.assertIn("проверок 12", checks["examples/orders.json"]["message"])
            self.assertEqual(before, self.snapshot())

    def test_compiler_passes_but_extra_checks_fail(self):
        self.demo()
        self.change("catalog.tsp", '"Shop.SoldOut"', '"Shop.WrongCode"')
        self.change("src/types.tsp", "@maxValue(99)", "@maxValue(100)")
        self.change("src/types.tsp", "^P..$", "^[PQ]..$")
        self.assertTrue(self.cli("--entry", "catalog.tsp")["typespec"]["ok"])
        checks = self.contracts(1)
        self.assertTrue(checks["typespec"]["ok"])
        for name, message in (("models", "Shop.SoldOut"), ("patterns", "Q01"),
                              ("examples/orders.json", "unassignable")):
            self.assertFalse(checks[name]["ok"])
            self.assertIn(message, checks[name]["message"])

    def test_unexpected_error_is_not_an_expected_refusal(self):
        self.demo()
        self.change("orders.json", '"missing-property"', '"unassignable"')
        error = self.contracts(1)["examples/orders.json"]["message"]
        self.assertIn("missing-property", error)
        self.assertIn("unassignable", error)

    def test_extra_rejection_on_other_line(self):
        self.demo()
        self.change("orders.json", '["1", "99"]', '["-2", "99"]')
        self.assertIn("unassignable", self.contracts(1)["examples/orders.json"]["message"])

    def test_typed_literal_inherits_pattern(self):
        self.demo()
        self.change("catalog.tsp", "namespace Shop;", 'namespace Shop;\nconst bad: ProductId = "Pxx";')
        checks = self.contracts(1)
        self.assertTrue(checks["typespec"]["ok"])
        self.assertIn("Shop.ProductId", checks["patterns"]["message"])

    def test_forbidden_transitive_import_and_orphan(self):
        self.demo()
        self.write("extra.tsp", "namespace Extra;\nmodel Unused {}\n")
        self.write("orphan.tsp", "namespace Another;\nmodel Unused {}\n")
        self.change("src/types.tsp", "namespace Shop;", 'import "../extra.tsp";\nnamespace Shop;')
        message = self.contracts(1)["typespec"]["message"]
        self.assertIn("extra.tsp", message)
        self.assertIn("orphan.tsp", message)

    def test_empty_selector_fails(self):
        self.demo()
        self.change("suite.json", "Shop.*", "Unknown.*")
        self.assertIn("models[0]", self.contracts(1)["models"]["message"])

    def test_ambiguous_substitution_rejected(self):
        self.demo()
        self.change("orders.json", '"replace": ", quantity: 2"', '"replace": " "')
        self.assertIn("accept[0]", self.contracts(1)["examples/orders.json"]["message"])

    def test_schema_rejects_typo_empty_cases_and_duplicate_keys(self):
        self.demo()
        self.change("orders.json", '"accept"', '"acept"')
        self.assertIn("orders.json", self.contracts(2))
        self.write("orders.json", '{"cases":[]}')
        self.assertIn("cases", self.contracts(2))
        self.write("suite.json", '{"version":1,"version":1,"links":true}')
        self.assertIn("version", self.contracts(2))

    def test_no_false_success_on_empty_targets(self):
        self.cli(status=2)
        for check in ("typespec", "structurizr", "links"):
            self.cli("--check", check, status=1)

    def test_nonstandard_entry_and_compiler_diagnostic(self):
        self.write("service.tsp", "model Widget { value: UndefinedScalar; }")
        self.assertIn("UndefinedScalar", self.cli(status=1)["typespec"]["message"])

    def test_links_without_formatting_policy(self):
        self.write("doc.md", "[A](#пример) \x60[](lost)\x60\n### Пример\n~~~\n[](missing)\n~~~\n")
        self.write("page.md", "[B](doc.md#пример)\n")
        self.cli("--check", "links")
        self.write("doc.md", "[](../elsewhere)\n")
        self.assertIn("DOC-004", self.cli("--check", "links", status=1)["links"]["message"])
        self.write("doc.md", "[неверный якорь](page.md#none)\n")
        self.assertIn("DOC-005", self.cli("--check", "links", status=1)["links"]["message"])

    def test_one_external_suite_on_two_different_projects(self):
        suite_file = self.folder / "expectations.json"
        suite_file.write_text(json.dumps({
            "version": 1, "typespec": {"examples": ["limit.json"]},
        }), encoding="utf-8")
        (self.folder / "limit.json").write_text(json.dumps({"cases": [{
            "type": "Amount", "accept": ["0", "10"], "reject": {"unassignable": ["-1", "11"]},
        }]}), encoding="utf-8")
        self.write("main.tsp", "@minValue(0)\n@maxValue(10)\nscalar Amount extends integer;")
        self.cli("--suite", str(suite_file))
        self.root = self.folder / "other"
        self.root.mkdir()
        self.write("service.tsp", "@maxValue(10)\nscalar Amount extends uint8;\nmodel Batch { size: Amount; }")
        self.cli("--suite", str(suite_file))
        self.change("service.tsp", "@maxValue(10)", "@maxValue(11)")
        failure = self.cli("--suite", str(suite_file), status=1)["examples/limit.json"]
        self.assertIn("cases[0].reject.unassignable[1]", failure["message"])

    def test_pattern_coverage_and_field_literals(self):
        self.demo()
        self.change("src/types.tsp", "namespace Shop;", 'namespace Shop;\n@pattern("x") scalar Extra extends string;')
        self.assertIn("Shop.Extra", self.contracts(1)["patterns"]["message"])
        self.demo()
        self.change("patterns.json", '"minLength": 3,', '"minLength": 3, "field": "sku",')
        self.change("catalog.tsp", "namespace Shop;", 'namespace Shop;\nconst item = #{sku: "xyz"};')
        checks = self.contracts(1)
        self.assertTrue(checks["typespec"]["ok"])
        self.assertIn("Shop.ProductId", checks["patterns"]["message"])

    def test_no_silent_fallback_from_suite(self):
        self.demo()
        self.assertIn("links", self.cli("--suite", "suite.json", "--check", "links", status=2))
        self.change("suite.json", '"orders.json"', '"../outside.json"')
        self.assertIn("пределами", self.contracts(2))

    def test_invalid_instantiation(self):
        self.demo()
        self.change("suite.json", "Result<{type}>", "Result<string>")
        result = self.contracts(1)
        self.assertTrue(result["typespec"]["ok"])
        self.assertIn("invalid-argument", result["models"]["message"])

    def test_graph_against_real_export(self):
        try:
            structurizr_war()
        except FileNotFoundError as exc:
            self.skipTest(str(exc))
        self.demo()
        self.cli("--suite", "suite.json", "--check", "structurizr")
        self.change("store.dsl", '"HTTPS"', '"HTTP"')
        result = self.cli("--suite", "suite.json", "--check", "structurizr", status=1)
        self.assertIn("HTTPS", result["structurizr"]["message"])


if __name__ == "__main__":
    unittest.main()
