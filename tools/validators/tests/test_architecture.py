"""Правила поверх экспорта Structurizr не зависят от названий проекта."""
import tempfile
import unittest
from pathlib import Path

from spec_validation.checks.structurizr import inspect, sources


class ModelTest(unittest.TestCase):
    def setUp(self):
        self.components = [
            {"id": "1", "properties": {"structurizr.dsl.identifier": "a"}, "group": "Front",
             "relationships": [{"destinationId": "2", "technology": "RPC"}]},
            {"id": "2", "properties": {"structurizr.dsl.identifier": "b"}},
        ]
        self.model = {"containers": [{"id": "3", "components": self.components}]}

    def test_rules(self):
        self.assertEqual(inspect(self.model, {
            "containerCount": 1, "components": ["a", "b"], "acyclic": True,
            "nodes": {"a": {"only": ["b"], "group": "Front", "technology": "RPC"},
                      "b": {"only": []}},
        }), 1)
        for rule in ({"components": ["a"]}, {"containerCount": 2}, {"nodes": {"c": {"only": []}}},
                     {"nodes": {"a": {"forbid": ["b"]}}}, {"nodes": {"a": {"only": []}}},
                     {"nodes": {"a": {"group": "Back"}}}, {"nodes": {"a": {"technology": "SQL"}}}):
            with self.subTest(rule=rule), self.assertRaises(ValueError):
                inspect(self.model, rule)

    def test_cycles_require_explicit_rule(self):
        self.components[1]["relationships"] = [{"destinationId": "1"}]
        self.assertEqual(inspect(self.model, {}), 2)
        with self.assertRaisesRegex(ValueError, "Цикл"):
            inspect(self.model, {"acyclic": True})

    def test_includes(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            main, graph = root / "entry.dsl", root / "graph.dsl"
            main.write_text('!include "graph.dsl"\n', encoding="utf-8")
            graph.write_text('a -> b "Call"\n', encoding="utf-8")
            self.assertEqual(sources(root, main, "graph.dsl"), {main, graph})
            with self.assertRaisesRegex(ValueError, "graph.dsl"):
                sources(root, main, "entry.dsl")
            for bad in ("!include ../external.dsl", "!include entry.dsl"):
                graph.write_text(bad, encoding="utf-8")
                with self.assertRaises(ValueError):
                    sources(root, main)
