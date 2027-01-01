#!/usr/bin/env python3
"""Check that the documents of this skill agree with its files and with the pinned CLI.

Usage: RUST_ANYTHING=<rust-anything> python3 -B check_skill.py <skill-dir>

Reads every Markdown file of the skill and prints one line per problem, `<file>:<line>: <what>`:

- a relative link, or the anchor of one, that leads nowhere
- a file named `<skill-dir>/...` that does not exist
- a command or a flag that the CLI does not have. Code is read as a command when it starts with
  `rust-anything` or with the name of one of its commands. A flag alone in code has to belong to
  some command of it, so the flag of a script goes after the name of the script. What follows
  ` -- ` is the command line of another program
- a version of the skill, or of the CLI, that differs from the one in SKILL.md

adaptation.md also tells what earlier versions did, so its commands are not checked.
Exit status: 0 no problem, 1 problems, 2 the check could not run.
"""

import collections
import dataclasses
import functools
import itertools
import os
import re
import shlex
import subprocess
import sys
from collections.abc import Iterator
from pathlib import Path

HISTORY = "references/adaptation.md"
AGENT = "agents/openai.yaml"
# Flags of an ASP.NET server and of node, which the documents name alone in code.
OTHER_PROGRAMS = frozenset(("--urls", "--experimental-transform-types"))
ENDS_COMMAND = frozenset(("--", "|", "||", "&&", ";", ">", ">>"))
VERSION = r"(\d+\.\d+\.\d+)"

Found = Iterator[tuple[int, str]]  # the line and what is wrong there


@dataclasses.dataclass
class Document:
    """The links, the code and the anchors of one Markdown file, with line numbers."""

    links: list[tuple[int, str]]
    inline: list[tuple[int, str]]
    fenced: list[tuple[int, str]]
    anchors: set[str]


@dataclasses.dataclass(frozen=True)
class Page:
    """What the help of one command lists."""

    commands: frozenset[str]
    needs_command: bool
    flags: frozenset[str]


def output(cli: str, *args: str) -> str:
    return subprocess.run([cli, *args], capture_output=True, text=True, check=True).stdout


@functools.cache
def page_of(cli: str, *names: str) -> Page:
    text = output(cli, *names, "--help") + "\n\n"
    listed = re.search(r"^Commands:\n(.*?)\n\n", text, re.MULTILINE | re.DOTALL)
    commands = re.findall(r"^  ([a-z][\w-]*)", listed[1], re.MULTILINE) if listed else []
    usage = re.search(r"^Usage: (.*?)\n\n", text, re.MULTILINE | re.DOTALL)
    needs_command = all(line.endswith("<COMMAND>") for line in usage[1].split("\n"))
    flags = re.findall(r"^ +(-\w)?(?:, )?(--[a-z][\w-]*)?", text, re.MULTILINE)
    return Page(frozenset(commands) - {"help"}, needs_command, frozenset(sum(flags, ())))


@functools.cache
def all_flags(cli: str, *names: str) -> frozenset[str]:
    page = page_of(cli, *names)
    return page.flags.union(*(all_flags(cli, *names, name) for name in page.commands))


def read(file: Path) -> Document:
    document = Document([], [], [], set())
    fence, seen = "", collections.Counter()
    for number, line in enumerate(file.read_text(encoding="utf-8").split("\n"), 1):
        mark = re.match(r" *(```+|~~~+)", line)
        if mark and (not fence or mark[1].startswith(fence)):
            fence = "" if fence else mark[1]
        elif fence:
            document.fenced.append((number, line))
        elif heading := re.match(r"#{1,6} +(.*)", line):
            text = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", heading[1])
            # As GitHub names them: the same heading again gets a number.
            name = re.sub(r"[^\w\- ]", "", text.strip().lower()).replace(" ", "-")
            document.anchors.add(f"{name}-{seen[name]}" if seen[name] else name)
            seen[name] += 1
        else:
            code = r"(`+)(.+?)\1"
            document.inline += [(number, found[2].strip()) for found in re.finditer(code, line)]
            links = re.findall(r"\]\((?![a-z][a-z+.-]*:)([^)\s]+)\)", re.sub(code, "", line))
            document.links += [(number, link) for link in links]
    return document


def broken_links(file: Path, documents: dict[Path, Document]) -> Found:
    for number, link in documents[file].links:
        name, _, wanted = link.partition("#")
        target = (file.parent / name).resolve() if name else file
        if not target.exists():
            yield number, f"broken link {link}"
        elif wanted and target in documents and wanted not in documents[target].anchors:
            yield number, f"no heading for the link {link}"


def missing_files(skill: Path, document: Document) -> Found:
    for number, code in document.inline + document.fenced:
        for name in re.findall(r"<skill-dir>/([\w./-]*\w)", code):
            # The CLI is installed there before use and is not a part of the skill.
            if not name.startswith(".tools") and not (skill / name).exists():
                yield number, f"no such file <skill-dir>/{name}"


def unknown_parts(cli: str, command: str) -> Iterator[str]:
    """Yield the command or the flags that the CLI does not have in the line after its name."""
    try:
        words = shlex.split(command, comments=True)
    except ValueError:  # a quote that the document leaves open
        words = command.split()
    words = [*itertools.takewhile(lambda word: word not in ENDS_COMMAND, words)]
    names = ["rust-anything"]
    while words and words[0] in page_of(cli, *names[1:]).commands:
        names.append(words.pop(0))
    page = page_of(cli, *names[1:])
    if words and page.needs_command and re.fullmatch(r"[a-z][\w-]*", words[0]):
        yield f"no command `{' '.join([*names, words[0]])}`"
        return
    for word in words:
        flag = re.match(r"--?[A-Za-z][\w-]*", word)
        if flag and flag[0] not in page.flags:
            yield f"`{' '.join(names)}` has no {flag[0]}"


def unknown_commands(cli: str, document: Document) -> Found:
    for number, code in document.inline + document.fenced:
        if named := re.search(r"(?:^|\s)(?:[^\s=]*/)?rust-anything +(.*)", code):
            yield from ((number, what) for what in unknown_parts(cli, named[1]))
    for number, code in document.inline:
        if code.split(" ")[0] in page_of(cli).commands:
            yield from ((number, what) for what in unknown_parts(cli, code))
        flag = re.match(r"--[a-z][\w-]*", code)
        if flag and flag[0] not in all_flags(cli) | OTHER_PROGRAMS:
            yield number, f"no command of rust-anything has {flag[0]}"


def version_problems(skill: Path, cli: str) -> Iterator[str]:
    texts = {name: (skill / name).read_text("utf-8") for name in ("SKILL.md", HISTORY, AGENT)}
    stated = re.search(rf'^ +version: "{VERSION}"$', texts["SKILL.md"], re.MULTILINE)
    version = stated[1] if stated else "without a version"
    places = (
        (HISTORY, rf"^rust-repack {VERSION}", "the first line"),
        (HISTORY, rf"^## .*\b({re.escape(version)})\b", "a heading for its changes"),
        (AGENT, rf"^ +short_description:.*\({VERSION}\)", "short_description"),
    )
    for name, pattern, place in places:
        found = re.search(pattern, texts[name], re.MULTILINE)
        if not found or found[1] != version:
            yield f"{name}:1: SKILL.md is {version}, which {place} does not say"
    pinned = re.search(VERSION, output(cli, "--version"))[1]
    for name in ("SKILL.md", AGENT):
        for said in sorted({*re.findall(rf"rust-anything {VERSION}", texts[name])} - {pinned}):
            yield f"{name}:1: names rust-anything {said}, and the CLI is {pinned}"


def problems(skill: Path, cli: str) -> Iterator[str]:
    own = (file for file in skill.rglob("*.md") if "/." not in f"/{file.relative_to(skill)}")
    documents = {file: read(file) for file in sorted(own)}
    for file, document in documents.items():
        found = [*broken_links(file, documents), *missing_files(skill, document)]
        if (name := file.relative_to(skill).as_posix()) != HISTORY:
            found += unknown_commands(cli, document)
        yield from (f"{name}:{number}: {what}" for number, what in sorted(found))
    yield from version_problems(skill, cli)


def main(argv: list[str]) -> int:
    cli = os.environ.get("RUST_ANYTHING")
    if len(argv) != 2 or not cli:
        print("usage: RUST_ANYTHING=<rust-anything> check_skill.py <skill-dir>", file=sys.stderr)
        return 2
    try:
        found = [*problems(Path(argv[1]).resolve(), cli)]
    # Whatever breaks while checking, such as a CLI that answers in another form, is no finding.
    except Exception as error:
        print(f"could not check: {error}", file=sys.stderr)
        return 2
    print(*found, f"problems: {len(found)}", sep="\n")
    return 1 if found else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
