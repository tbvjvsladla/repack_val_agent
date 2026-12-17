#!/usr/bin/env python3
"""Unit tests for scripts/git_publish.py."""

from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parent / "git_publish.py"


def run_cli(*args: str, env: dict[str, str] | None = None) -> tuple[int, dict]:
    proc_env = os.environ.copy()
    proc_env.pop("SKILL_PAT_TOKEN", None)
    if env:
        proc_env.update(env)
    res = subprocess.run(
        [sys.executable, "-B", str(SCRIPT), *args],
        capture_output=True,
        text=True,
        env=proc_env,
        check=False,
    )
    return res.returncode, json.loads(res.stdout)


def init_bare_and_clone(base: Path) -> tuple[Path, Path]:
    bare = base / "remote.git"
    work = base / "work"
    subprocess.run(["git", "init", "--bare", str(bare)], check=True, capture_output=True)
    subprocess.run(["git", "init", "-b", "main", str(work)], check=True, capture_output=True)
    subprocess.run(["git", "-C", str(work), "config", "user.email", "test@example.com"], check=True)
    subprocess.run(["git", "-C", str(work), "config", "user.name", "Test User"], check=True)
    subprocess.run(["git", "-C", str(work), "remote", "add", "origin", str(bare)], check=True)
    (work / "README.md").write_text("hello\n", encoding="utf-8")
    subprocess.run(["git", "-C", str(work), "add", "README.md"], check=True)
    subprocess.run(["git", "-C", str(work), "commit", "-m", "init"], check=True, capture_output=True)
    return bare, work


class GitPublishTests(unittest.TestCase):
    def test_check_https_requires_token_and_never_leaks_secret(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            base = Path(td)
            _, work = init_bare_and_clone(base)
            subprocess.run(
                ["git", "-C", str(work), "remote", "set-url", "origin", "https://github.com/org/repo.git"],
                check=True,
            )
            missing_env = base / "missing.env"
            rc, out = run_cli("check", "--repo", str(work), "--env-file", str(missing_env))
            self.assertEqual(rc, 1)
            self.assertFalse(out["ok"])
            self.assertTrue(out["token_required"])
            self.assertFalse(out["token_found"])

            dotenv = base / ".env"
            secret = "ghp_SUPER_SECRET_TEST_TOKEN_999"
            dotenv.write_text(f'# comment\nSKILL_PAT_TOKEN="{secret}"\n', encoding="utf-8")
            rc2, out2 = run_cli("check", "--repo", str(work), "--env-file", str(dotenv))
            self.assertEqual(rc2, 0)
            self.assertTrue(out2["ok"])
            self.assertTrue(out2["token_found"])
            self.assertNotIn(secret, json.dumps(out2))

            # Process env takes precedence over .env file
            rc3, out3 = run_cli(
                "check",
                "--repo",
                str(work),
                "--env-file",
                str(dotenv),
                env={"SKILL_PAT_TOKEN": "ghp_PROC_ENV_TOKEN"},
            )
            self.assertEqual(rc3, 0)
            self.assertEqual(out3["token_source"], "env:SKILL_PAT_TOKEN")
            self.assertNotIn("ghp_PROC_ENV_TOKEN", json.dumps(out3))

    def test_dry_run_then_apply_commit_and_push_to_bare_remote(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            base = Path(td)
            bare, work = init_bare_and_clone(base)
            (work / "notes.txt").write_text("updated\n", encoding="utf-8")

            rc_dry, dry = run_cli(
                "push",
                "--repo",
                str(work),
                "--commit-message",
                "Add notes",
                "--env-file",
                str(base / "none.env"),
            )
            self.assertEqual(rc_dry, 0)
            self.assertFalse(dry["applied"])
            self.assertTrue(dry["will_commit"])
            self.assertEqual(dry["dirty_count"], 1)

            # Bare remote should still have no main ref after dry-run
            refs_before = subprocess.run(
                ["git", "--git-dir", str(bare), "show-ref"],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(refs_before.stdout.strip(), "")

            rc_apply, applied = run_cli(
                "push",
                "--repo",
                str(work),
                "--commit-message",
                "Add notes",
                "--apply",
                "--env-file",
                str(base / "none.env"),
            )
            self.assertEqual(rc_apply, 0)
            self.assertTrue(applied["ok"])
            self.assertTrue(applied["applied"])
            self.assertIsNotNone(applied["commit"])

            refs_after = subprocess.run(
                ["git", "--git-dir", str(bare), "show-ref"],
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertIn("refs/heads/main", refs_after.stdout)

    def test_detached_head_refused(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            base = Path(td)
            _, work = init_bare_and_clone(base)
            subprocess.run(["git", "-C", str(work), "checkout", "--detach", "HEAD"], check=True, capture_output=True)
            rc, out = run_cli("push", "--repo", str(work), "--env-file", str(base / "none.env"))
            self.assertEqual(rc, 1)
            self.assertFalse(out["ok"])


if __name__ == "__main__":
    unittest.main()
