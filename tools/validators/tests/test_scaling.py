"""Нейтральные пробы глубины и сохранности отчётов."""
import contextlib
import io
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from spec_validation import cli
from spec_validation.checks import contracts, files, links, structurizr

EXAMPLES = Path(__file__).resolve().parents[2] / "contracts/examples"


class Traversals(unittest.TestCase):
    def test_deep_model_and_cycle(self):
        model = {}
        leaf = model
        for i in range(5000):
            item = {"id": str(i)}
            leaf["containers"] = [item]
            if i:
                leaf["relationships"] = [{"destinationId": str(i)}]
            leaf = item
        rules = {"acyclic": True, "containerCount": 5000}
        self.assertEqual(structurizr.inspect(model, rules), 4999)
        leaf["relationships"] = [{"destinationId": "0"}]
        with self.assertRaisesRegex(ValueError, "Цикл"):
            structurizr.inspect(model, rules)

    def test_deep_includes_and_failure_order(self):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work).resolve()
            main, last = root / "0.dsl", root / "1499.dsl"
            for i in range(1499):
                (root / f"{i}.dsl").write_text(f"!include {i+1}.dsl\n", encoding="utf-8")
            last.write_text("", encoding="utf-8")
            self.assertEqual(len(structurizr.sources(root, main)), 1500)
            last.write_text("!include 0.dsl\na -> b\n", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "Повторное подключение"):
                structurizr.sources(root, main, "0.dsl")

    def test_globs_and_hidden_directories(self):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            for name in ("src/main.tsp", "src/lib/a1.tsp", "src/lib/b.tsp", ".git/ignored.tsp",
                         "node_modules/ignored.tsp", "src/.venv/ignored.tsp"):
                file = root / name
                file.parent.mkdir(parents=True, exist_ok=True)
                file.touch()
            paths = [root / name for name in ("src/lib/a1.tsp", "src/lib/b.tsp", "src/main.tsp")]
            self.assertEqual(list(files.files(root, ".tsp")), paths)
            self.assertEqual(files.entries(root, ".tsp", ["src/main.tsp", "src/**/a[1].t?p"]), paths[::2])
            self.assertEqual(files.entries(root, ".tsp", ["**/*.tsp", "src/**/main.tsp"]), paths)
            with self.assertRaisesRegex(ValueError, "Не найдено точек"):
                files.entries(root, ".tsp", ["src/*.tsp", "**/ignored.tsp"])
            parts = ("dir",) * 10000 + ("a.tsp",)
            self.assertTrue(files.matches(parts, ("**", "dir", "**", "*.tsp")))
            self.assertFalse(files.matches(parts, ("**", "*.dsl")))

    def test_repeated_headings_and_explicit_suffix(self):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            page = root / "doc.md"
            page.write_text("# Repeat-1\n" + "# Repeat\n" * 5000 + "[](#repeat-5000)\n", encoding="utf-8")
            self.assertEqual(links.check(root), "1 ссылок")
            with page.open("a", encoding="utf-8") as output:
                output.write("[](#repeat-5001)\n")
            with self.assertRaisesRegex(ValueError, "DOC-005"):
                links.check(root)


class Reports(unittest.TestCase):
    def test_owner_groups_keep_independent_failures_and_count_skipped_paths(self):
        def owner(name, line, count):
            return dict(owner=name, severity="error", code="rule.owner",
                        source=dict(file="service.tsp", line=line, column=7),
                        message=name + " — Неизвестная операция",
                        uncheckedPaths=[dict(path="arg.id", status="unchecked")] * count)

        items = [owner("save<A>", 3, 2), owner("save<B>", 3, 1), owner("save<A>", 9, 0),
                 dict(severity="error", code="condition.type", message="Нужен массив")]
        full = contracts.summary({"diagnostics": items})
        self.assertEqual(full.count("rule.owner"), 2)
        self.assertIn("service.tsp:3:7 Неизвестная операция. Специализаций 2, пример — save<A>", full)
        self.assertIn("Непроверенных путей 3", full)
        self.assertIn("service.tsp:9:7 save<A> — Неизвестная операция", full)
        self.assertIn("condition.type Нужен массив", full)
        for item in items[:-1]:
            item["uncheckedCount"] = len(item.pop("uncheckedPaths"))
        self.assertEqual(contracts.summary({"diagnostics": items}), full)

    def test_grouped_summary_matches_full_api_and_both_cli_formats(self):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            (root / "main.tsp").write_text('''import "@spec-validation/contracts";
@Spec.invariant(#{exists:#{path:"self.noSuchField"}})
model Row<T> { value:T; }
alias Text = Row<string>;
alias Flag = Row<boolean>;''', encoding="utf-8")
            options = {"stage": "check"}
            full = contracts.check(root, options)
            self.assertFalse(full["ok"])
            self.assertEqual(len(full["report"]["diagnostics"]), 2)
            self.assertEqual(full["message"].count("condition.path"), 1)
            self.assertIn("main.tsp:2:1", full["message"])
            self.assertIn("Специализаций 2, пример — Row<", full["message"])
            self.assertEqual(contracts.check(root, options, text=True)["message"], full["message"])
            with tempfile.TemporaryFile(mode="w+", encoding="utf-8") as report_file:
                streamed = contracts.check(root, options, report_file=report_file)
                self.assertEqual(streamed["message"], full["message"])
                self.assertEqual(json.load(streamed["report"]), full["report"])

    def test_temporary_file_creation_and_write_failures(self):
        args = ["--root", str(EXAMPLES), "--check", "contracts", "--format", "json"]
        full = OSError(28, "No space left on device")

        def verify():
            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                self.assertEqual(cli.main(args), 1)
            report = json.loads(output.getvalue())
            self.assertFalse(report["ok"])
            self.assertEqual(report["results"][0]["id"], "contracts")
            self.assertIn("No space left on device", report["results"][0]["message"])

        with patch.object(tempfile, "TemporaryFile", side_effect=full):
            verify()
        written = []

        def fail(cmd, *, stdout, **kwargs):
            written.append(stdout)
            stdout.write('{"summary":{"ok":true}}\n{"ok":')
            raise full

        with patch.object(contracts.subprocess, "run", fail):
            verify()
        self.assertTrue(written[0].closed)

    def test_pattern_limits_are_not_rejections(self):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            suite = {"version": 1, "typespec": {"patterns": "patterns.json"}}
            (root / "suite.json").write_text(json.dumps(suite), encoding="utf-8")

            def validate(pattern, values, expected):
                source = f'@pattern("{pattern}") scalar Key extends string;'
                (root / "main.tsp").write_text(source, encoding="utf-8")
                patterns = {"scalars": {"Key": values}}
                (root / "patterns.json").write_text(json.dumps(patterns), encoding="utf-8")
                output = io.StringIO()
                with contextlib.redirect_stdout(output):
                    code = cli.main(["--root", work, "--suite", "suite.json", "--format", "json"])
                self.assertEqual(code, expected, output.getvalue())
                result = json.loads(output.getvalue())["results"][-1]
                self.assertEqual(result["id"], "patterns")
                return result["message"]

            validate("^.+$", {"forbid": ["^admin$"], "accept": ["Bob"], "reject": [" ADMIN "]}, 0)
            value = "a" * 30 + "!"
            slow = "^(a+)+$"
            message = validate(slow, {"reject": [value]}, 1)
            self.assertIn("превышен лимит проверки @pattern", message)
            message = validate("^.+$", {"forbid": [slow], "reject": [value]}, 1)
            self.assertIn("превышен лимит проверки forbid[0]", message)

    def test_unpaired_surrogates_in_negative_examples(self):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            (root / "main.tsp").write_text('@pattern("^[A-Z]+$") scalar Key extends string;', encoding="utf-8")
            suite = {"version": 1, "typespec": {"patterns": "patterns.json"}}
            (root / "suite.json").write_text(json.dumps(suite), encoding="utf-8")
            patterns = {"scalars": {"Key": {"accept": ["A"], "reject": ["\ud800", "\udfff"]}}}
            (root / "patterns.json").write_text(json.dumps(patterns), encoding="utf-8")
            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                status = cli.main(["--root", work, "--suite", "suite.json", "--format", "json"])
            self.assertEqual(status, 0, output.getvalue())
            self.assertIn("примеров 3", json.loads(output.getvalue())["results"][-1]["message"])

    def test_full_api_and_both_cli_formats_match(self):
        root = EXAMPLES / "approval"
        options = {"strong": True, "stage": "strong", "overrides": ["stage"]}
        full = contracts.check(root, options)
        self.assertTrue(full["ok"])
        self.assertTrue(full["report"]["boundaries"]["points"])
        compact = contracts.check(root, options, text=True)
        self.assertNotIn("points", compact["report"]["boundaries"])
        self.assertEqual(compact["message"], full["message"])
        with tempfile.TemporaryFile(mode="w+", encoding="utf-8") as file:
            streamed = contracts.check(root, options, report_file=file)
            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                cli.write_results(True, [streamed], file)
        self.assertEqual(json.loads(output.getvalue())["results"], [full])

    def test_formalization_counts_limits_and_diagnostics(self):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            source = ['import "@spec-validation/contracts";', "using Spec;", "namespace Example;"]
            for i in range(7):
                source.append(f"op read{i}(): void;")
                source.append(f'@formalizationException("Причина {i}") op external{i}(): void;')
            (root / "main.tsp").write_text("\n".join(source), encoding="utf-8")
            options = {"requireFormalization": True, "specOnly": True}
            full = contracts.check(root, options)
            compact = contracts.check(root, options, text=True)
            self.assertFalse(compact["ok"])
            self.assertEqual(full["message"], compact["message"])
            self.assertIn("пропущено 7, исключено 7", compact["message"])
            self.assertEqual(compact["message"].count("formalization.missing"), 7)
            self.assertEqual(compact["message"].count("Исключение "), 5)

    def test_stream_lifetime_and_truncated_json(self):
        report = '{"ok":true,"nested":' + "[" * 5000 + "0" + "]" * 5000 + "}"
        for complete in (True, False):
            files_seen = []

            def execute(cmd, *, stdout, **kwargs):
                files_seen.append(stdout)
                stdout.write('{"summary":{"ok":true}}\n' + (report + "\n" if complete else report[:-5]))
                return subprocess.CompletedProcess(cmd, 0, stderr="")

            output = io.StringIO()
            with patch.object(contracts.subprocess, "run", execute), contextlib.redirect_stdout(output):
                status = cli.main(["--root", str(EXAMPLES), "--check", "contracts", "--format", "json"])
            self.assertTrue(files_seen[0].closed)
            if complete:
                self.assertEqual(status, 0)
                self.assertIn(report, output.getvalue())
            else:
                self.assertEqual(status, 1)
                self.assertIn("Не получен полный отчёт", json.loads(output.getvalue())["results"][0]["message"])
