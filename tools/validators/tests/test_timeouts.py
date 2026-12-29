"""Лимиты проверок и этапов на нейтральных входных данных."""
import contextlib
import io
import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from spec_validation import cli, timeouts
from spec_validation.checks import contracts, structurizr
from spec_validation.runtime import PROJECT


class Timeouts(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name).resolve()
        self.suite = self.root / "suite.json"
        (self.root / "doc.md").write_text("# Пример\n[здесь](#пример)", encoding="utf-8")

    def write_suite(self, **data):
        self.suite.write_text(json.dumps(dict(version=1, **data)), encoding="utf-8")

    def cli(self, *args, status=0):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = cli.main(["--root", str(self.root), "--format", "json", *args])
        self.assertEqual(code, status, out.getvalue())
        report = json.loads(out.getvalue())
        self.assertEqual(report["ok"], status == 0)
        return report["error"] if status == 2 else report["results"]

    def timed_out(self, item, phase, seconds):
        self.assertFalse(item["ok"])
        self.assertEqual((item["code"], item["phase"], item["timeoutSeconds"]), ("TIMEOUT", phase, seconds))
        self.assertIn(phase, item["message"])
        self.assertIn(str(seconds), item["message"])

    def test_cli_names_and_whole_seconds(self):
        for value in ("", "0", "=1", "compile", "unsafe=0", "compile=", "links=-1", "links=+1",
                      "links=1.5", "links=1e3", "links=２", "links=1 ", "links=2=3", "links=2147484"):
            with self.subTest(value=value):
                error = self.cli("--check", "links", "--timeout", value, status=2)
                self.assertIn("timeout", error)
        error = self.cli("--timeout=compile=1", "--timeout", "compile=0", status=2)
        self.assertIn("Повтор", error)
        self.assertEqual(timeouts.parse(["compile=000", "check=2147483"]), {"compile": 0, "check": 2147483})

    def test_invalid_settings_rejected_before_first_process_even_with_override(self):
        with patch.object(subprocess, "run") as run:
            for value in (None, [], {}, 3, {"typo": 0}, {"schema": True}, {"schema": None}, {"links": 0.5},
                          {"check": 1.0}, {"compile": -1}, {"contracts": "60"}, {"schema": 2147484}):
                with self.subTest(settings=value):
                    self.write_suite(links=True, timeouts=value)
                    error = self.cli("--suite", self.suite.name, "--timeout", "schema=0", status=2)
                    self.assertIn("timeouts", error)
            self.suite.write_text('{"version":1,"links":true,"timeouts":{"schema":1,"schema":2}}', encoding="utf-8")
            self.assertIn("Повтор ключа", self.cli("--suite", self.suite.name, status=2))
            run.assert_not_called()

    def test_schema_requires_a_check_and_accepts_all_names(self):
        settings = dict.fromkeys(timeouts.NAMES, 2147483)
        self.write_suite(timeouts=settings)
        self.assertIn("required", self.cli("--suite", self.suite.name, status=2))
        self.write_suite(timeouts=settings, links=True)
        self.assertEqual(self.cli("--suite", self.suite.name)[0]["message"], "1 ссылок")

    def test_schema_and_typespec_defaults_per_key_replacement_and_zero(self):
        shutil.copytree(PROJECT / "examples/inventory", self.root, dirs_exist_ok=True)
        config = json.loads(self.suite.read_text(encoding="utf-8"))
        del config["timeouts"]
        for limits, args, expected in (
            ({}, [], [15, 30, 360]),
            ({"schema": 20, "typespec": 60}, ["--timeout", "typespec=90"], [20, 20, 90]),
            ({"schema": 0, "typespec": 0}, ["--timeout", "schema=10"], [10, 10, None]),
            ({"schema": 10}, ["--timeout", "schema=0"], [None, None, 360]),
        ):
            data = dict(config, timeouts=limits) if limits else config
            self.suite.write_text(json.dumps(data), encoding="utf-8")
            response = subprocess.CompletedProcess([], 0, '[{"id":"typespec","ok":true}]')
            with self.subTest(limits=limits), patch.object(timeouts, "monotonic", return_value=10), \
                    patch.object(subprocess, "run", return_value=response) as run:
                self.cli("--suite", self.suite.name, "--check", "typespec", *args)
                self.assertEqual([call.kwargs["timeout"] for call in run.call_args_list], expected)

    def test_schema_timeout_aborts_before_using_unvalidated_files(self):
        self.write_suite(typespec={"examples": ["data.json"]}, timeouts={"schema": 5})
        (self.root / "data.json").write_text("{}", encoding="utf-8")
        first = subprocess.CompletedProcess([], 0, "")
        with patch.object(subprocess, "run", side_effect=[first, subprocess.TimeoutExpired("node", 5)]) as run:
            item, = self.cli("--suite", self.suite.name, status=1)
            self.timed_out(item, "schema", 5)
            self.assertEqual(run.call_count, 2)

    def test_source_scan_counts_towards_typespec(self):
        (self.root / "main.tsp").touch()
        with patch.object(timeouts, "monotonic", side_effect=[10, 12]), patch.object(subprocess, "run") as run:
            item, = self.cli("--check", "typespec", "--timeout", "typespec=2", status=1)
            self.timed_out(item, "typespec", 2)
            run.assert_not_called()

    def test_structurizr_shares_deadline_across_commands_and_workspaces(self):
        for name in ("a.dsl", "b.dsl"):
            (self.root / name).write_text("workspace {}", encoding="utf-8")

        def execute(cmd, **kwargs):
            clock.return_value += 1
            if "export" in cmd:
                path = Path(cmd[cmd.index("-o") + 1]) / "out.json"
                path.write_text('{"model":{}}', encoding="utf-8")
            return subprocess.CompletedProcess(cmd, 0)

        for limit, expected in ((None, [120]*4), (0, [None]*4), (10, [10, 9, 8, 7]), (3, [3, 2, 1])):
            args = [] if limit is None else ["--timeout", f"structurizr={limit}"]
            with self.subTest(limit=limit), patch.object(timeouts, "monotonic", return_value=5) as clock, \
                    patch.object(structurizr, "structurizr_war", return_value="test.war"), \
                    patch.object(subprocess, "run", side_effect=execute) as run:
                item, = self.cli("--check", "structurizr", *args, status=1 if limit == 3 else 0)
                self.assertEqual([call.kwargs["timeout"] for call in run.call_args_list], expected)
                if limit == 3:
                    self.timed_out(item, "structurizr", limit)

    def test_contract_default_and_explicit_ceiling(self):
        for limits, expected in (({}, 300), ({"links": 1}, 300), ({"compile": 0}, None), ({"contracts": 0}, None),
                                 ({"coverage": 301}, None), ({"contracts": 25, "coverage": 30}, 25)):
            response = subprocess.CompletedProcess([], 0, '{"ok":true}')
            with self.subTest(limits=limits), patch.object(timeouts, "monotonic", return_value=10), \
                    patch.object(subprocess, "run", return_value=response) as run:
                contracts.check(self.root, {"stage": "compile"}, limits=limits)
                self.assertEqual(run.call_args.kwargs["timeout"], expected)
                cmd = run.call_args.args[0]
                passed = [cmd[i+1] for i, value in enumerate(cmd) if value == "--timeout"]
                self.assertEqual(passed, [f"{k}={v}" for k, v in limits.items() if k in timeouts.CONTRACT_PHASES])

    def test_contract_timeout_discards_partial_stream_and_continues(self):
        files = []

        def interrupt(cmd, *, stdout, timeout, **kwargs):
            files.append(stdout)
            stdout.write('{"summary":{"ok":true}}\n{"ok":')
            raise subprocess.TimeoutExpired(cmd, timeout)

        with patch.object(subprocess, "run", side_effect=interrupt):
            failure, success = self.cli("--check", "contracts", "--check", "links", "--timeout", "contracts=7",
                                        "--timeout", "check=10", status=1)
        self.timed_out(failure, "contracts", 7)
        self.assertNotIn("report", failure)
        self.assertNotIn("activePhase", failure)
        self.assertTrue(files[0].closed)
        self.assertTrue(success["ok"])

    def test_contract_timeout_reports_last_valid_phase_and_hides_progress(self):
        def interrupt(cmd, *, env, timeout, **kwargs):
            self.assertEqual(env["SPEC_VALIDATION_PHASE_PROGRESS"], "1")
            output = (b"SPEC_VALIDATION_PHASE=input\nSPEC_VALIDATION_PHASE=cache\n"
                      b"SPEC_VALIDATION_PHASE=unknown\n\xd0")
            raise subprocess.TimeoutExpired(cmd, timeout, stderr=output)

        with patch.object(subprocess, "run", side_effect=interrupt):
            item, = self.cli("--check", "contracts", status=1)
        self.timed_out(item, "contracts", 300)
        self.assertEqual(item["activePhase"], "cache")
        self.assertIn("cache", item["message"])
        stderr = "SPEC_VALIDATION_PHASE=report\nОшибка вывода\n"
        response = subprocess.CompletedProcess([], 1, "", stderr)
        with patch.object(subprocess, "run", return_value=response):
            item, = self.cli("--check", "contracts", status=1)
        self.assertEqual(item["message"], "Ошибка вывода")

    def test_links_terminates_its_process_and_preserves_document_errors(self):
        processes = []
        start = subprocess.Popen

        def launch(*args, **kwargs):
            process = start(*args, **kwargs)
            processes.append(process)
            return process

        # На старт дочернего процесса и обход осталась микросекунда.
        with patch.object(timeouts, "monotonic", side_effect=[0, 1.999999]), \
                patch.object(subprocess, "Popen", side_effect=launch):
            item, = self.cli("--check", "links", "--timeout", "links=2", status=1)
        self.timed_out(item, "links", 2)
        self.assertIsNotNone(processes[0].returncode)
        (self.root / "doc.md").write_text("[](lost)", encoding="utf-8")
        for timeout in ("0", "5"):
            item, = self.cli("--check", "links", "--timeout", "links=" + timeout, status=1)
            self.assertIn("DOC-005", item["message"])

    def test_strong_phase_timeout_in_both_bridge_formats(self):
        self.write_suite(links=True, contracts={"stage": "check"}, timeouts={"compile": 10, "contracts": 60})
        (self.root / "main.tsp").write_text('import "./delay.js"; op ping():void;', encoding="utf-8")
        (self.root / "delay.js").write_text("const end=Date.now()+3000; while(Date.now()<end) {}", encoding="utf-8")
        args = ["--strong", "--require-formalization", "--suite", self.suite.name, "--timeout", "compile=1"]
        failure, success = self.cli(*args, status=1)
        self.timed_out(failure, "compile", 1)
        self.assertEqual(failure["id"], "contracts")
        self.assertEqual(failure["report"]["stage"], "strong")
        error, = failure["report"]["diagnostics"]
        self.assertEqual((error["code"], error["phase"], error["timeoutSeconds"]), ("TIMEOUT", "compile", 1))
        self.assertTrue(success["ok"])
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            self.assertEqual(cli.main(["--root", str(self.root), *args]), 1)
        self.assertIn(failure["message"], err.getvalue())
        self.assertIn("OK   links", out.getvalue())
