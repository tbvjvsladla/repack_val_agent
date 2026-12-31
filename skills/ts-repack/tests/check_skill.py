#!/usr/bin/env python3
"""Check the ts-repack skill documents against the skill folder and the engine.

Usage: python3 -B check_skill.py <skill-dir>
       python3 -B check_skill.py --self-test

Documents are SKILL.md, agents/openai.yaml, references/** and tests/evaluation.md. Each
problem is printed as `[<item>] <path>:<line>: <message>`. Exit 0 only when there is none
(the last line is `SKILL_CHECK_OK`), 1 when there is one or more, 2 on a usage error.

Items:
  required      the documents the skill must have are present
  frontmatter   SKILL.md has name, description, license and metadata.version
  length        SKILL.md is at most 500 lines
  links         relative links and section anchors resolve inside the skill folder
  cli           `ts-repack` commands and flags written in code exist in the CLI
  other-skills  no other skill is named (references/adaptation.md and LICENSE excepted)
  check-names   the check names written in the documents are the engine's

A command or flag counts only when written in a code span or a fenced block. A command
exists when it is in the COMMANDS list of src/cli.ts and has its src/commands/ module. A
flag exists when the command's row in the command table of references/engine.md lists it
and the module, or a module it imports, declares it. A check name counts when written as
`name` 검사, 검사 `name`, or in a table column headed 검사. The engine's names are those of
the check tables of references/engine.md, and each must be a string literal under src/.

--self-test builds a small correct skill in a temporary folder, breaks one copy per case
and prints SELF_TEST_OK only when the correct one passes and each broken one is rejected
by the item it breaks.
"""

import re
import shutil
import sys
import tempfile
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import NamedTuple

REQUIRED = (
    "SKILL.md",
    "LICENSE",
    "agents/openai.yaml",
    "references/engine.md",
    "references/whole-app.md",
    "references/clean-code.md",
    "references/adaptation.md",
    "references/languages/python.md",
    "references/languages/javascript.md",
    "references/languages/go.md",
    "tests/evaluation.md",
)
MAX_SKILL_LINES = 500
# Upstream projects that are skills too but have no folder next to this one.
UPSTREAM_SKILLS = ("rust-anything", "ts-anything", "typescript-anything")
# Flags of node and other tools that the documents name on their own.
TOOL_FLAGS = frozenset(
    {
        "--permission",
        "--allow-fs-read",
        "--allow-fs-write",
        "--allow-net",
        "--allow-inspector",
        "--max-old-space-size",
        "--data",
    }
)
SHELL_STOPS = frozenset({"|", "||", "&&", ";", "#", ">", "2>&1"})

_FENCE = re.compile(r"^\s*(```+|~~~+)")
_SPAN = re.compile(r"(`+)(.+?)\1")
_LINK = re.compile(r"\[(?:[^\[\]]|\[[^\]]*\])*\]\(\s*<?([^)\s>]+)>?(?:\s+\"[^\"]*\")?\s*\)")
_HEADING = re.compile(r"^#{1,6}\s+(.*?)\s*#*\s*$")
_FLAG = re.compile(r"^\[?(--[a-z][a-z0-9-]*)")
_WORD = re.compile(r"^[a-z][a-z-]*$")
_NAME = r"`[a-z][a-z_-]*`"
_NAMES_BEFORE = re.compile(rf"((?:{_NAME}(?:\s*[,·]\s*|\s*[와과]\s+)?)+)\s*검사")
_NAME_AFTER = re.compile(rf"검사\s*({_NAME})")
_IMPORT = re.compile(r"""(?:from\s*|import\s*\(\s*|^import\s+)['"](\.{1,2}/[^'"]+\.ts)['"]""", re.M)


class Problem(NamedTuple):
    item: str
    path: str
    line: int
    message: str


class Line(NamedTuple):
    number: int
    text: str
    fenced: bool


def read(path: Path) -> str:
    return path.read_text(encoding="utf-8")


def markdown_lines(text: str) -> Iterator[Line]:
    """Yield the lines of a Markdown text, without the fence lines themselves."""
    fence = ""
    for number, line in enumerate(text.splitlines(), 1):
        match = _FENCE.match(line)
        if fence:
            if match and match.group(1).startswith(fence):
                fence = ""
            else:
                yield Line(number, line, True)
        elif match:
            fence = match.group(1)
        else:
            yield Line(number, line, False)


def code_snippets(text: str) -> Iterator[tuple[int, str]]:
    """Yield each code span and each fenced command line, joining `\\` continuations."""
    start, pending = 0, ""
    for line in markdown_lines(text):
        if not line.fenced:
            for match in _SPAN.finditer(line.text):
                yield line.number, match.group(2).strip()
            continue
        start = start if pending else line.number
        if line.text.rstrip().endswith("\\"):
            pending += line.text.rstrip()[:-1] + " "
            continue
        yield start, (pending + line.text).strip()
        pending = ""


def table_rows(text: str) -> Iterator[tuple[int, list[str], list[str]]]:
    """Yield (line number, header cells, row cells) for every body row of every table."""
    header: list[str] = []
    for line in markdown_lines(text):
        stripped = line.text.strip()
        if line.fenced or not stripped.startswith("|"):
            header = []
            continue
        cells = [cell.strip() for cell in re.split(r"(?<!\\)\|", stripped.strip("|"))]
        if not header:
            header = cells
        elif not all(re.fullmatch(r":?-+:?", cell) for cell in cells):
            yield line.number, header, cells


def documents(skill: Path) -> list[Path]:
    found = [skill / "SKILL.md", skill / "tests" / "evaluation.md"]
    for folder in ("agents", "references"):
        found += sorted(p for p in (skill / folder).rglob("*") if p.is_file())
    return [path for path in found if path.is_file()]


def check_required(skill: Path) -> Iterator[Problem]:
    for name in REQUIRED:
        if not (skill / name).is_file():
            yield Problem("required", name, 0, "file is missing")


def check_frontmatter(skill: Path) -> Iterator[Problem]:
    path = skill / "SKILL.md"
    if not path.is_file():
        return
    match = re.match(r"---\n(.*?)\n---\n", read(path), re.S)

    def problem(message: str) -> Problem:
        return Problem("frontmatter", "SKILL.md", 1, message)

    if not match:
        yield problem("no frontmatter block at the start of the file")
        return
    fields: dict[str, str] = {}
    section = ""
    for line in match.group(1).splitlines():
        entry = re.match(r"(\s*)([A-Za-z_-]+):\s*(.*)$", line)
        if not entry:
            continue
        indent, key, value = entry.groups()
        if indent:
            key = f"{section}.{key}"
        else:
            section = key
        fields[key] = value.strip().strip("\"'")
    if fields.get("name") != skill.name:
        yield problem(f"name must be the folder name {skill.name!r}")
    if not 0 < len(fields.get("description", "")) <= 1024:
        yield problem("description must have 1 to 1024 characters")
    if fields.get("license") != "MIT":
        yield problem("license must be MIT")
    if not re.fullmatch(r"\d+\.\d+\.\d+", fields.get("metadata.version", "")):
        yield problem("metadata.version must be <major>.<minor>.<patch>")


def check_length(skill: Path) -> Iterator[Problem]:
    path = skill / "SKILL.md"
    if path.is_file() and (count := len(read(path).splitlines())) > MAX_SKILL_LINES:
        yield Problem("length", "SKILL.md", count, f"{count} lines, limit {MAX_SKILL_LINES}")


def anchors(text: str) -> set[str]:
    """Return the section anchors of a Markdown text, as GitHub derives them."""
    found: set[str] = set()
    seen: dict[str, int] = {}
    for line in markdown_lines(text):
        match = None if line.fenced else _HEADING.match(line.text)
        if not match:
            continue
        title = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", match.group(1))
        slug = re.sub(r"[^\w\- ]", "", title.lower()).replace(" ", "-")
        count = seen.get(slug, 0)
        seen[slug] = count + 1
        found.add(f"{slug}-{count}" if count else slug)
    return found


def check_links(skill: Path) -> Iterator[Problem]:
    root = skill.resolve()
    for path in documents(skill):
        if path.suffix != ".md":
            continue
        name = path.relative_to(skill).as_posix()
        for line in markdown_lines(read(path)):
            if line.fenced:
                continue
            for match in _LINK.finditer(_SPAN.sub("``", line.text)):
                link = match.group(1)
                if re.match(r"[a-z][a-z0-9+.-]*:", link):
                    continue
                file, _, anchor = link.partition("#")
                target = (path.parent / file).resolve() if file else path.resolve()
                if not target.is_relative_to(root):
                    message = f"link leaves the skill folder: {link}"
                elif not target.exists():
                    message = f"no such file: {link}"
                elif anchor and (target.suffix != ".md" or anchor not in anchors(read(target))):
                    message = f"no such section: {link}"
                else:
                    continue
                yield Problem("links", name, line.number, message)


def cli_commands(skill: Path) -> list[str]:
    path = skill / "src" / "cli.ts"
    match = re.search(r"const COMMANDS = \[(.*?)\];", read(path), re.S) if path.is_file() else None
    return re.findall(r"'([^']+)'", match.group(1)) if match else []


def command_flags(skill: Path) -> dict[str, set[str]]:
    """Return the flags that the command table of engine.md gives each command."""
    path = skill / "references" / "engine.md"
    flags: dict[str, set[str]] = {}
    if not path.is_file():
        return flags
    for _, header, cells in table_rows(read(path)):
        if header[:2] == ["명령", "인자"] and len(cells) > 1:
            flags[cells[0].strip("`")] = set(re.findall(r"--[a-z][a-z0-9-]*", cells[1]))
    return flags


def module_source(entry: Path) -> str:
    """Return the text of a module and of every relative module it imports."""
    queue, seen, texts = [entry.resolve()], set(), []
    while queue:
        path = queue.pop()
        if path in seen or not path.is_file():
            continue
        seen.add(path)
        texts.append(read(path))
        queue += [(path.parent / found).resolve() for found in _IMPORT.findall(texts[-1])]
    return "\n".join(texts)


def declares(source: str, flag: str) -> bool:
    key = re.escape(flag.removeprefix("--"))
    literal = rf"""['"`]{re.escape(flag)}(?![\w-])"""
    option = rf"""(?:['"]{key}['"]|(?<![\w'"-]){key})\s*:\s*\{{\s*type\s*:"""
    return re.search(f"{literal}|{option}", source) is not None


def invocation(snippet: str, commands: list[str]) -> tuple[str, list[str]] | None:
    """Return (command, flags) when the snippet runs or names a command, else None."""
    tokens = snippet.split()
    words = [token.strip("\"'") for token in tokens]
    for index, word in enumerate(words):
        if word == "ts-repack" or word.endswith("src/cli.ts"):
            start = index + 1
            if start >= len(words) or not _WORD.match(words[start]):
                return None
            break
    else:
        if not words or not (words[0] in commands or words[:2] in (["app", "record"], ["app", "gate"])):
            return None
        start = 0
    length = 2 if words[start] == "app" and start + 1 < len(words) else 1
    flags = []
    for token in tokens[start + length :]:
        if token in SHELL_STOPS:
            break
        if match := _FLAG.match(token):
            flags.append(match.group(1))
    return " ".join(words[start : start + length]), flags


def check_cli(skill: Path) -> Iterator[Problem]:
    commands = cli_commands(skill)
    if not commands:
        yield Problem("cli", "src/cli.ts", 0, "no COMMANDS list")
        return
    table = command_flags(skill)
    implemented: dict[str, set[str]] = {}
    for command in commands:
        module = skill / "src" / "commands" / f"{command.replace(' ', '-')}.ts"
        if module.is_file():
            source = module_source(module)
            implemented[command] = {f for f in table.get(command, ()) if declares(source, f)}
    any_flag = TOOL_FLAGS.union(*implemented.values())

    for path in documents(skill):
        if path.suffix != ".md" and path.name != "openai.yaml":
            continue
        name = path.relative_to(skill).as_posix()
        snippets = code_snippets(read(path))
        if path.name == "openai.yaml":
            snippets = enumerate(read(path).splitlines(), 1)
        for number, snippet in snippets:
            messages = []
            found = invocation(snippet, commands)
            if found:
                command, flags = found
                if command not in commands:
                    messages.append(f"unknown command: {command}")
                elif command not in implemented:
                    messages.append(f"command not implemented: {command}")
                else:
                    messages += [
                        f"{command} has no flag {flag}"
                        for flag in flags
                        if flag not in implemented[command]
                    ]
            elif (match := _FLAG.match(snippet)) and match.group(1) not in any_flag:
                messages.append(f"no command has the flag {match.group(1)}")
            for message in messages:
                yield Problem("cli", name, number, message)


def other_skills(skill: Path) -> set[str]:
    siblings = {p.parent.name for p in skill.resolve().parent.glob("*/SKILL.md")}
    return (siblings | set(UPSTREAM_SKILLS)) - {skill.name}


def check_other_skills(skill: Path) -> Iterator[Problem]:
    names = sorted(other_skills(skill), key=len, reverse=True)
    alternatives = "|".join(map(re.escape, names))
    # ASCII boundaries: a Korean particle may follow the name directly.
    pattern = re.compile(rf"(?<![A-Za-z0-9_-])({alternatives})(?![A-Za-z0-9_-])", re.I)
    for path in documents(skill):
        name = path.relative_to(skill).as_posix()
        if name == "references/adaptation.md":
            continue
        for number, line in enumerate(read(path).splitlines(), 1):
            for match in pattern.finditer(line):
                yield Problem("other-skills", name, number, f"names {match.group(1)}")


def engine_checks(skill: Path) -> set[str]:
    path = skill / "references" / "engine.md"
    if not path.is_file():
        return set()
    return {
        cells[0].strip("`")
        for _, header, cells in table_rows(read(path))
        if header[0] == "`name`" and "pass" in header[1]
    }


def named_checks(text: str) -> Iterator[tuple[int, str]]:
    for line in markdown_lines(text):
        for pattern in (_NAMES_BEFORE, _NAME_AFTER):
            for match in pattern.finditer(line.text):
                for name in re.findall(_NAME, match.group(1)):
                    yield line.number, name.strip("`")
    for number, header, cells in table_rows(text):
        for title, cell in zip(header, cells):
            if title in ("검사", "검사 이름", "거절할 검사"):
                for name in re.findall(_NAME, cell):
                    yield number, name.strip("`")


def check_check_names(skill: Path) -> Iterator[Problem]:
    names = engine_checks(skill)
    if not names:
        yield Problem("check-names", "references/engine.md", 0, "no check table")
        return
    source = "\n".join(read(p) for p in sorted((skill / "src").rglob("*.ts")))
    for name in sorted(names):
        if not re.search(rf"""['"`]{name}['"`]""", source):
            yield Problem("check-names", "src", 0, f"the engine has no check {name}")
    for path in documents(skill):
        if path.suffix != ".md":
            continue
        for number, name in sorted(set(named_checks(read(path)))):
            if name not in names:
                relative = path.relative_to(skill).as_posix()
                yield Problem("check-names", relative, number, f"unknown check: {name}")


CHECKS = (
    check_required,
    check_frontmatter,
    check_length,
    check_links,
    check_cli,
    check_other_skills,
    check_check_names,
)


def check_skill(skill: Path) -> list[Problem]:
    return [problem for check in CHECKS for problem in check(skill)]


# Self-test.

_FIXTURE_ENGINE = """# 계약

| `name` | `pass` 조건 |
|---|---|
| `replay` | 같다 |
| `source` | 위반 0 |

| 명령 | 인자 |
|---|---|
| `gate` | `<unit-dir> [--seed <n>] [--json]` |
| `app gate` | `<app-dir> [--json]` |
"""

_FIXTURE_SKILL = """---
name: ts-repack
description: "fixture"
license: MIT
metadata:
  version: "1.0.0"
---

# Skill

## 판정 읽기

[계약](references/engine.md#계약)과 [판정](#판정-읽기)을 본다. `replay` 검사를 읽는다.

```sh
node <skill-dir>/src/cli.ts gate <unit-dir> \\
  --seed 1
```

`ts-repack app gate <app-dir> --json`, `gate --json`, `--seed`.
"""


def write_fixture(root: Path) -> Path:
    skill = root / "ts-repack"
    files = {name: "fixture\n" for name in REQUIRED}
    files["SKILL.md"] = _FIXTURE_SKILL
    files["references/engine.md"] = _FIXTURE_ENGINE
    files["src/cli.ts"] = "const COMMANDS = ['gate', 'app gate', 'drift'];\n"
    files["src/commands/gate.ts"] = (
        "import { names } from '../gate.ts';\n"
        "const options = { seed: { type: 'string' }, json: { type: 'boolean' } };\n"
    )
    files["src/commands/app-gate.ts"] = "const json = argv.includes('--json');\n"
    files["src/gate.ts"] = "export const names = ['replay', 'source'];\n"
    files["../rust-repack/SKILL.md"] = "fixture\n"
    for name, text in files.items():
        path = skill / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
    return skill


def append(name: str, text: str) -> Callable[[Path], None]:
    def apply(skill: Path) -> None:
        with (skill / name).open("a", encoding="utf-8") as handle:
            handle.write(f"\n{text}\n")

    return apply


def replace(name: str, old: str, new: str) -> Callable[[Path], None]:
    def apply(skill: Path) -> None:
        text = read(skill / name)
        if old not in text:
            raise ValueError(f"{name} has no {old!r}")
        (skill / name).write_text(text.replace(old, new), encoding="utf-8")

    return apply


def remove(name: str) -> Callable[[Path], None]:
    return lambda skill: (skill / name).unlink()


BROKEN: tuple[tuple[str, str, Callable[[Path], None]], ...] = (
    ("required", "missing reference", remove("references/languages/go.md")),
    ("frontmatter", "no block", replace("SKILL.md", "---\nname", "name")),
    ("frontmatter", "wrong name", replace("SKILL.md", "name: ts-repack", "name: other")),
    ("frontmatter", "no description", replace("SKILL.md", 'description: "fixture"', "")),
    ("frontmatter", "no license", replace("SKILL.md", "license: MIT", "")),
    ("frontmatter", "no version", replace("SKILL.md", 'version: "1.0.0"', "")),
    ("length", "501 lines", append("SKILL.md", "line\n" * 501)),
    ("links", "missing file", append("SKILL.md", "[x](references/none.md)")),
    ("links", "missing section", append("SKILL.md", "[x](references/engine.md#없음)")),
    ("links", "missing own section", append("SKILL.md", "[x](#없음)")),
    ("links", "outside the folder", append("SKILL.md", "[x](../rust-repack/SKILL.md)")),
    ("cli", "unknown command", append("SKILL.md", "`ts-repack verify <unit-dir>`")),
    ("cli", "unknown command by path", append("SKILL.md", "```\nnode s/src/cli.ts lift\n```")),
    ("cli", "command without module", append("SKILL.md", "`ts-repack drift <unit-dir>`")),
    ("cli", "unknown flag", append("SKILL.md", "`ts-repack gate <unit-dir> --fresh 5`")),
    ("cli", "flag of another command", append("SKILL.md", "`app gate <app-dir> --seed 1`")),
    ("cli", "flag on its own", append("SKILL.md", "`--force`")),
    ("cli", "flag the module lacks", replace("src/commands/gate.ts", "seed:", "other:")),
    ("cli", "in a reference", append("references/whole-app.md", "`ts-repack app lift`")),
    ("other-skills", "in SKILL.md", append("SKILL.md", "rust-repack을 부른다")),
    ("other-skills", "upstream", append("references/clean-code.md", "ts-anything처럼")),
    ("check-names", "before", append("SKILL.md", "`replays` 검사")),
    ("check-names", "in a list", append("SKILL.md", "`lint`, `replay` 검사")),
    ("check-names", "after", append("SKILL.md", "검사 `lint`")),
    ("check-names", "in a table", append("SKILL.md", "| 검사 |\n|---|\n| `lint` |")),
    ("check-names", "engine lacks it", replace("src/gate.ts", "'source'", "'sources'")),
)


def self_test() -> int:
    failures = []
    with tempfile.TemporaryDirectory() as temporary:
        root = Path(temporary)
        clean = write_fixture(root / "clean")
        # The provenance record may name other skills.
        append("references/adaptation.md", "rust-repack, ts-anything")(clean)
        failures += [f"correct skill rejected: {problem}" for problem in check_skill(clean)]
        for number, (item, label, damage) in enumerate(BROKEN):
            copy = root / str(number)
            shutil.copytree(clean.parent, copy)
            damage(copy / "ts-repack")
            if item not in {problem.item for problem in check_skill(copy / "ts-repack")}:
                failures.append(f"not rejected: [{item}] {label}")
    for failure in failures:
        print(failure)
    print("SELF_TEST_FAILED" if failures else "SELF_TEST_OK")
    return 1 if failures else 0


def main(argv: list[str]) -> int:
    if argv == ["--self-test"]:
        return self_test()
    if len(argv) != 1 or not Path(argv[0]).is_dir():
        print("usage: check_skill.py <skill-dir> | --self-test", file=sys.stderr)
        return 2
    problems = check_skill(Path(argv[0]).resolve())
    for item, path, line, message in problems:
        print(f"[{item}] {path}:{line}: {message}")
    print(f"SKILL_CHECK_FAILED ({len(problems)})" if problems else "SKILL_CHECK_OK")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
