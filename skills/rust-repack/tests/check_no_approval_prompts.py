#!/usr/bin/env python3
"""Find sentences in a skill's instructions that ask a person for approval or wait for one.

Usage: python3 check_no_approval_prompts.py <skill-dir>

Scans <skill-dir>/SKILL.md and every file under <skill-dir>/references/. Prints each hit as
`<path>:<line>: [<family>] <line text>`, then the number of hits. Exit 0 only when there is no
hit, 1 when there is one or more, 2 when <skill-dir> has no SKILL.md.

Only the forms that put a person in the loop are patterns. The agent's own checks and
technical waits ("gate 결과를 확인한다", "wait for it") do not match. A negated form states
the rule against asking ("never ask the user", "묻지 않는다"); the patterns leave it out
instead of keeping an allow list. Whitespace runs, line breaks included, count as one space,
so a phrase wrapped across lines is still found.
"""

import re
import sys
from pathlib import Path
from typing import NamedTuple

_EN_NOT = r"(?<!never )(?<!not )(?<!n't )(?<!no )"
_KO_NOT = r"(?!\w{0,3}지 ?(?:않|말|마))"

FAMILIES = (
    ("ask the user", re.compile(_EN_NOT + r"\bask the user\b", re.IGNORECASE)),
    ("ask them", re.compile(_EN_NOT + r"\bask them\b", re.IGNORECASE)),
    ("ask for their", re.compile(_EN_NOT + r"\bask for (?:their|the user's)", re.IGNORECASE)),
    (
        "wait for the user",
        re.compile(_EN_NOT + r"\bwait for (?:the user|their|approval|a go-ahead)", re.IGNORECASE),
    ),
    ("user's approval", re.compile(_EN_NOT + r"\buser's (?:approval|yes|go-ahead)", re.IGNORECASE)),
    ("get approval", re.compile(_EN_NOT + r"\bget (?:approval|a go-ahead)", re.IGNORECASE)),
    ("confirm with the user", re.compile(_EN_NOT + r"\bconfirm with the user\b", re.IGNORECASE)),
    ("사용자에게 묻기", re.compile(r"사용자에게 (?:묻|물어|확인)" + _KO_NOT)),
    ("승인 받기", re.compile(r"(?:승인을|허락을|동의를) (?:받|구하|기다리)" + _KO_NOT)),
    ("사용자의 답 기다리기", re.compile(r"사용자의 (?:답|승인|확인)을 기다" + _KO_NOT)),
)


class Hit(NamedTuple):
    path: Path
    line: int
    family: str
    text: str


def instruction_files(skill_dir: Path) -> list[Path]:
    files = [skill_dir / "SKILL.md"]
    references = skill_dir / "references"
    if references.is_dir():
        files += sorted(p for p in references.rglob("*") if p.is_file())
    return files


def collapse_whitespace(text: str) -> tuple[str, list[int]]:
    """Return the text with each whitespace run as one space, and each character's offset."""
    chars: list[str] = []
    offsets: list[int] = []
    for offset, char in enumerate(text):
        if char.isspace():
            if chars and chars[-1] == " ":
                continue
            char = " "
        chars.append(char)
        offsets.append(offset)
    return "".join(chars), offsets


def scan_text(path: Path, text: str) -> list[Hit]:
    flat, offsets = collapse_whitespace(text)
    lines = text.splitlines()
    hits = []
    for family, pattern in FAMILIES:
        for match in pattern.finditer(flat):
            start = offsets[match.start()]
            line = text.count("\n", 0, start) + 1
            hits.append(Hit(path, line, family, lines[line - 1].strip()))
    return sorted(hits, key=lambda hit: (str(hit.path), hit.line, hit.family))


def scan(skill_dir: Path) -> list[Hit]:
    hits = []
    for path in instruction_files(skill_dir):
        hits += scan_text(path, path.read_text(encoding="utf-8", errors="replace"))
    return hits


def main(argv: list[str]) -> int:
    if len(argv) != 2:
        print(__doc__.strip().splitlines()[2], file=sys.stderr)
        return 2
    skill_dir = Path(argv[1])
    if not (skill_dir / "SKILL.md").is_file():
        print(f"{skill_dir}: no SKILL.md", file=sys.stderr)
        return 2
    hits = scan(skill_dir)
    for hit in hits:
        print(f"{hit.path}:{hit.line}: [{hit.family}] {hit.text}")
    print(f"hits: {len(hits)}")
    return 1 if hits else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
