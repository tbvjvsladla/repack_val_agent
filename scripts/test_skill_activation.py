"""Tests for scripts/skill_activation.py (Level 3 manifest isolation + Level 2 MCP checks).

    python3 -B -m unittest scripts/test_skill_activation.py -v
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().with_name("skill_activation.py")
ADAPTERS = (".agents/skills", ".claude/skills")
SHARED = """schema_version: 1
skills:
  alpha: off
  beta: off
  gamma: off
mcp:
  beta:
    server: betasrv
    command: [skills/beta/run, serve]
setup:
  alpha: ["do the alpha setup"]
"""


class Root:
    def __init__(self, tmp: Path):
        self.path = tmp / "repo"
        self.home = tmp / "home"
        self.home.mkdir()
        for name in ("alpha", "beta", "gamma", "base"):
            (self.path / "skills" / name).mkdir(parents=True)
            (self.path / "skills" / name / "SKILL.md").write_text(
                f"---\nname: {name}\ndescription: \"Desc for {name}\"\n---\n",
                encoding="utf-8",
            )
        for base in ADAPTERS:
            (self.path / base).mkdir(parents=True)
            (self.path / base / "base").symlink_to("../../skills/base", target_is_directory=True)
        (self.path / "skill-activation.yaml").write_text(SHARED, encoding="utf-8")
        (self.path / "campaigns" / "c1").mkdir(parents=True)
        (self.path / "campaigns" / "c2").mkdir(parents=True)

    def run(self, *args: str, codex_home: Path | None = None) -> tuple[int, dict]:
        env = {**os.environ, "HOME": str(self.home)}
        env.pop("CODEX_HOME", None)
        if codex_home is not None:
            env["CODEX_HOME"] = str(codex_home)
        proc = subprocess.run([sys.executable, "-B", str(SCRIPT), "--root", str(self.path), *args],
                              capture_output=True, text=True, env=env)
        return proc.returncode, json.loads(proc.stdout)

    def local(self, text: str) -> None:
        (self.path / "skill-activation.local.yaml").write_text(text, encoding="utf-8")

    def linked(self, name: str) -> list[bool]:
        return [(self.path / base / name).is_symlink() for base in ADAPTERS]

    def record(self, instance: str) -> dict:
        return json.loads((self.path / "campaigns" / instance / "activation.json").read_text(encoding="utf-8"))

    def active(self, *instances: str) -> None:
        (self.path / "campaigns" / "ACTIVE").write_text("".join(f"{i}\n" for i in instances), encoding="utf-8")


class SkillActivation(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Root(Path(self.tmp.name))

    def tearDown(self):
        self.tmp.cleanup()

    def test_sync_removes_lingering_optional_links_and_never_creates_them(self):
        for base in ADAPTERS:
            (self.root.path / base / "alpha").symlink_to("../../skills/alpha", target_is_directory=True)
            (self.root.path / base / "gamma").symlink_to("../../skills/gamma", target_is_directory=True)
        self.root.local("schema_version: 1\nskills:\n  alpha: on\n")
        code, out = self.root.run("check")
        self.assertEqual(code, 1)
        self.assertTrue(any("alpha" in p and "sync --apply" in p for p in out["problems"]))

        code, out = self.root.run("sync")
        self.assertEqual(code, 0, out)
        self.assertEqual(out["mode"], "dry-run")
        self.assertEqual(self.root.linked("alpha"), [True, True])

        code, out = self.root.run("sync", "--apply")
        self.assertEqual(code, 0, out)
        self.assertEqual(self.root.linked("alpha") + self.root.linked("gamma"), [False] * 4)
        self.assertEqual(self.root.linked("base"), [True, True], "base skills are never touched")
        self.assertEqual(self.root.run("check")[0], 0)

    def test_sync_leaves_foreign_files_and_fails(self):
        (self.root.path / ".claude/skills/alpha").write_text("not a link", encoding="utf-8")
        code, out = self.root.run("sync", "--apply")
        self.assertEqual(code, 1)
        self.assertTrue(any(".claude/skills/alpha" in e for e in out["errors"]))
        self.assertEqual((self.root.path / ".claude/skills/alpha").read_text(encoding="utf-8"), "not a link")

    def test_campaign_open_writes_manifest_without_global_symlinks_and_allows_parallel(self):
        code, out1 = self.root.run("campaign-open", "c1", "--skills", "alpha,beta", "--hitl", "h1")
        self.assertEqual(code, 0, out1)
        code, out2 = self.root.run("campaign-open", "c2", "--skills", "beta,gamma")
        self.assertEqual(code, 0, out2)

        for name in ("alpha", "beta", "gamma"):
            self.assertEqual(self.root.linked(name), [False, False], "optional skills must not create global links")
        self.assertFalse((self.root.path / "skill-activation.local.yaml").exists())

        rec1 = self.root.record("c1")
        self.assertEqual(rec1["mode"], "manifest")
        self.assertEqual((rec1["requested"], rec1["hitl"], rec1["enabled"]), (["alpha", "beta"], "h1", []))
        self.assertEqual(rec1["manifest"]["alpha"]["entrypoint"], str((self.root.path / "skills/alpha/SKILL.md").resolve()))
        self.assertEqual(rec1["manifest"]["alpha"]["description"], "Desc for alpha")
        self.assertIsNone(rec1["manifest"]["alpha"]["mcp_server"])
        self.assertEqual(rec1["manifest"]["beta"]["mcp_server"], "betasrv")
        self.assertIn("beta", out1["mcp_register"])

        self.root.active("c1", "c2")
        self.assertEqual(self.root.run("check")[0], 0)
        self.assertEqual(self.root.run("candidates")[1]["open_records"], ["c1", "c2"])
        self.assertEqual(self.root.run("campaign-open", "c1", "--skills", "alpha")[1]["refused"], "already-recorded")

    def test_campaign_open_none_creates_empty_manifest(self):
        code, out = self.root.run("campaign-open", "c1", "--skills", "none")
        self.assertEqual(code, 0, out)
        rec = self.root.record("c1")
        self.assertEqual((rec["mode"], rec["requested"], rec["manifest"]), ("manifest", [], {}))
        self.assertEqual(self.root.linked("alpha") + self.root.linked("beta"), [False] * 4)

    def test_parallel_pause_resume_and_close_independent(self):
        self.root.run("campaign-open", "c1", "--skills", "alpha")
        self.root.run("campaign-open", "c2", "--skills", "alpha,beta")
        self.root.active("c1", "c2")

        code, out = self.root.run("campaign-pause", "c1")
        self.assertEqual(code, 0, out)
        self.assertEqual(self.root.record("c1")["state"], "paused")
        self.assertEqual(self.root.record("c2")["state"], "open")
        self.root.active("c2")
        self.assertEqual(self.root.run("check")[0], 0)

        # Resume c1 while c2 is still open — allowed in parallel multi-campaign mode!
        code, out = self.root.run("campaign-resume", "c1")
        self.assertEqual(code, 0, out)
        self.assertEqual(self.root.record("c1")["state"], "open")
        self.root.active("c1", "c2")
        self.assertEqual(self.root.run("check")[0], 0)

        code, out = self.root.run("campaign-close", "c1")
        self.assertEqual(code, 0, out)
        self.assertEqual(self.root.record("c1")["state"], "closed")
        self.assertEqual(self.root.run("campaign-close", "c1")[1]["refused"], "already-closed")
        self.root.active("c2")
        self.assertEqual(self.root.run("check")[0], 0)

    def test_campaign_abort_removes_record(self):
        self.root.run("campaign-open", "c1", "--skills", "alpha")
        code, out = self.root.run("campaign-abort", "c1")
        self.assertEqual(code, 0, out)
        self.assertFalse((self.root.path / "campaigns/c1/activation.json").exists())

    def test_retroactive_record_writes_manifest_without_symlinks(self):
        code, out = self.root.run("campaign-record", "c1", "--skills", "gamma", "--retroactive")
        self.assertEqual(code, 0, out)
        rec = self.root.record("c1")
        self.assertEqual((rec["mode"], rec["requested"], rec["retroactive"]), ("manifest", ["gamma"], True))
        self.assertEqual(self.root.linked("gamma"), [False, False])
        self.assertFalse((self.root.path / "skill-activation.local.yaml").exists())

    def test_mcp_check_allows_union_of_active_campaigns_or_mcp_allow(self):
        claude = {"projects": {str(self.root.path.resolve()): {"mcpServers": {"betasrv": {}}}}}
        (self.root.home / ".claude.json").write_text(json.dumps(claude), encoding="utf-8")

        # Disallowed when no active campaign requests beta and mcp_allow is empty
        code, out = self.root.run("check")
        self.assertEqual(code, 1)
        self.assertTrue(any("claude mcp remove --scope local betasrv" in p for p in out["problems"]))

        # Allowed when at least one active open campaign requests beta
        self.root.run("campaign-open", "c1", "--skills", "alpha")
        self.root.run("campaign-open", "c2", "--skills", "beta")
        self.root.active("c1", "c2")
        code, out = self.root.run("check")
        self.assertEqual(code, 0, out)
        self.assertEqual(out["mcp_allowed"], ["beta"])

        # Closing c2 makes betasrv disallowed again
        self.root.run("campaign-close", "c2")
        self.root.active("c1")
        self.assertEqual(self.root.run("check")[0], 1)

        # Manual mcp_allow via enable --apply permits it without creating any symlink
        code, out = self.root.run("enable", "beta", "--apply")
        self.assertEqual(code, 0, out)
        self.assertEqual(self.root.linked("beta"), [False, False])
        self.assertIn("claude mcp add --scope local betasrv --", out["mcp_register"]["beta"]["claude"])
        self.assertIn("[mcp_servers.betasrv]", out["mcp_register"]["beta"]["codex"])
        self.assertEqual(out["mcp_register"]["beta"]["agy"], {
            "path": ".agents/mcp_config.json",
            "config": {"mcpServers": {"betasrv": {
                "command": str(self.root.path / "skills/beta/run"),
                "args": ["serve"],
                "cwd": str(self.root.path),
            }}},
        })
        self.assertEqual(self.root.run("check")[0], 0)

        code, out = self.root.run("disable", "beta", "--apply")
        self.assertEqual(code, 0, out)
        self.assertEqual(out["mcp_remove"], ["claude mcp remove --scope local betasrv"])
        self.assertEqual(self.root.run("check")[0], 1)

    def test_mcp_residue_in_codex_and_antigravity_configs(self):
        config_text = '[mcp_servers.betasrv]\ncommand = "x"\n'
        custom_dir = self.root.home / "custom codex"
        custom_dir.mkdir()
        (custom_dir / "config.toml").write_text(config_text, encoding="utf-8")
        code, out = self.root.run("check", codex_home=custom_dir)
        self.assertEqual(code, 1)
        self.assertIn("delete the [mcp_servers.betasrv] table from $CODEX_HOME/config.toml", out["problems"][0])

        agy_cfg = self.root.path / ".agents/mcp_config.json"
        agy_cfg.parent.mkdir(parents=True, exist_ok=True)
        agy_cfg.write_text(json.dumps({"mcpServers": {"betasrv": {"command": "x"}}}), encoding="utf-8")
        code, out = self.root.run("check")
        self.assertEqual(code, 1)
        self.assertTrue(any("remove mcpServers.betasrv from .agents/mcp_config.json" in p for p in out["problems"]))
        agy_cfg.unlink()

        empty_user = self.root.home / ".gemini/config/mcp_config.json"
        empty_user.parent.mkdir(parents=True)
        empty_user.touch()
        self.assertEqual(self.root.run("check")[0], 0)
        empty_user.write_text("{", encoding="utf-8")
        code, out = self.root.run("check")
        self.assertEqual(code, 1)
        self.assertTrue(any("cannot read ~/.gemini/config/mcp_config.json" in p for p in out["problems"]))

    def test_check_flags_open_or_paused_mismatch_against_multiline_active(self):
        self.root.run("campaign-open", "c1", "--skills", "alpha")
        self.root.run("campaign-open", "c2", "--skills", "gamma")
        self.root.active("c1")
        code, out = self.root.run("check")
        self.assertEqual(code, 1)
        self.assertTrue(any("campaign-close c2" in p for p in out["problems"]))

        self.root.run("campaign-pause", "c1")
        self.root.active("c1", "c2")
        code, out = self.root.run("check")
        self.assertEqual(code, 1)
        self.assertTrue(any("paused" in p and "c1" in p for p in out["problems"]))

        self.root.active("c2")
        self.assertEqual(self.root.run("check")[0], 0)

    def test_pause_and_resume_refuse_invalid_states(self):
        self.assertEqual(self.root.run("campaign-pause", "c1")[1]["refused"], "no-record")
        self.root.run("campaign-open", "c1", "--skills", "alpha")
        self.assertEqual(self.root.run("campaign-resume", "c1")[1]["refused"], "not-paused")
        self.root.run("campaign-pause", "c1")
        self.assertEqual(self.root.run("campaign-pause", "c1")[1]["refused"], "not-open")
        for command in ("campaign-close", "campaign-abort"):
            code, out = self.root.run(command, "c1")
            self.assertEqual((code, out["refused"]), (1, "paused"))
            self.assertIn("pm.py resume c1", out["hint"])

    def test_bad_knob_and_unknown_skill_exit_2(self):
        cases = [
            "schema_version: 1\nskills:\n  delta: on\n",
            "schema_version: 1\nskills:\n  alpha: maybe\n",
            "schema_version: 2\nskills: {}\n",
            "schema_version: 1\nmcp_allow: [delta]\n",
            "schema_version: 1\nskills:\n  alpha: on\nextra: 1\n",
            ": : :\n",
        ]
        for text in cases:
            with self.subTest(text=text):
                self.root.local(text)
                self.assertEqual(self.root.run("check")[0], 2)
        (self.root.path / "skill-activation.local.yaml").unlink()
        self.assertEqual(self.root.run("enable", "base")[0], 2)
        self.assertEqual(self.root.run("campaign-open", "c1", "--skills", "alpha,delta")[0], 2)
        (self.root.path / "skill-activation.yaml").write_text(
            "schema_version: 1\nskills: {alpha: off, beta: off, gamma: off}\n", encoding="utf-8")
        self.assertEqual(self.root.run("check")[0], 2)


if __name__ == "__main__":
    unittest.main()
