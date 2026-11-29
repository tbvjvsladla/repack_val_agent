"""Tests for check_no_approval_prompts.py on planted copies of the skill."""

import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

TESTS_DIR = Path(__file__).resolve().parent
SKILL_DIR = TESTS_DIR.parent
CHECKER = TESTS_DIR / "check_no_approval_prompts.py"

sys.path.insert(0, str(TESTS_DIR))
import check_no_approval_prompts as checker  # noqa: E402

PLANTED = {
    "ask the user": "If the scope is unclear, ask the user which files to port.",
    "ask them": "Show the remaining mismatches and ask them what to do.",
    "ask for their": "Ask for their go-ahead before enabling the unit.",
    "wait for the user": "Wait for the user to answer before the next unit.",
    "user's approval": "Enabling needs the user's approval.",
    "get approval": "Get approval before you bridge the first unit.",
    "confirm with the user": "Confirm with the user before deleting the original.",
    "사용자에게 묻기": "범위가 모호하면 사용자에게 묻는다.",
    "승인 받기": "enable 전에 승인을 받는다.",
    "사용자의 답 기다리기": "다음 단위는 사용자의 답을 기다린다.",
}

NOT_HITS = (
    "Never ask the user anything.",
    "Do not ask them; return INCOMPLETE.",
    "Do not wait for the user.",
    "Don't wait for approval.",
    "You never get approval here: the input carries it.",
    "Build the crate and wait for it to finish.",
    "범위가 모호해도 사용자에게 묻지 않는다.",
    "사용자에게 물어보지 않고 입력을 따른다.",
    "사용자에게 확인하지 않는다.",
    "enable 전에 승인을 받지 않는다. 입력의 허용을 따른다.",
    "사용자의 답을 기다리지 않는다.",
    "gate 결과를 확인한다.",
)


class CheckerTest(unittest.TestCase):
    def setUp(self):
        self.copy = self.fresh_copy()

    def fresh_copy(self):
        """Copy SKILL.md and references/ into a new temp folder and return the copy."""
        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp)
        copy = tmp / "rust-repack"
        copy.mkdir()
        shutil.copy2(SKILL_DIR / "SKILL.md", copy / "SKILL.md")
        shutil.copytree(SKILL_DIR / "references", copy / "references")
        return copy

    def run_checker(self, skill_dir):
        return subprocess.run(
            [sys.executable, "-B", str(CHECKER), str(skill_dir)],
            capture_output=True, text=True, check=False,
        )

    def append(self, relative, text):
        path = self.copy / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("a", encoding="utf-8") as handle:
            handle.write("\n" + text + "\n")
        return path

    def test_canonical_skill_is_clean(self):
        self.assertEqual(checker.scan(SKILL_DIR), [])

    def test_clean_copy_exits_zero(self):
        result = self.run_checker(self.copy)
        self.assertEqual(result.returncode, 0, result.stdout)
        self.assertIn("hits: 0", result.stdout)

    def test_each_family_is_caught_in_skill_md(self):
        self.assertEqual(set(PLANTED), {family for family, _ in checker.FAMILIES})
        for family, sentence in PLANTED.items():
            with self.subTest(family=family):
                self.copy = self.fresh_copy()
                self.append("SKILL.md", sentence)
                families = {hit.family for hit in checker.scan(self.copy)}
                self.assertIn(family, families)
                self.assertEqual(self.run_checker(self.copy).returncode, 1)

    def test_each_family_is_caught_in_nested_reference(self):
        for family, sentence in PLANTED.items():
            with self.subTest(family=family):
                self.copy = self.fresh_copy()
                self.append("references/languages/new.md", sentence)
                hits = [hit for hit in checker.scan(self.copy) if hit.family == family]
                self.assertTrue(hits)
                self.assertTrue(all(hit.path.name == "new.md" for hit in hits))

    def test_negated_and_technical_forms_are_not_hits(self):
        self.append("SKILL.md", "\n".join(NOT_HITS))
        self.append("references/whole-app.md", "\n".join(NOT_HITS))
        self.assertEqual(checker.scan(self.copy), [])
        self.assertEqual(self.run_checker(self.copy).returncode, 0)

    def test_hit_names_file_and_line(self):
        path = self.copy / "references" / "x.md"
        path.write_text("# x\n\nfine\nPlease ask the user first.\n", encoding="utf-8")
        result = self.run_checker(self.copy)
        self.assertEqual(result.returncode, 1)
        self.assertIn(f"{path}:4: [ask the user] Please ask the user first.", result.stdout)
        self.assertIn("hits: 1", result.stdout)

    def test_phrase_wrapped_across_lines_is_caught(self):
        path = self.copy / "references" / "wrap.md"
        path.write_text("one\nthen ask\n  the user which end state to use\n", encoding="utf-8")
        hits = checker.scan(self.copy)
        self.assertEqual([(hit.path, hit.line, hit.family) for hit in hits],
                         [(path, 2, "ask the user")])

    def test_missing_skill_md_exits_two(self):
        (self.copy / "SKILL.md").unlink()
        result = self.run_checker(self.copy)
        self.assertEqual(result.returncode, 2)


if __name__ == "__main__":
    unittest.main()
