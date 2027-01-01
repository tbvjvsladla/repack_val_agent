"""Tests for check_skill.py on a small skill and a stand-in for the CLI."""

import os
import subprocess
import sys
import tempfile
import textwrap
import unittest
from pathlib import Path

CHECKER = Path(__file__).resolve().parent / "check_skill.py"

CLI = """\
#!{python}
import sys

PAGES = {{
    "": "Usage: rust-anything <COMMAND>\\n\\nCommands:\\n  fuzz  Run --fresh inputs\\n"
        "  app   Record\\n  size  Count\\n  help  Help\\n\\nOptions:\\n  -V, --version  Print",
    "fuzz": "Usage: rust-anything fuzz [OPTIONS] [CRATE_DIR]\\n\\nOptions:\\n"
            "      --keep[=<KEEP>]\\n          Append (see --other)\\n  -o, --out <OUT>  Write",
    "app": "Usage: rust-anything app <COMMAND>\\n\\nCommands:\\n  lift  Lift\\n",
    "app lift": "Usage: rust-anything app lift [REPO]\\n\\nOptions:\\n      --dry  Only say",
    "size": "Usage: rust-anything size [REPO]\\n       rust-anything size <COMMAND>\\n\\n"
            "Commands:\\n  allow  Allow\\n\\nOptions:\\n      --check  Say",
    "size allow": "Usage: rust-anything size allow <UNIT>",
}}
if sys.argv[1:] == ["--version"]:
    print("rust-anything 6.5.0")
else:
    print(PAGES[" ".join(sys.argv[1:-1])])
"""

FILES = {
    "SKILL.md": """\
        ---
        name: rust-repack
        metadata:
          version: "2.2.0"
        ---
        # Skill

        Uses rust-anything 6.5.0. See [notes](references/notes.md#한-번-더-1) and [below](#3c-what-it-sees).

        ## 3c. What `it` sees

        ```sh
        rust-anything fuzz <crate> --keep   # a comment with --nothing
        ```
        """,
    "references/notes.md": """\
        ## 한 번 더
        ## 한 번 더
        [up](../SKILL.md) [web](https://example.com/a#b)
        """,
    "references/adaptation.md": """\
        # History

        rust-repack 2.2.0 came from `rust-anything gone --old`.

        ## Changes (2027-01-01, 2.2.0)
        """,
    "agents/openai.yaml": """\
        interface:
          short_description: "rust-anything 6.5.0 (2.2.0)"
        """,
    "scripts/near.py": "",
}

# The line added to SKILL.md, and what the checker says of it.
PLANTED = {
    "[gone](references/gone.md)": "broken link references/gone.md",
    "[gone](#nowhere)": "no heading for the link #nowhere",
    "[gone](references/notes.md#한-번-더-2)": "no heading for the link references/notes.md#한-번-더-2",
    "Run `python3 <skill-dir>/scripts/far.py <crate>`.": "no such file <skill-dir>/scripts/far.py",
    "Run `rust-anything fuz <crate>`.": "no command `rust-anything fuz`",
    "Run `PATH=x rust-anything app drop`.": "no command `rust-anything app drop`",
    "Run `app drop`.": "no command `rust-anything app drop`",
    "Run `rust-anything fuzz --other`.": "`rust-anything fuzz` has no --other",
    "Run `fuzz --keep=all -x`.": "`rust-anything fuzz` has no -x",
    "Run `app lift --keep`.": "`rust-anything app lift` has no --keep",
    "Run `size allow --check`.": "`rust-anything size allow` has no --check",
    "Pass `--fresh`.": "no command of rust-anything has --fresh",
}

ACCEPTED = (
    "Run `python3 -B <skill-dir>/scripts/near.py <crate>` and `<skill-dir>/.tools/bin/rust-anything`.",
    "Run `rust-anything fuzz -o plan.md --keep=all -- npx jest --ci`.",
    "Run `rust-anything fuzz . --keep > out.json` and `cargo fmt --check`.",
    "Run `RUST_ANYTHING=<skill-dir>/.tools/bin/rust-anything python3 near.py --all`.",
    "Run `size <repo> --check`, `size . --check` and `app lift`, then `rust-anything app <command>`.",
    "Pass `--dry` or `--urls http://127.0.0.1`. The text --nothing is not code.",
    "The text `[x](gone.md)` is code.",
)


class CheckSkillTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.skill = Path(folder.name) / "skill"
        for name, text in FILES.items():
            self.write(name, textwrap.dedent(text))
        self.cli = Path(folder.name) / "rust-anything"
        self.cli.write_text(CLI.format(python=sys.executable), encoding="utf-8")
        self.cli.chmod(0o755)

    def write(self, name, text):
        file = self.skill / name
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(text, encoding="utf-8")

    def change(self, name, old, new):
        """Replace `old` in a file and return the text it had."""
        text = (self.skill / name).read_text(encoding="utf-8")
        self.assertIn(old, text)
        self.write(name, text.replace(old, new))
        return text

    def check(self, **env):
        command = [sys.executable, "-B", str(CHECKER), str(self.skill)]
        env = {**os.environ, "RUST_ANYTHING": str(self.cli), **env}
        return subprocess.run(command, capture_output=True, text=True, env=env, check=False)

    def assert_only(self, problem):
        done = self.check()
        self.assertEqual(done.stdout.split("\n")[:-1], [problem, "problems: 1"], done.stderr)
        self.assertEqual(done.returncode, 1)

    def assert_clean(self):
        done = self.check()
        self.assertEqual((done.stdout, done.returncode), ("problems: 0\n", 0), done.stderr)

    def test_a_consistent_skill_passes(self):
        self.assert_clean()

    def test_each_planted_problem_is_the_only_one_reported(self):
        original = (self.skill / "SKILL.md").read_text(encoding="utf-8")
        line = original.count("\n") + 1
        for text, problem in PLANTED.items():
            with self.subTest(text):
                self.write("SKILL.md", original + text + "\n")
                self.assert_only(f"SKILL.md:{line}: {problem}")

    def test_what_is_right_or_not_a_command_passes(self):
        self.change("SKILL.md", "# Skill\n", "# Skill\n" + "\n".join(ACCEPTED) + "\n")
        self.assert_clean()

    def test_a_command_in_a_fence_is_checked(self):
        self.change("SKILL.md", "--keep ", "--keep --nope ")
        self.assert_only("SKILL.md:13: `rust-anything fuzz` has no --nope")

    def test_a_problem_outside_skill_md_is_reported_with_its_file(self):
        self.write("tests/evaluation.md", "Run `rust-anything fuzz --nope`.\n")
        self.assert_only("tests/evaluation.md:1: `rust-anything fuzz` has no --nope")

    def test_versions_must_agree(self):
        adaptation, agent = "references/adaptation.md", "agents/openai.yaml"
        said = "SKILL.md is 2.2.0, which"
        for name, old, new, problem in (
            (adaptation, "rust-repack 2.2.0", "rust-repack 2.1.0", f"{said} the first line does not say"),
            (adaptation, "(2027-01-01, 2.2.0)", "", f"{said} a heading for its changes does not say"),
            (agent, "(2.2.0)", "(2.1.0)", f"{said} short_description does not say"),
            (agent, "6.5.0", "6.4.0", "names rust-anything 6.4.0, and the CLI is 6.5.0"),
        ):
            with self.subTest(problem):
                before = self.change(name, old, new)
                self.assert_only(f"{name}:1: {problem}")
                self.write(name, before)

    def test_a_check_that_cannot_run_is_not_a_pass(self):
        self.assertEqual(self.check(RUST_ANYTHING=str(self.skill / "gone")).returncode, 2)
        self.assertEqual(self.check(RUST_ANYTHING="").returncode, 2)
        self.assertEqual(self.check(RUST_ANYTHING="/bin/true").returncode, 2)
        (self.skill / "SKILL.md").unlink()
        self.assertEqual(self.check().returncode, 2)


if __name__ == "__main__":
    unittest.main()
