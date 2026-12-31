#!/usr/bin/env python3
"""PreToolUse hook for Antigravity CLI (agy): apply the local policy file to sessions started without options.

    python3 -B scripts/agy_gate.py --workspace <repository root>    (hook payload on stdin, decision JSON on stdout)

agy reads `.agents/agy-settings.local.json` only when it is passed with `--settings`. Through this hook a plain `agy`
session follows the same file:
  deny          a deny rule matches
  force_ask     an ask rule matches: agy prompts, also in auto mode, where a plain `ask` would let the call through
  auto_approve  the policy is always-proceed and no rule matches
  (none)        the policy cannot be applied: agy decides as if there were no hook

A command line is split the way the shell would (separators, substitutions, redirections) and every simple command is
compared by its leading words. Heredoc bodies are data and are not read. Registered by scripts/init_harness.sh.
"""

from __future__ import annotations

import argparse
import dataclasses
import json
import re
import sys
from collections.abc import Sequence
from pathlib import Path

POLICY_FILE = ".agents/agy-settings.local.json"
WRITE_TOOLS = ("write_file", "edit_file")
# Shell words that may precede a command but are not one.
LEADING_WORDS = frozenset(("if", "then", "elif", "else", "while", "until", "do", "!", "{", "time"))
ASSIGNMENT = re.compile(r"[A-Za-z_][A-Za-z0-9_]*=")
RULE = re.compile(r"(command|write_file)\(([^*]+)\)")


class PolicyError(ValueError):
    """The policy or the call cannot be interpreted. Nothing is approved; agy decides on its own."""


@dataclasses.dataclass(frozen=True)
class Rules:
    """The rules of one list (deny or ask).

    Attributes:
        commands: Leading words of the commands the list names.
        roots: Folders and files the list protects from writes.
    """

    commands: tuple[tuple[str, ...], ...]
    roots: tuple[Path, ...]

    @classmethod
    def parse(cls, entries: object) -> Rules:
        """Read a rule list. Skipping an unknown form would silently widen the policy, so it raises PolicyError."""
        if not isinstance(entries, list):
            raise PolicyError(f"{POLICY_FILE}: a rule list is not an array")
        commands, roots = [], []
        for entry in entries:
            rule = RULE.fullmatch(entry) if isinstance(entry, str) else None
            if rule and rule[1] == "command" and rule[2].strip() and not rule[2].startswith("regex:"):
                commands.append(tuple(rule[2].split()))
            elif rule and rule[1] == "write_file" and rule[2].startswith("/"):
                roots.append(Path(rule[2]))
            else:
                raise PolicyError(f"{POLICY_FILE}: unsupported rule {entry!r}")
        return cls(tuple(commands), tuple(roots))

    def match(self, commands: Sequence[Sequence[str]], target: Path | None) -> str | None:
        """Return the text of the rule that matches, or None."""
        for prefix in self.commands:
            if any(tuple(words[:len(prefix)]) == prefix for words in commands):
                return f"command({' '.join(prefix)})"
        for root in self.roots:
            if target is not None and target.is_relative_to(root):
                return f"write_file({root})"
        return None


class ShellScan:
    """Splits shell text into the word lists of its simple commands, collected in `found`."""

    def __init__(self, text: str) -> None:
        self.text = text
        self.at = 0
        self.found: list[list[str]] = []
        self._heredocs: list[tuple[str, bool]] = []

    def run(self) -> list[list[str]]:
        """Read to the end and return the commands found."""
        while self.at < len(self.text):
            self._commands(end="")
        return self.found

    def _peek(self) -> str:
        return self.text[self.at:self.at + 1]

    def _next(self) -> str:
        char = self._peek()
        self.at += len(char)
        return char

    def _eat(self, char: str) -> bool:
        hit = self._peek() == char
        self.at += hit
        return hit

    def _commands(self, end: str) -> None:
        """Read commands up to an unquoted `end`, or to the end of the text when `end` is empty."""
        current = _Current()
        while (char := self._next()) and char != end:
            if char == "\\":
                current.add(self._next().replace("\n", ""))
            elif char == "'":
                close = self.text.find("'", self.at)
                close = len(self.text) if close < 0 else close
                current.add(self.text[self.at:close])
                self.at = close + 1
            elif char == '"':
                self._double_quoted(current)
            elif char in "$`":
                self._expansion(char, current)
            elif char == "#" and current.word is None:
                newline = self.text.find("\n", self.at)
                self.at = len(self.text) if newline < 0 else newline
            elif char == "&" and self._peek() == ">":
                current.end_word()
            elif char in "<>":
                self._redirection(char, current)
            elif char in "();&|\n":
                self._finish(current)
                if char == "(":
                    self._commands(end=")")
                elif char == "\n":
                    self._skip_heredoc_bodies()
            elif char.isspace():
                current.end_word()
            else:
                current.add(char)
        self._finish(current)

    def _finish(self, current: _Current) -> None:
        words = current.finish()
        if words:
            self.found.append(words)

    def _double_quoted(self, current: _Current) -> None:
        current.add("")
        while (char := self._next()) and char != '"':
            if char == "\\":
                escaped = self._next()
                if escaped != "\n":
                    current.add(escaped if escaped in '"\\$`' else char + escaped)
            elif char in "$`":
                self._expansion(char, current)
            else:
                current.add(char)

    def _expansion(self, char: str, current: _Current) -> None:
        """Read the inside of a command substitution as commands. Any other `$` is an ordinary character."""
        current.add(char)
        if char == "`":
            self._commands(end="`")
        elif self._eat("("):
            self._commands(end=")")

    def _redirection(self, char: str, current: _Current) -> None:
        if current.word is not None and current.word.isdigit():
            current.word = None  # The 2 of `2>` is a descriptor, not a word.
        current.end_word()
        if self._eat("("):
            self._commands(end=")")
            return
        if char == "<" and self._eat("<"):
            if not self._eat("<"):
                strip_tabs = self._eat("-")
                self._heredocs.append((self._heredoc_delimiter(), strip_tabs))
                return
        else:
            while self._peek() and self._peek() in "<>&|":
                self.at += 1
        current.skip_next = True

    def _heredoc_delimiter(self) -> str:
        found = re.compile(r"[ \t]*([^\s;&|<>()]*)").match(self.text, self.at)
        self.at = found.end()
        return re.sub(r"['\"\\]", "", found[1])

    def _skip_heredoc_bodies(self) -> None:
        for delimiter, strip_tabs in self._heredocs:
            while self.at < len(self.text):
                line, _, _ = self.text[self.at:].partition("\n")
                self.at = min(self.at + len(line) + 1, len(self.text))
                if (line.lstrip("\t") if strip_tabs else line) == delimiter:
                    break
        self._heredocs = []


@dataclasses.dataclass
class _Current:
    """The command being read."""

    words: list[str] = dataclasses.field(default_factory=list)
    word: str | None = None
    skip_next: bool = False  # The next word is a redirection target.

    def add(self, text: str) -> None:
        self.word = (self.word or "") + text

    def end_word(self) -> None:
        if self.word is not None:
            if not self.skip_next:
                self.words.append(self.word)
            self.word, self.skip_next = None, False

    def finish(self) -> list[str]:
        self.end_word()
        words, self.words, self.skip_next = self.words, [], False
        while words and (words[0] in LEADING_WORDS or ASSIGNMENT.match(words[0])):
            words.pop(0)
        return words


def judge(payload: dict, workspace: Path) -> dict[str, str]:
    """Return the decision for one hook payload.

    Raises:
        PolicyError: The policy or the call cannot be interpreted.
    """
    try:
        policy = json.loads((workspace / POLICY_FILE).read_text(encoding="utf-8"))
        permissions = policy["permissions"]
        deny, ask = Rules.parse(permissions["deny"]), Rules.parse(permissions.get("ask", []))
        call = payload["toolCall"]
        name, args = call["name"], call.get("args") or {}
        commands = ShellScan(args["CommandLine"]).run() if name == "run_command" else []
        target = Path(payload.get("cwd") or workspace, args["Path"]).resolve() if name in WRITE_TOOLS else None
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as e:
        raise PolicyError(f"{type(e).__name__}: {e}") from e
    if policy.get("toolPermission") != "always-proceed":
        raise PolicyError(f"{POLICY_FILE}: toolPermission is not always-proceed")
    if rule := deny.match(commands, target):
        return {"decision": "deny", "reason": f"agy_gate: {rule} is denied by {POLICY_FILE}"}
    if rule := ask.match(commands, target):
        return {"decision": "force_ask", "reason": f"agy_gate: {rule} asks first ({POLICY_FILE})"}
    return {"decision": "auto_approve"}


def main() -> int:
    """Judge the payload on stdin and write the decision to stdout."""
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--workspace", type=Path, required=True)
    workspace = parser.parse_args().workspace.resolve()
    try:
        verdict = judge(json.loads(sys.stdin.read()), workspace)
    except ValueError as e:
        verdict = {"reason": f"agy_gate: {e}"}
    print(json.dumps(verdict, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
