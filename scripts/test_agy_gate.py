#!/usr/bin/env python3
"""Unit tests for scripts/agy_gate.py: feed one hook payload, read the decision. No agy process is started."""

from __future__ import annotations

import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
GATE = ROOT / "scripts/agy_gate.py"
POLICY = ".agents/agy-settings.local.json"
ASK = "force_ask"  # agy always prompts, also in auto mode.
UNDECIDED = None  # agy decides as if there were no hook.


class GateTest(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.workspace = Path(tmp.name).resolve()
        (self.workspace / ".agents").mkdir()
        self.write_policy()

    def write_policy(self, **changes: object) -> None:
        permissions = {
            "deny": ["command(git push --force)", "command(git reset --hard)", f"write_file({self.workspace}/locked)"],
            "ask": ["command(git push)"],
        }
        policy = {"toolPermission": "always-proceed", "permissions": permissions} | changes
        (self.workspace / POLICY).write_text(json.dumps(policy), encoding="utf-8")

    def decide(self, tool: str, **args: object) -> str | None:
        """Run the gate as agy does, from `.agents`."""
        payload = {"cwd": str(self.workspace), "toolCall": {"name": tool, "args": args}}
        done = subprocess.run(
            [sys.executable, "-B", str(GATE), "--workspace", ".."],
            input=json.dumps(payload), cwd=self.workspace / ".agents", capture_output=True, text=True, check=True,
        )
        return json.loads(done.stdout).get("decision")

    def assert_commands(self, expected: str | None, *lines: str) -> None:
        for line in lines:
            with self.subTest(line=line):
                self.assertEqual(self.decide("run_command", CommandLine=line), expected)

    def test_ordinary_commands_run_without_a_prompt(self) -> None:
        self.assert_commands(
            "auto_approve",
            "rm -rf temp/campaign",
            "date > x && rm -rf y && echo $(uname -s) | tee z",
            "git status; git pull",
            "git commit -m 'about git push' && echo \"; git push\" # git push",
            "cat > a.md <<'EOF'\ngit push\n$(git push)\nEOF\ncat a.md",
            "python3 - <<'PY'\nimport os\nprint(os.getcwd())\nPY",
            "for f in a b; do cat \"$f\"; done 2>&1 &> all.log",
            "echo $((1 + 2))",
            "",
        )

    def test_a_denied_command_is_found_wherever_the_shell_would_run_it(self) -> None:
        self.assert_commands(
            "deny",
            "git reset --hard",
            "git push --force origin main",
            "date > x && git reset --hard",
            "echo \"$(git reset --hard)\"",
            "echo `git reset --hard`",
            "(cd a && git reset --hard)",
            "if true; then git reset --hard; fi",
            "GIT_TRACE=1 git reset --hard",
            "2>/dev/null git reset --hard",
            "cat <<EOF\nbody\nEOF\ngit reset --hard",
            "sleep 1 & git reset --hard HEAD~1",
            "diff <(git reset --hard) b",
            "\"git\" re\\set --hard",
            "git push; git reset --hard",
        )

    def test_an_ask_rule_keeps_the_prompt(self) -> None:
        self.assert_commands(ASK, "git push", "git push origin main", "date > x && git push")

    def test_protected_paths_are_refused_through_links_and_dots(self) -> None:
        locked = self.workspace / "locked"
        locked.mkdir()
        (self.workspace / "link").symlink_to(locked)
        for path in (f"{locked}/a", "docs/../locked/a", "link/a"):
            for tool in ("write_file", "edit_file"):
                with self.subTest(path=path, tool=tool):
                    self.assertEqual(self.decide(tool, Path=path), "deny")
        self.assertEqual(self.decide("write_file", Path="locked2/a"), "auto_approve")
        self.assertEqual(self.decide("read_file", Path=f"{locked}/a"), "auto_approve")

    def test_nothing_is_approved_under_a_policy_that_cannot_be_applied(self) -> None:
        for changes in (
            {"toolPermission": "request-review"},
            {"permissions": {}},
            {"permissions": {"deny": ["command(regex:git .*)"]}},
            {"permissions": {"deny": ["mcp(a/b)"]}},
            {"permissions": {"deny": "command(git push)"}},
        ):
            with self.subTest(changes=changes):
                self.write_policy(**changes)
                self.assertEqual(self.decide("run_command", CommandLine="ls"), UNDECIDED)

    def test_nothing_is_approved_without_a_policy_or_a_readable_call(self) -> None:
        self.assertEqual(self.decide("run_command"), UNDECIDED)
        self.assertEqual(self.decide("write_file"), UNDECIDED)
        (self.workspace / POLICY).write_text("{", encoding="utf-8")
        self.assertEqual(self.decide("run_command", CommandLine="ls"), UNDECIDED)
        (self.workspace / POLICY).unlink()
        self.assertEqual(self.decide("run_command", CommandLine="ls"), UNDECIDED)


class GeneratedFilesTest(unittest.TestCase):
    """What scripts/init_harness.sh writes for a fresh clone."""

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.clone = Path(tmp.name).resolve()
        for name in ("AGENTS.md", "scripts/init_harness.sh", "scripts/agy_gate.py"):
            (self.clone / name).parent.mkdir(exist_ok=True)
            (self.clone / name).write_bytes((ROOT / name).read_bytes())
        subprocess.run(["bash", "scripts/init_harness.sh"], cwd=self.clone, check=True, capture_output=True)

    def test_agy_denies_and_asks_for_the_commands_claude_code_does(self) -> None:
        agy = json.loads((self.clone / POLICY).read_text(encoding="utf-8"))["permissions"]
        claude = json.loads((ROOT / ".claude/settings.json").read_text(encoding="utf-8"))["permissions"]
        for kind in ("deny", "ask"):
            with self.subTest(kind=kind):
                expected = {rule[5:-1].rstrip(":* ") for rule in claude[kind] if rule.startswith("Bash(")}
                self.assertEqual({r[8:-1] for r in agy[kind] if r.startswith("command(")}, expected)

    def test_the_registered_hook_applies_the_generated_rules(self) -> None:
        hooks = json.loads((self.clone / ".agents/hooks.json").read_text(encoding="utf-8"))
        [group] = hooks["agy-gate"]["PreToolUse"]
        self.assertEqual(group["matcher"], "*")
        [hook] = group["hooks"]
        for line, expected in (("date > x && ls", "auto_approve"), ("git reset --hard", "deny"), ("git push", ASK)):
            with self.subTest(line=line):
                self.assertEqual(self.run_hook(hook["command"], line), expected)
        (self.clone / "scripts/agy_gate.py").unlink()
        self.assertEqual(self.run_hook(hook["command"], "ls"), UNDECIDED)

    def run_hook(self, command: str, line: str) -> str | None:
        payload = {"cwd": str(self.clone), "toolCall": {"name": "run_command", "args": {"CommandLine": line}}}
        done = subprocess.run(["bash", "-c", command], input=json.dumps(payload), cwd=self.clone / ".agents",
                              capture_output=True, text=True, check=True)
        return json.loads(done.stdout).get("decision")


if __name__ == "__main__":
    unittest.main()
