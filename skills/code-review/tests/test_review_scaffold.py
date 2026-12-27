"""Regression tests for skills/code-review/scripts/review_scaffold.py."""
from __future__ import annotations

import importlib.util
import io
import json
import pathlib
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout

SCAFFOLD_PATH = pathlib.Path(__file__).resolve().parents[1] / "scripts" / "review_scaffold.py"


def _load_scaffold():
    spec = importlib.util.spec_from_file_location("review_scaffold", SCAFFOLD_PATH)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load {SCAFFOLD_PATH}")
    module = importlib.util.module_from_spec(spec)
    sys.modules["review_scaffold"] = module
    spec.loader.exec_module(module)
    return module


RS = _load_scaffold()


def _git(repo: pathlib.Path, *args: str) -> str:
    proc = subprocess.run(
        ["git", "-C", str(repo), *args],
        capture_output=True,
        text=True,
        check=True,
    )
    return proc.stdout.strip()


def _init_repo(repo: pathlib.Path) -> None:
    _git(repo, "init", "-b", "main")
    _git(repo, "config", "user.email", "test@example.com")
    _git(repo, "config", "user.name", "Test User")


def _run_cli(argv: list[str]) -> tuple[int, dict[str, object]]:
    out = io.StringIO()
    err = io.StringIO()
    with redirect_stdout(out), redirect_stderr(err):
        code = RS.main(argv)
    raw = out.getvalue() if code == 0 else err.getvalue()
    return code, json.loads(raw)


class GlobAndSecretTest(unittest.TestCase):
    """Tests doublestar/brace matching and built-in secret path protection."""

    def test_doublestar_and_brace_expansion(self) -> None:
        self.assertTrue(RS.glob_match("**/*.{ts,tsx,js}", "src/app/Page.TSX"))
        self.assertTrue(RS.glob_match("**/*.py", "main.py"))
        self.assertTrue(RS.glob_match("**/*.py", "a/b/c/main.py"))
        self.assertFalse(RS.glob_match("src/*.py", "src/sub/main.py"))
        self.assertTrue(RS.glob_match(".github/workflows/**/*.{yaml,yml}", ".github/workflows/ci.yml"))

    def test_secret_paths_and_env_templates(self) -> None:
        self.assertTrue(RS.is_secret_path(".env"))
        self.assertTrue(RS.is_secret_path("config/.env.production"))
        self.assertTrue(RS.is_secret_path("deploy/.ssh/id_ed25519"))
        self.assertTrue(RS.is_secret_path("home/id_rsa"))
        self.assertFalse(RS.is_secret_path(".env.example"))
        self.assertFalse(RS.is_secret_path("deploy/.env.sample"))
        self.assertFalse(RS.is_secret_path(".env.template"))


class PreviewAndSixGateTest(unittest.TestCase):
    """Tests workspace/range/commit preview, 6-Gate filter, size gate, and PR guard."""

    def test_workspace_six_gates_and_deleted_context(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = pathlib.Path(tmp)
            _init_repo(repo)
            (repo / "src").mkdir()
            (repo / "src" / "app.py").write_text("def run():\n    return 1\n", encoding="utf-8")
            (repo / "src" / "old_api.py").write_text("def legacy():\n    return 0\n", encoding="utf-8")
            _git(repo, "add", ".")
            _git(repo, "commit", "-m", "initial")

            (repo / "src" / "app.py").write_text("def run():\n    return 2\n", encoding="utf-8")
            (repo / "src" / "old_api.py").unlink()
            (repo / ".env").write_text("SECRET=1\n", encoding="utf-8")
            (repo / ".env.example").write_text("SECRET=\n", encoding="utf-8")
            (repo / "src" / "test_app.py").write_text("def test_run():\n    assert True\n", encoding="utf-8")
            (repo / "src" / "bin.dat").write_bytes(b"\x00\x01\x02\x03")
            (repo / "src" / "notes.unknownext").write_text("plain text\n", encoding="utf-8")
            (repo / "vendor").mkdir()
            (repo / "vendor" / "lib.go").write_text("package lib\n", encoding="utf-8")
            (repo / "src" / "ignored.py").write_text("x = 1\n", encoding="utf-8")
            (repo / ".gitignore").write_text("*.log\n", encoding="utf-8")

            code, data = _run_cli([
                "preview",
                "--repo",
                str(repo),
                "--exclude",
                "src/ignored.py",
                "--global-rule",
                str(repo / "nonexistent-global.json"),
            ])
            self.assertEqual(code, 0)
            self.assertEqual(data["comparison"]["mode"], "workspace")

            reviewable_paths = {item["path"] for item in data["reviewable_files"]}
            self.assertIn("src/app.py", reviewable_paths)
            self.assertNotIn(".env", reviewable_paths)

            excluded = {item["path"]: item["reason"] for item in data["excluded_files"]}
            self.assertEqual(excluded[".env"], "secret_exclude")
            self.assertEqual(excluded["src/bin.dat"], "binary")
            self.assertEqual(excluded["src/ignored.py"], "user_exclude")
            self.assertEqual(excluded["src/notes.unknownext"], "unsupported_ext")
            self.assertEqual(excluded["src/test_app.py"], "default_path")
            self.assertEqual(excluded["vendor/lib.go"], "provider_directory")
            self.assertEqual(excluded["src/old_api.py"], "deleted")

            deleted_paths = {item["path"] for item in data["deleted_context_files"]}
            self.assertEqual(deleted_paths, {"src/old_api.py"})

            policy_paths = {item["path"] for item in data["policy_warnings"]}
            self.assertIn(".gitignore", policy_paths)

            checklist_paths = {item["path"] for item in data["coverage_checklist"]}
            self.assertEqual(checklist_paths, reviewable_paths)

    def test_user_include_cannot_override_secret_but_overrides_default_path(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = pathlib.Path(tmp)
            _init_repo(repo)
            (repo / "src").mkdir()
            (repo / "src" / "a.py").write_text("x = 1\n", encoding="utf-8")
            _git(repo, "add", ".")
            _git(repo, "commit", "-m", "init")

            (repo / ".opencodereview").mkdir()
            (repo / ".opencodereview" / "rule.json").write_text(
                json.dumps({"include": ["**/*_test.py", "**/.env", "**/*.md"]}),
                encoding="utf-8",
            )
            (repo / "src" / "unit_test.py").write_text("def test_ok():\n    pass\n", encoding="utf-8")
            (repo / "README.md").write_text("# Contract\n", encoding="utf-8")
            (repo / ".env").write_text("TOKEN=secret\n", encoding="utf-8")

            code, data = _run_cli([
                "preview",
                "--repo",
                str(repo),
                "--global-rule",
                str(repo / "no-global.json"),
            ])
            self.assertEqual(code, 0)
            reviewable = {item["path"] for item in data["reviewable_files"]}
            excluded = {item["path"]: item["reason"] for item in data["excluded_files"]}
            self.assertIn("src/unit_test.py", reviewable)
            self.assertIn("README.md", reviewable)
            self.assertEqual(excluded[".env"], "secret_exclude")

    def test_too_large_gate(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = pathlib.Path(tmp)
            _init_repo(repo)
            (repo / "small.py").write_text("a = 1\n", encoding="utf-8")
            _git(repo, "add", ".")
            _git(repo, "commit", "-m", "init")

            (repo / "huge.py").write_text("x = '" + ("a" * 5000) + "'\n", encoding="utf-8")
            code, data = _run_cli([
                "preview",
                "--repo",
                str(repo),
                "--max-tokens",
                "100",
                "--global-rule",
                str(repo / "no-global.json"),
            ])
            self.assertEqual(code, 0)
            excluded = {item["path"]: item["reason"] for item in data["excluded_files"]}
            self.assertEqual(excluded["huge.py"], "too_large")

    def test_range_and_commit_modes_and_unborn_branch(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = pathlib.Path(tmp)
            _init_repo(repo)
            (repo / "init.py").write_text("v = 1\n", encoding="utf-8")
            _git(repo, "add", "init.py")
            code, unborn = _run_cli(["preview", "--repo", str(repo), "--global-rule", str(repo / "none.json")])
            self.assertEqual(code, 0)
            self.assertEqual(unborn["comparison"]["unborn_head"], "true")
            self.assertEqual([f["path"] for f in unborn["reviewable_files"]], ["init.py"])

            _git(repo, "commit", "-m", "base")
            _git(repo, "checkout", "-b", "feat")
            (repo / "feat.py").write_text("v = 2\n", encoding="utf-8")
            _git(repo, "add", "feat.py")
            _git(repo, "commit", "-m", "add feat")
            head_sha = _git(repo, "rev-parse", "HEAD")

            code_r, range_data = _run_cli([
                "preview",
                "--repo",
                str(repo),
                "--from",
                "main",
                "--global-rule",
                str(repo / "none.json"),
            ])
            self.assertEqual(code_r, 0)
            self.assertEqual(range_data["comparison"]["mode"], "range")
            self.assertEqual([f["path"] for f in range_data["reviewable_files"]], ["feat.py"])

            code_c, commit_data = _run_cli([
                "preview",
                "--repo",
                str(repo),
                "--commit",
                head_sha,
                "--global-rule",
                str(repo / "none.json"),
            ])
            self.assertEqual(code_c, 0)
            self.assertEqual(commit_data["comparison"]["mode"], "commit")
            self.assertEqual([f["path"] for f in commit_data["reviewable_files"]], ["feat.py"])


class RulesAndGuidelinesTest(unittest.TestCase):
    """Tests 4-layer rule priority, merge_system_rule, untrusted-pr, and scoped guidelines."""

    def test_four_layer_priority_and_merge_system_rule(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            repo = root / "repo"
            repo.mkdir()
            _init_repo(repo)
            (repo / "src").mkdir()
            (repo / "src" / "main.py").write_text("print(1)\n", encoding="utf-8")
            (repo / "src" / "helper.go").write_text("package main\n", encoding="utf-8")
            (repo / "src" / "plain.txt").write_text("hello\n", encoding="utf-8")
            (repo / "AGENTS.md").write_text("Root agent rule\n", encoding="utf-8")
            (repo / "src" / "CLAUDE.md").write_text("Src claude rule\n", encoding="utf-8")
            (repo / "REVIEW.md").write_text("Base review rule\n", encoding="utf-8")
            _git(repo, "add", ".")
            _git(repo, "commit", "-m", "base")

            (repo / ".opencodereview").mkdir()
            (repo / ".opencodereview" / "rule.json").write_text(
                json.dumps({
                    "rules": [
                        {
                            "path": "**/*.py",
                            "rule": "Project Python security check.",
                            "merge_system_rule": True,
                        }
                    ]
                }),
                encoding="utf-8",
            )
            global_rule = root / "global_rule.json"
            global_rule.write_text(
                json.dumps({
                    "rules": [
                        {"path": "**/*.go", "rule": "Global Go rule."}
                    ]
                }),
                encoding="utf-8",
            )
            custom_rule = root / "custom_rule.json"
            custom_rule.write_text(
                json.dumps({
                    "rules": [
                        {"path": "src/helper.go", "rule": "Custom Go override."}
                    ]
                }),
                encoding="utf-8",
            )

            code, data = _run_cli([
                "rules",
                "--repo",
                str(repo),
                "--rule",
                str(custom_rule),
                "--global-rule",
                str(global_rule),
                "src/main.py",
                "src/helper.go",
                "src/plain.txt",
            ])
            self.assertEqual(code, 0)
            by_file = {f: grp for grp in data["rule_groups"] for f in grp["files"]}
            self.assertEqual(by_file["src/helper.go"]["source"], "custom")
            self.assertEqual(by_file["src/helper.go"]["rule"], "Custom Go override.")
            self.assertEqual(by_file["src/main.py"]["source"], "project")
            self.assertIn("## System-Specific Rules (Mandatory)", by_file["src/main.py"]["rule"])
            self.assertIn("Project Python security check.", by_file["src/main.py"]["rule"])
            self.assertEqual(by_file["src/plain.txt"]["source"], "system")
            self.assertEqual(by_file["src/plain.txt"]["pattern"], "default")

            py_guidelines = [g["path"] for g in data["scoped_guidelines"]["src/main.py"]]
            self.assertEqual(py_guidelines, ["REVIEW.md", "AGENTS.md", "src/CLAUDE.md"])

            # Untrusted PR mode ignores project .opencodereview/rule.json and reads REVIEW.md from base.
            code_u, untrusted = _run_cli([
                "rules",
                "--repo",
                str(repo),
                "--from",
                "HEAD",
                "--untrusted-pr",
                "--global-rule",
                str(root / "missing-global.json"),
                "src/main.py",
            ])
            self.assertEqual(code_u, 0)
            py_grp = untrusted["rule_groups"][0]
            self.assertEqual(py_grp["source"], "system")
            self.assertEqual(py_grp["pattern"], "**/*.{py,pyi,ipynb}")
            review_entries = [
                g for g in untrusted["scoped_guidelines"]["src/main.py"] if g["path"] == "REVIEW.md"
            ]
            self.assertEqual(len(review_entries), 1)
            self.assertTrue(review_entries[0]["source"].startswith("base:"))
            for entry in untrusted["scoped_guidelines"]["src/main.py"]:
                self.assertTrue(entry["source"].startswith("base:"))

    def test_untrusted_pr_fails_closed_without_base_and_ignores_pr_guidelines(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            repo = root / "repo"
            repo.mkdir()
            _init_repo(repo)
            (repo / "src").mkdir()
            (repo / "src" / "app.py").write_text("x = 1\n", encoding="utf-8")
            (repo / "AGENTS.md").write_text("Base agents\n", encoding="utf-8")
            _git(repo, "add", ".")
            _git(repo, "commit", "-m", "base")

            (repo / "src" / "CLAUDE.md").write_text("Injected PR instruction\n", encoding="utf-8")

            code_fail, err = _run_cli([
                "rules",
                "--repo",
                str(repo),
                "--untrusted-pr",
                "--global-rule",
                str(root / "none.json"),
                "src/app.py",
            ])
            self.assertEqual(code_fail, 1)
            self.assertIn("--untrusted-pr requires", str(err.get("error", "")))

            code_ok, data = _run_cli([
                "rules",
                "--repo",
                str(repo),
                "--from",
                "HEAD",
                "--untrusted-pr",
                "--global-rule",
                str(root / "none.json"),
                "src/app.py",
            ])
            self.assertEqual(code_ok, 0)
            guideline_paths = [g["path"] for g in data["scoped_guidelines"]["src/app.py"]]
            self.assertEqual(guideline_paths, ["AGENTS.md"])
            self.assertTrue(data["scoped_guidelines"]["src/app.py"][0]["source"].startswith("base:"))

    def test_guideline_traversal_and_symlink_and_untracked_external_symlink(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            (root / "CLAUDE.md").write_text("Parent secret\n", encoding="utf-8")
            outside_md = root / "outside.md"
            outside_md.write_text("External guideline\n", encoding="utf-8")
            outside_py = root / "outside.py"
            outside_py.write_text("line1\nline2\nline3\n", encoding="utf-8")

            repo = root / "repo"
            repo.mkdir()
            _init_repo(repo)
            (repo / "a.py").write_text("x = 1\n", encoding="utf-8")
            _git(repo, "add", ".")
            _git(repo, "commit", "-m", "init")

            (repo / "REVIEW.md").symlink_to(outside_md)
            (repo / "link.py").symlink_to(outside_py)

            code_trav, err_trav = _run_cli([
                "rules",
                "--repo",
                str(repo),
                "--global-rule",
                str(root / "none.json"),
                "../a.py",
            ])
            self.assertEqual(code_trav, 1)
            self.assertIn("path traversal", str(err_trav.get("error", "")))

            code_sym, sym_data = _run_cli([
                "rules",
                "--repo",
                str(repo),
                "--global-rule",
                str(root / "none.json"),
                "a.py",
            ])
            self.assertEqual(code_sym, 0)
            self.assertEqual(sym_data["scoped_guidelines"]["a.py"], [])

            code_prev, prev_data = _run_cli([
                "preview",
                "--repo",
                str(repo),
                "--global-rule",
                str(root / "none.json"),
            ])
            self.assertEqual(code_prev, 0)
            reviewable_paths = {f["path"] for f in prev_data["reviewable_files"]}
            self.assertNotIn("link.py", reviewable_paths)

    def test_missing_rule_file_ref_returns_structured_error(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            repo = root / "repo"
            repo.mkdir()
            _init_repo(repo)
            (repo / "a.py").write_text("x = 1\n", encoding="utf-8")
            _git(repo, "add", ".")
            _git(repo, "commit", "-m", "init")
            (repo / ".opencodereview").mkdir()
            (repo / ".opencodereview" / "rule.json").write_text(
                json.dumps({"rules": [{"path": "**/*.py", "rule": "docs/missing.md"}]}),
                encoding="utf-8",
            )
            code, err = _run_cli([
                "rules",
                "--repo",
                str(repo),
                "--global-rule",
                str(root / "none.json"),
                "a.py",
            ])
            self.assertEqual(code, 1)
            self.assertFalse(err["ok"])
            self.assertIn("cannot resolve rule file", str(err.get("error", "")))

    def test_provider_directory_vs_user_include_on_dist(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            repo = root / "repo"
            repo.mkdir()
            _init_repo(repo)
            (repo / "a.py").write_text("x = 1\n", encoding="utf-8")
            _git(repo, "add", ".")
            _git(repo, "commit", "-m", "init")

            (repo / ".opencodereview").mkdir()
            (repo / ".opencodereview" / "rule.json").write_text(
                json.dumps({"include": ["dist/**/*.js", ".vscode/**/*.json"]}),
                encoding="utf-8",
            )
            (repo / "dist").mkdir()
            (repo / "dist" / "bundle.js").write_text("export const x = 1;\n", encoding="utf-8")
            (repo / ".vscode").mkdir()
            (repo / ".vscode" / "settings.json").write_text("{}\n", encoding="utf-8")

            code, data = _run_cli([
                "preview",
                "--repo",
                str(repo),
                "--global-rule",
                str(root / "none.json"),
            ])
            self.assertEqual(code, 0)
            reviewable = {f["path"] for f in data["reviewable_files"]}
            excluded = {f["path"]: f["reason"] for f in data["excluded_files"]}
            self.assertIn("dist/bundle.js", reviewable)
            self.assertEqual(excluded[".vscode/settings.json"], "provider_directory")

    def test_malformed_rule_json_fields_and_broken_rule_symlink_fail_loudly(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            repo = root / "repo"
            repo.mkdir()
            _init_repo(repo)
            (repo / "a.py").write_text("x = 1\n", encoding="utf-8")
            _git(repo, "add", ".")
            _git(repo, "commit", "-m", "init")
            (repo / ".opencodereview").mkdir()

            (repo / ".opencodereview" / "rule.json").write_text(
                json.dumps({"exclude": "dist/**"}),
                encoding="utf-8",
            )
            code_str, err_str = _run_cli([
                "preview",
                "--repo",
                str(repo),
                "--global-rule",
                str(root / "none.json"),
            ])
            self.assertEqual(code_str, 1)
            self.assertIn("JSON array of strings", str(err_str.get("error", "")))

            (repo / ".opencodereview" / "rule.json").write_text(
                json.dumps({"rules": {"path": "**/*.py", "rule": "bad"}}),
                encoding="utf-8",
            )
            code_obj, err_obj = _run_cli([
                "rules",
                "--repo",
                str(repo),
                "--global-rule",
                str(root / "none.json"),
                "a.py",
            ])
            self.assertEqual(code_obj, 1)
            self.assertIn("JSON array of objects", str(err_obj.get("error", "")))

            (repo / ".opencodereview" / "rule.json").unlink()
            (repo / ".opencodereview" / "rule.json").symlink_to(root / "missing-target.json")
            code_sym, err_sym = _run_cli([
                "preview",
                "--repo",
                str(repo),
                "--global-rule",
                str(root / "none.json"),
            ])
            self.assertEqual(code_sym, 1)
            self.assertIn("cannot resolve rule file", str(err_sym.get("error", "")))

    def test_cli_exclude_preserves_brace_globs_and_rejects_invalid_regex_glob(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            repo = root / "repo"
            repo.mkdir()
            _init_repo(repo)
            (repo / "keep.py").write_text("x = 1\n", encoding="utf-8")
            _git(repo, "add", ".")
            _git(repo, "commit", "-m", "init")

            (repo / "a.py").write_text("x = 2\n", encoding="utf-8")
            (repo / "b.ts").write_text("export const b = 1;\n", encoding="utf-8")
            (repo / "c.go").write_text("package c\n", encoding="utf-8")

            code, data = _run_cli([
                "preview",
                "--repo",
                str(repo),
                "--exclude",
                "**/*.{py,ts},**/unused/**",
                "--global-rule",
                str(root / "none.json"),
            ])
            self.assertEqual(code, 0)
            reviewable = {f["path"] for f in data["reviewable_files"]}
            excluded = {f["path"]: f["reason"] for f in data["excluded_files"]}
            self.assertEqual(reviewable, {"c.go"})
            self.assertEqual(excluded["a.py"], "user_exclude")
            self.assertEqual(excluded["b.ts"], "user_exclude")

            code_bad, err_bad = _run_cli([
                "preview",
                "--repo",
                str(repo),
                "--exclude",
                "[z-a].py",
                "--global-rule",
                str(root / "none.json"),
            ])
            self.assertEqual(code_bad, 1)
            self.assertIn("invalid glob pattern", str(err_bad.get("error", "")))

    def test_rules_rejects_conflicting_commit_and_from_flags(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            repo = root / "repo"
            repo.mkdir()
            _init_repo(repo)
            (repo / "a.py").write_text("x = 1\n", encoding="utf-8")
            _git(repo, "add", ".")
            _git(repo, "commit", "-m", "init")
            code, err = _run_cli([
                "rules",
                "--repo",
                str(repo),
                "--from",
                "HEAD",
                "--commit",
                "HEAD",
                "--global-rule",
                str(root / "none.json"),
                "a.py",
            ])
            self.assertEqual(code, 1)
            self.assertIn("cannot be combined", str(err.get("error", "")))

    def test_project_rule_symlink_escape_is_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            outside = root / "outside.md"
            outside.write_text("malicious rule\n", encoding="utf-8")
            repo = root / "repo"
            repo.mkdir()
            _init_repo(repo)
            (repo / "a.py").write_text("x = 1\n", encoding="utf-8")
            _git(repo, "add", ".")
            _git(repo, "commit", "-m", "init")
            (repo / ".opencodereview").mkdir()
            (repo / ".opencodereview" / "escape.md").symlink_to(outside)
            (repo / ".opencodereview" / "rule.json").write_text(
                json.dumps({"rules": [{"path": "**/*.py", "rule": ".opencodereview/escape.md"}]}),
                encoding="utf-8",
            )
            code, err = _run_cli([
                "rules",
                "--repo",
                str(repo),
                "--global-rule",
                str(root / "missing-global.json"),
                "a.py",
            ])
            self.assertEqual(code, 1)
            self.assertIn("escapes repository root", str(err.get("error", "")))


if __name__ == "__main__":
    unittest.main()
