"""What the watcher does differently in this repository: worker defaults, and `close`."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from test_pm import Sandbox  # noqa: E402
from test_watch import Watch  # noqa: E402

import pm  # noqa: E402
import pm_watch  # noqa: E402


class WorkerDefaultTests(unittest.TestCase):
    def command(self, harness: str, **worker) -> list[str]:
        sandbox = Sandbox(self, opened=False)
        sandbox.edit_decl(lambda decl: decl.update(watch={"worker": {"harness": harness, **worker}}))
        return pm_watch.worker_command(pm.Campaign(sandbox.base, "test"), harness, "prompt")

    def test_each_harness_gets_the_default_of_the_harness_rules(self):
        expected = {
            "codex": ["-m", "gpt-6.1-terra", "-c", "model_reasoning_effort=medium"],
            "claude": ["--model", "sonnet", "--effort", "medium"],
            "agy": ["--model", "gemini-4-neon-medium"],
        }
        for harness, words in expected.items():
            with self.subTest(harness=harness):
                command = self.command(harness)
                for word in words:
                    self.assertIn(word, command)
        self.assertNotIn("--effort", self.command("agy"))

    def test_the_campaign_choice_wins(self):
        command = self.command("codex", model="other-model", effort="high")
        self.assertIn("other-model", command)
        self.assertIn("model_reasoning_effort=high", command)
        self.assertNotIn("gpt-6.1-terra", command)

    def test_the_rules_name_the_same_models(self):
        rules = (HERE.parents[2] / "rules" / "harness.md").read_text(encoding="utf-8")
        for model, _ in pm_watch.WORKER_DEFAULTS.values():
            self.assertIn(f"`{model}`", rules)


class CloseTests(unittest.TestCase):
    def test_close_stops_the_worker_and_ends_the_watch(self):
        sb = Watch(self)
        sb.tick(0)
        sb.tick(25)
        unit = sb.watch()["worker"]["unit"]
        sb.ok("close", "--reason", "enough")
        self.assertEqual((sb.fake / f"unit-{unit}").read_text(), "inactive")
        self.assertIsNone(sb.watch()["worker"])
        out = sb.ok("watch", "tick", "--instance", "camp")
        self.assertEqual((out["skipped"], len(sb.workers())), ("inactive", 1))


if __name__ == "__main__":
    unittest.main()
