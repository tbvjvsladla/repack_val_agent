#!/usr/bin/env python3
"""Deterministic host-contained file selection, rule resolution, and grouping scaffold.

Implements OpenCodeReview's deterministic engineering stages (6-Gate file filtering,
PR trust-boundary policy guard, semantic file grouping hints, complete coverage
checklist skeleton, and 4-layer rule priority chain with merge_system_rule) plus
Claude code-review's scoped repository guideline discovery (REVIEW.md, AGENTS.md,
CLAUDE.md) using only the Python standard library and Git.
"""
from __future__ import annotations

import argparse
from collections.abc import Callable, Iterable, Mapping, Sequence
import dataclasses
import json
import os
import pathlib
import re
import subprocess
import sys

EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"
DEFAULT_MAX_TOKENS = 200_000
MAX_RULE_FILE_BYTES = 512 * 1024
MAX_GROUP_FILES = 10
SMALL_BUNDLE_LINE_LIMIT = 200

RULES_DIR = pathlib.Path(__file__).resolve().parents[1] / "references" / "rules"
ALLOWED_RULE_REF_EXTS = frozenset({".md", ".txt", ".markdown"})
ENV_TEMPLATE_NAMES = frozenset({".env.example", ".env.sample", ".env.template"})
GUIDELINE_FILENAMES = ("REVIEW.md", "AGENTS.md", "CLAUDE.md")

PROVIDER_IGNORE_ROOT_DIRS = frozenset({
    ".idea",
    ".vscode",
    ".svn",
    ".git",
    "vendor",
    "node_modules",
    "target",
    ".happypack",
    ".cachefile",
    "_packages",
    "rpm",
})

SECRET_PATH_PATTERNS = (
    "**/.ssh/**",
    "**/id_rsa",
    "**/id_dsa",
    "**/id_ecdsa",
    "**/id_ed25519",
    "**/.netrc",
    "**/_netrc",
    "**/.npmrc",
    "**/.pypirc",
    "**/.dockercfg",
)

SUPPORTED_EXTENSIONS = frozenset({
    ".java", ".kt", ".kts", ".scala", ".groovy", ".py", ".pyi", ".ipynb",
    ".js", ".jsx", ".ts", ".tsx", ".mts", ".cts", ".mjs", ".cjs",
    ".c", ".h", ".cpp", ".cc", ".cxx", ".hpp", ".hxx", ".cu", ".cuh", ".hip",
    ".cs", ".vb", ".fs", ".fsi", ".fsx", ".go", ".rs", ".rb", ".rake",
    ".gemspec", ".php", ".phtml", ".swift", ".m", ".mm", ".sh", ".bash",
    ".zsh", ".fish", ".ps1", ".psm1", ".psd1", ".sql", ".css", ".scss",
    ".sass", ".less", ".html", ".htm", ".ftl", ".ftlh", ".ftlx", ".hbs",
    ".mustache", ".jinja2", ".j2", ".tera", ".pug", ".haml", ".slim", ".erb",
    ".astro", ".vue", ".svelte", ".xml", ".yaml", ".yml", ".json", ".json5",
    ".jsonc", ".toml", ".ini", ".env", ".gradle", ".cmake", ".r", ".lua",
    ".pl", ".pm", ".ex", ".exs", ".erl", ".hrl", ".ets", ".dart", ".tf",
    ".tofu", ".graphql", ".gql", ".prisma", ".jl", ".hcl", ".tfvars",
    ".bicep", ".proto", ".nix", ".hs", ".lhs", ".nim", ".nims", ".nimble",
    ".nu", ".elm", ".properties", ".po", ".pot", ".jsonnet", ".libsonnet",
    ".zig", ".thrift", ".capnp", ".bzl", ".bazel", ".star", ".ml", ".mli",
    ".re", ".rei", ".v", ".sv", ".vh", ".vhd", ".vhdl", ".sol", ".vy",
    ".rego", ".glsl", ".hlsl", ".wgsl", ".metal", ".clj", ".cljs", ".cljc",
    ".edn", ".move", ".dhall",
})

DEFAULT_EXCLUDE_PATTERNS = (
    "**/*_test.go",
    "**/src/test/java/**/*.java",
    "**/src/test/**/*.{kt,kts}",
    "**/*Test.fs",
    "**/*.test.{js,jsx,ts,tsx,mts,cts}",
    "**/*.spec.{js,jsx,ts,tsx,mts,cts}",
    "**/__tests__/**",
    "**/test/**/*_test.py",
    "**/tests/**/*_test.py",
    "**/*_test.py",
    "**/test_*.py",
    "**/*_spec.rb",
    "**/spec/**/*_spec.rb",
    "**/*Test.java",
    "**/*Tests.java",
    "**/*_test.rs",
    "**/*_tests.rs",
    "**/tests.rs",
    "**/tests/**/*.rs",
    "**/benches/**/*.rs",
    "**/*_{test,tests,unittest,benchmark}.{c,cc,cpp,cxx}",
    "**/{test,tests,unittests}/**/*.{c,h,cc,cpp,cxx,hpp,hxx}",
    "**/{bench,benchmarks}/**/*.{c,h,cc,cpp,cxx,hpp,hxx}",
    "**/__snapshots__/**",
    "**/*.snap",
    "**/testdata/**",
    "**/fixtures/**",
    "**/.ipynb_checkpoints/**",
    "**/*.generated.*",
    "**/*.gen.go",
    "**/*.pb.go",
    "**/*.pb.cc",
    "**/*.pb.h",
    "**/*Test.swift",
    "**/*Tests.swift",
    "**/Tests/**/*.swift",
    "**/node_modules/**",
    "**/bower_components/**",
    "**/.pnpm-store/**",
    "**/.yarn/{cache,unplugged,releases,sdks,patches}/**",
    "**/.pnp.cjs",
    "**/.pnp.loader.mjs",
    "**/package-lock.json",
    "**/pnpm-lock.yaml",
    "**/npm-shrinkwrap.json",
    "**/*.min.{js,css}",
    "**/dist/**",
    "**/.next/**",
    "**/.nuxt/**",
    "**/.svelte-kit/**",
    "**/.astro/**",
    "**/.turbo/**",
    "**/.angular/**",
    "**/.parcel-cache/**",
    "**/.docusaurus/**",
    "**/vendor/**",
    "**/.bundle/**",
    "**/target/**",
    "**/.gradle/**",
    "**/__pycache__/**",
    "**/.venv/**",
    "**/venv/**",
    "**/site-packages/**",
    "**/*.egg-info/**",
    "**/.tox/**",
    "**/.mypy_cache/**",
    "**/.pytest_cache/**",
    "**/.ruff_cache/**",
    "**/Pods/**",
    "**/Carthage/**",
    "**/.build/**",
    "**/obj/**",
    "**/.dart_tool/**",
    "**/.terraform/**",
    "**/.terraform.lock.hcl",
    "**/.stack-work/**",
    "**/coverage/lcov-report/**",
)

BUNDLED_SYSTEM_RULE_MAP: tuple[tuple[str, str], ...] = (
    ("**/*.properties", "properties.md"),
    ("**/package.json", "package_json.md"),
    ("**/Cargo.toml", "cargo_toml.md"),
    ("**/*.{json,json5,jsonc}", "json.md"),
    (".github/workflows/**/*.{yaml,yml}", "github_workflows.md"),
    ("**/*.{yaml,yml}", "yaml.md"),
    ("**/*.java", "java.md"),
    ("**/*.go", "go.md"),
    ("**/*.{ts,js,tsx,jsx,mjs,cjs,mts,cts}", "ts_js_tsx_jsx.md"),
    ("**/*.rs", "rust.md"),
    ("**/*.{cpp,cc,cxx,hpp,hxx}", "cpp.md"),
    ("**/*.c", "c.md"),
    ("**/*.{py,pyi,ipynb}", "python.md"),
    ("**/*.sql", "sql.md"),
)

PR_POLICY_PATTERNS = (
    ".gitignore",
    ".gitmodules",
    "**/.gitattributes",
    ".opencodereview/**",
)


class Error(Exception):
    """Raised when review scaffolding fails due to invalid inputs or Git errors."""


@dataclasses.dataclass(frozen=True)
class DiffEntry:
    """Represents one changed or untracked file entry in a comparison."""

    path: str
    old_path: str
    status: str
    insertions: int
    deletions: int
    is_binary: bool
    is_deleted: bool
    is_untracked: bool = False


@dataclasses.dataclass(frozen=True)
class RuleEntry:
    """One path-to-rule entry loaded from a rule.json layer."""

    path: str
    rule: str
    merge_system_rule: bool = False


@dataclasses.dataclass(frozen=True)
class RuleLayer:
    """Parsed contents of a single rule.json configuration layer."""

    name: str
    rules: tuple[RuleEntry, ...]
    include: tuple[str, ...]
    exclude: tuple[str, ...]


@dataclasses.dataclass(frozen=True)
class ResolvedRule:
    """Resolved rule text with provenance metadata."""

    source: str
    pattern: str
    rule: str


def normalize_relpath(raw_path: str) -> str:
    """Normalizes a repository-relative POSIX path without leading './'."""
    cleaned = raw_path.replace("\\", "/").strip()
    while cleaned.startswith("./"):
        cleaned = cleaned[2:]
    return cleaned.lstrip("/")


def expand_braces(pattern: str) -> list[str]:
    """Expands non-nested '{a,b,c}' brace alternatives recursively."""
    open_idx = pattern.find("{")
    if open_idx < 0:
        return [pattern]
    close_idx = pattern.find("}", open_idx)
    if close_idx < 0:
        return [pattern]
    prefix = pattern[:open_idx]
    suffix = pattern[close_idx + 1:]
    options = pattern[open_idx + 1:close_idx].split(",")
    expanded: list[str] = []
    for option in options:
        expanded.extend(expand_braces(f"{prefix}{option}{suffix}"))
    return expanded


def _split_glob_list(raw: str) -> list[str]:
    """Splits a comma-separated glob string without breaking '{a,b}' brace groups."""
    items: list[str] = []
    current: list[str] = []
    depth = 0
    for char in raw:
        if char == "{":
            depth += 1
            current.append(char)
        elif char == "}":
            depth = max(0, depth - 1)
            current.append(char)
        elif char == "," and depth == 0:
            part = "".join(current).strip()
            if part:
                items.append(part)
            current = []
        else:
            current.append(char)
    tail = "".join(current).strip()
    if tail:
        items.append(tail)
    return items


def _glob_to_regex(pattern: str) -> re.Pattern[str]:
    """Compiles a doublestar glob pattern to an anchored case-insensitive regex."""
    i = 0
    length = len(pattern)
    parts: list[str] = ["^"]
    while i < length:
        char = pattern[i]
        if char == "*":
            if i + 1 < length and pattern[i + 1] == "*":
                if i + 2 < length and pattern[i + 2] == "/":
                    parts.append("(?:.*/)?")
                    i += 3
                else:
                    parts.append(".*")
                    i += 2
            else:
                parts.append("[^/]*")
                i += 1
        elif char == "?":
            parts.append("[^/]")
            i += 1
        elif char == "[":
            end_idx = pattern.find("]", i + 1)
            if end_idx < 0:
                parts.append(re.escape(char))
                i += 1
            else:
                body = pattern[i + 1:end_idx]
                if body.startswith("!"):
                    body = "^" + body[1:]
                parts.append(f"[{body}]")
                i = end_idx + 1
        else:
            parts.append(re.escape(char))
            i += 1
    parts.append("$")
    try:
        return re.compile("".join(parts))
    except re.error as exc:
        raise Error(f"invalid glob pattern {pattern!r}: {exc}") from exc


def glob_match(pattern: str, path: str) -> bool:
    """Matches a POSIX path against a doublestar/brace glob case-insensitively."""
    norm_path = normalize_relpath(path).lower()
    norm_pattern = normalize_relpath(pattern).lower()
    for candidate in expand_braces(norm_pattern):
        if _glob_to_regex(candidate).match(norm_path):
            return True
    return False


def matches_any(patterns: Iterable[str], path: str) -> bool:
    """Returns True if path matches at least one glob pattern."""
    return any(glob_match(pattern, path) for pattern in patterns)


def is_secret_path(path: str) -> bool:
    """Returns True if path matches built-in credential or .env secret rules."""
    if not path:
        return False
    norm = normalize_relpath(path)
    basename = pathlib.PurePosixPath(norm).name.lower()
    if basename == ".env" or (
        basename.startswith(".env.") and basename not in ENV_TEMPLATE_NAMES
    ):
        return True
    return matches_any(SECRET_PATH_PATTERNS, norm)


def is_provider_ignored_root(path: str) -> bool:
    """Returns True if path starts with a noisy repository-root directory."""
    norm = normalize_relpath(path)
    if "/" not in norm:
        return False
    first_segment = norm.split("/", 1)[0]
    return first_segment in PROVIDER_IGNORE_ROOT_DIRS


def _run_git(
    repo: pathlib.Path,
    args: Sequence[str],
    *,
    allow_nonzero: bool = False,
) -> subprocess.CompletedProcess[bytes]:
    """Executes a Git command safely without shell interpolation."""
    cmd = ["git", "--no-pager", "-C", str(repo), *args]
    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            check=False,
        )
    except OSError as exc:
        raise Error(f"failed to execute git ({cmd!r}): {exc}") from exc
    if proc.returncode != 0 and not allow_nonzero:
        stderr_text = proc.stderr.decode("utf-8", errors="replace").strip()
        raise Error(f"git {' '.join(args)} failed (exit {proc.returncode}): {stderr_text}")
    return proc


def _resolve_repo_root(repo: pathlib.Path) -> pathlib.Path:
    """Resolves the canonical Git repository top-level directory."""
    proc = _run_git(repo, ["rev-parse", "--show-toplevel"])
    top = proc.stdout.decode("utf-8", errors="replace").strip()
    if not top:
        raise Error(f"could not determine Git top-level for {repo}")
    return pathlib.Path(top).resolve()


def _has_head(repo: pathlib.Path) -> bool:
    """Returns True if HEAD resolves to a commit."""
    proc = _run_git(repo, ["rev-parse", "--verify", "HEAD^{commit}"], allow_nonzero=True)
    return proc.returncode == 0


def _resolve_commit(repo: pathlib.Path, ref: str) -> str:
    """Resolves a Git ref to a full 40-character commit SHA."""
    proc = _run_git(repo, ["rev-parse", "--verify", f"{ref}^{{commit}}"])
    return proc.stdout.decode("utf-8", errors="replace").strip()


def _parse_numstat_z(raw: bytes) -> dict[str, tuple[int, int, bool]]:
    """Parses `git diff --numstat -z` output into path -> (ins, dels, is_binary)."""
    stats: dict[str, tuple[int, int, bool]] = {}
    tokens = raw.split(b"\x00")
    idx = 0
    total = len(tokens)
    while idx < total:
        token = tokens[idx]
        if not token:
            idx += 1
            continue
        parts = token.split(b"\t")
        if len(parts) < 3:
            idx += 1
            continue
        ins_raw, del_raw, path_raw = parts[0], parts[1], parts[2]
        is_binary = ins_raw == b"-" or del_raw == b"-"
        insertions = 0 if is_binary else int(ins_raw)
        deletions = 0 if is_binary else int(del_raw)
        if not path_raw and idx + 2 < total:
            new_path = tokens[idx + 2].decode("utf-8", errors="replace")
            idx += 3
        else:
            new_path = path_raw.decode("utf-8", errors="replace")
            idx += 1
        stats[normalize_relpath(new_path)] = (insertions, deletions, is_binary)
    return stats


def _parse_name_status_z(
    raw: bytes,
    numstats: Mapping[str, tuple[int, int, bool]],
) -> list[DiffEntry]:
    """Parses `git diff --name-status -z` output paired with numstat counts."""
    entries: list[DiffEntry] = []
    tokens = raw.split(b"\x00")
    idx = 0
    total = len(tokens)
    while idx < total:
        token = tokens[idx]
        if not token:
            idx += 1
            continue
        status_code = token.decode("utf-8", errors="replace")
        if status_code.startswith(("R", "C")):
            if idx + 2 >= total:
                break
            old_path = normalize_relpath(tokens[idx + 1].decode("utf-8", errors="replace"))
            new_path = normalize_relpath(tokens[idx + 2].decode("utf-8", errors="replace"))
            idx += 3
        else:
            if idx + 1 >= total:
                break
            new_path = normalize_relpath(tokens[idx + 1].decode("utf-8", errors="replace"))
            old_path = new_path
            idx += 2
        ins, dels, is_binary = numstats.get(new_path, (0, 0, False))
        is_deleted = status_code.startswith("D")
        status_label = {
            "A": "added",
            "M": "modified",
            "D": "deleted",
            "T": "typechange",
        }.get(status_code[:1], "renamed" if status_code.startswith("R") else "copied" if status_code.startswith("C") else status_code)
        entries.append(
            DiffEntry(
                path=new_path,
                old_path=old_path,
                status=status_label,
                insertions=ins,
                deletions=dels,
                is_binary=is_binary,
                is_deleted=is_deleted,
            )
        )
    return entries


def _is_file_binary(file_path: pathlib.Path) -> bool:
    """Checks whether a local file contains NUL bytes in its first 8 KiB."""
    try:
        with file_path.open("rb") as handle:
            chunk = handle.read(8192)
    except OSError:
        return False
    return b"\x00" in chunk


def _count_file_lines(file_path: pathlib.Path) -> int:
    """Counts text lines in an untracked file."""
    try:
        with file_path.open("rb") as handle:
            data = handle.read()
    except OSError:
        return 0
    if not data:
        return 0
    return data.count(b"\n") + (0 if data.endswith(b"\n") else 1)


def _validate_ref_flags(
    *,
    from_ref: str | None,
    to_ref: str | None,
    commit_ref: str | None,
) -> None:
    """Validates mutual exclusivity of --commit and --from/--to flags."""
    if commit_ref and (from_ref or to_ref):
        raise Error("--commit cannot be combined with --from/--to")
    if to_ref and not from_ref:
        raise Error("--to requires --from")


def _collect_diff_entries(
    repo: pathlib.Path,
    *,
    from_ref: str | None,
    to_ref: str | None,
    commit_ref: str | None,
) -> tuple[dict[str, str | None], list[DiffEntry]]:
    """Collects comparison metadata and DiffEntry list for workspace/range/commit mode."""
    _validate_ref_flags(from_ref=from_ref, to_ref=to_ref, commit_ref=commit_ref)

    if commit_ref:
        commit_sha = _resolve_commit(repo, commit_ref)
        parent_proc = _run_git(repo, ["rev-parse", "--verify", f"{commit_sha}^1^{{commit}}"], allow_nonzero=True)
        base_sha = parent_proc.stdout.decode("utf-8", errors="replace").strip() if parent_proc.returncode == 0 else EMPTY_TREE_SHA
        diff_args = ["diff", "--no-ext-diff", "--no-textconv", "-M", base_sha, commit_sha]
        ns_raw = _run_git(repo, [*diff_args, "--name-status", "-z"]).stdout
        num_raw = _run_git(repo, [*diff_args, "--numstat", "-z"]).stdout
        entries = _parse_name_status_z(ns_raw, _parse_numstat_z(num_raw))
        meta: dict[str, str | None] = {
            "mode": "commit",
            "from": base_sha,
            "to": commit_sha,
            "commit": commit_sha,
            "merge_base": base_sha,
        }
        return meta, entries

    if from_ref:
        resolved_from = _resolve_commit(repo, from_ref)
        resolved_to = _resolve_commit(repo, to_ref or "HEAD")
        mb_proc = _run_git(repo, ["merge-base", resolved_from, resolved_to])
        merge_base = mb_proc.stdout.decode("utf-8", errors="replace").strip()
        diff_args = ["diff", "--no-ext-diff", "--no-textconv", "-M", merge_base, resolved_to]
        ns_raw = _run_git(repo, [*diff_args, "--name-status", "-z"]).stdout
        num_raw = _run_git(repo, [*diff_args, "--numstat", "-z"]).stdout
        entries = _parse_name_status_z(ns_raw, _parse_numstat_z(num_raw))
        meta = {
            "mode": "range",
            "from": resolved_from,
            "to": resolved_to,
            "commit": None,
            "merge_base": merge_base,
        }
        return meta, entries

    has_head = _has_head(repo)
    base_target = _resolve_commit(repo, "HEAD") if has_head else EMPTY_TREE_SHA
    diff_args = ["diff", "--no-ext-diff", "--no-textconv", "-M", base_target]
    ns_raw = _run_git(repo, [*diff_args, "--name-status", "-z"]).stdout
    num_raw = _run_git(repo, [*diff_args, "--numstat", "-z"]).stdout
    entries = _parse_name_status_z(ns_raw, _parse_numstat_z(num_raw))

    untracked_raw = _run_git(repo, ["ls-files", "--others", "--exclude-standard", "-z"]).stdout
    for raw_path in untracked_raw.split(b"\x00"):
        if not raw_path:
            continue
        rel = normalize_relpath(raw_path.decode("utf-8", errors="replace"))
        disk_path = repo / rel
        if disk_path.is_symlink():
            try:
                resolved = disk_path.resolve(strict=True)
            except OSError:
                continue
            if not resolved.is_relative_to(repo) or not resolved.is_file():
                continue
        elif not disk_path.is_file():
            continue
        if is_provider_ignored_root(rel) or is_secret_path(rel):
            is_bin = False
            lines = 0
        else:
            is_bin = _is_file_binary(disk_path)
            lines = 0 if is_bin else _count_file_lines(disk_path)
        entries.append(
            DiffEntry(
                path=rel,
                old_path=rel,
                status="untracked",
                insertions=lines,
                deletions=0,
                is_binary=is_bin,
                is_deleted=False,
                is_untracked=True,
            )
        )

    meta = {
        "mode": "workspace",
        "from": base_target if has_head else None,
        "to": None,
        "commit": None,
        "merge_base": base_target if has_head else None,
        "unborn_head": "true" if not has_head else "false",
    }
    return meta, entries


def _estimate_entry_diff_tokens(
    repo: pathlib.Path,
    meta: Mapping[str, str | None],
    entry: DiffEntry,
) -> int:
    """Estimates raw diff token count (conservative ~4 bytes/token) for size gate."""
    if entry.is_untracked:
        disk_path = repo / entry.path
        try:
            size = disk_path.stat().st_size
        except OSError as exc:
            raise Error(f"cannot stat untracked file {entry.path}: {exc}") from exc
        return size // 4
    base_ref = meta.get("merge_base") or EMPTY_TREE_SHA
    to_ref = meta.get("to")
    cmd = ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "-M", base_ref]
    if to_ref:
        cmd.append(to_ref)
    if entry.old_path and entry.old_path != entry.path:
        cmd.extend(["--", entry.old_path, entry.path])
    else:
        cmd.extend(["--", entry.path])
    proc = _run_git(repo, cmd, allow_nonzero=False)
    return len(proc.stdout) // 4


def _looks_like_rule_file_ref(text: str) -> bool:
    """Returns True if a rule value points to a .md/.txt/.markdown file."""
    if "\n" in text or " " in text or not text.strip():
        return False
    return pathlib.PurePosixPath(text).suffix.lower() in ALLOWED_RULE_REF_EXTS


def _read_rule_file_safe(
    candidate: pathlib.Path,
    confine_root: pathlib.Path | None,
) -> str:
    """Reads a rule file enforcing symlink confinement, extension allowlist, and 512 KiB cap."""
    try:
        resolved = candidate.resolve(strict=True)
    except OSError as exc:
        raise Error(f"cannot resolve rule file {candidate}: {exc}") from exc
    if confine_root is not None and not resolved.is_relative_to(confine_root):
        raise Error(f"rule file escapes repository root: {candidate}")
    if resolved.suffix.lower() not in ALLOWED_RULE_REF_EXTS:
        raise Error(f"unsupported rule file extension: {resolved.suffix}")
    if not resolved.is_file():
        raise Error(f"expected regular rule file: {resolved}")
    try:
        size = resolved.stat().st_size
        if size > MAX_RULE_FILE_BYTES:
            raise Error(f"rule file exceeds {MAX_RULE_FILE_BYTES} bytes: {resolved}")
        return resolved.read_text(encoding="utf-8").rstrip("\n")
    except (OSError, UnicodeDecodeError) as exc:
        raise Error(f"cannot read rule file {candidate}: {exc}") from exc


def _parse_glob_list_field(raw_data: Mapping[str, object], key: str, file_path: pathlib.Path) -> tuple[str, ...]:
    """Validates that an optional rule.json include/exclude field is a list of strings."""
    raw = raw_data.get(key)
    if raw is None:
        return ()
    if not isinstance(raw, list) or not all(isinstance(item, str) for item in raw):
        raise Error(f"rule layer {file_path}: {key!r} must be a JSON array of strings")
    return tuple(raw)


def _load_rule_layer(
    name: str,
    file_path: pathlib.Path,
    *,
    base_dir: pathlib.Path,
    confine_root: pathlib.Path | None,
    missing_ok: bool,
) -> RuleLayer | None:
    """Loads one rule.json layer safely with strict schema and symlink validation."""
    if not file_path.exists() and not file_path.is_symlink():
        if missing_ok:
            return None
        raise Error(f"rule file not found: {file_path}")
    try:
        resolved = file_path.resolve(strict=True)
    except OSError as exc:
        raise Error(f"cannot resolve rule file {file_path}: {exc}") from exc
    if confine_root is not None and not resolved.is_relative_to(confine_root):
        raise Error(f"project rule file escapes repository root: {file_path}")
    try:
        raw_data = json.loads(resolved.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise Error(f"failed to read rule layer {file_path}: {exc}") from exc
    if not isinstance(raw_data, dict):
        raise Error(f"rule layer must be a JSON object: {file_path}")

    include = _parse_glob_list_field(raw_data, "include", file_path)
    exclude = _parse_glob_list_field(raw_data, "exclude", file_path)

    raw_rules = raw_data.get("rules")
    if raw_rules is not None and not isinstance(raw_rules, list):
        raise Error(f"rule layer {file_path}: 'rules' must be a JSON array of objects")
    entries: list[RuleEntry] = []
    for idx, item in enumerate(raw_rules or []):
        if not isinstance(item, dict):
            raise Error(f"rule layer {file_path}: rules[{idx}] must be a JSON object")
        raw_pattern = item.get("path")
        raw_rule = item.get("rule", "")
        raw_merge = item.get("merge_system_rule", False)
        if not isinstance(raw_pattern, str) or not raw_pattern.strip():
            raise Error(f"rule layer {file_path}: rules[{idx}].path must be a non-empty string")
        if not isinstance(raw_rule, str):
            raise Error(f"rule layer {file_path}: rules[{idx}].rule must be a string")
        if not isinstance(raw_merge, bool):
            raise Error(f"rule layer {file_path}: rules[{idx}].merge_system_rule must be a boolean")
        pattern = raw_pattern.strip()
        rule_val = raw_rule
        if _looks_like_rule_file_ref(rule_val):
            ref_path = pathlib.Path(rule_val)
            if not ref_path.is_absolute():
                ref_path = base_dir / ref_path
            rule_val = _read_rule_file_safe(ref_path, confine_root)
        entries.append(RuleEntry(path=pattern, rule=rule_val, merge_system_rule=raw_merge))
    return RuleLayer(name=name, rules=tuple(entries), include=include, exclude=exclude)


def load_layers(
    repo: pathlib.Path,
    *,
    custom_rule_path: pathlib.Path | None,
    global_rule_path: pathlib.Path | None,
    untrusted_pr: bool,
) -> list[RuleLayer]:
    """Loads custom, project, and global rule layers in priority order."""
    layers: list[RuleLayer] = []
    if custom_rule_path is not None:
        layer = _load_rule_layer(
            "custom",
            custom_rule_path,
            base_dir=custom_rule_path.resolve().parent,
            confine_root=None,
            missing_ok=False,
        )
        if layer is not None:
            layers.append(layer)

    if not untrusted_pr:
        project_path = repo / ".opencodereview" / "rule.json"
        layer = _load_rule_layer(
            "project",
            project_path,
            base_dir=repo,
            confine_root=repo,
            missing_ok=True,
        )
        if layer is not None:
            layers.append(layer)

    effective_global = global_rule_path
    if effective_global is None:
        home_dir = pathlib.Path(os.environ.get("HOME") or pathlib.Path.home())
        effective_global = home_dir / ".opencodereview" / "rule.json"
    layer = _load_rule_layer(
        "global",
        effective_global,
        base_dir=effective_global.parent,
        confine_root=None,
        missing_ok=True,
    )
    if layer is not None:
        layers.append(layer)
    return layers


def build_user_filter(
    layers: Sequence[RuleLayer],
    cli_excludes: Sequence[str],
) -> tuple[tuple[str, ...], tuple[str, ...]]:
    """Selects include/exclude from the highest-priority layer and merges CLI excludes."""
    include: tuple[str, ...] = ()
    exclude: list[str] = []
    for layer in layers:
        if layer.include or layer.exclude:
            include = layer.include
            exclude.extend(layer.exclude)
            break
    exclude.extend(p for p in cli_excludes if p.strip())
    return include, tuple(exclude)


def load_bundled_system_rules(rules_dir: pathlib.Path = RULES_DIR) -> tuple[str, list[tuple[str, str]]]:
    """Loads the 15 bundled core language/format rules from references/rules/."""
    default_path = rules_dir / "default.md"
    if not default_path.is_file():
        raise Error(f"bundled default rule missing: {default_path}")
    default_rule = default_path.read_text(encoding="utf-8").rstrip("\n")
    ordered: list[tuple[str, str]] = []
    for pattern, filename in BUNDLED_SYSTEM_RULE_MAP:
        doc_path = rules_dir / filename
        if not doc_path.is_file():
            raise Error(f"bundled rule missing: {doc_path}")
        ordered.append((pattern, doc_path.read_text(encoding="utf-8").rstrip("\n")))
    return default_rule, ordered


def _resolve_system_rule(
    path: str,
    default_rule: str,
    ordered_rules: Sequence[tuple[str, str]],
) -> ResolvedRule:
    """Resolves a path against the bundled 15-rule system layer."""
    for pattern, text in ordered_rules:
        if glob_match(pattern, path):
            return ResolvedRule(source="system", pattern=pattern, rule=text)
    return ResolvedRule(source="system", pattern="default", rule=default_rule)


def _merge_system_and_user(system_text: str, user_text: str) -> str:
    """Combines system and user rules using OpenCodeReview's canonical merge layout."""
    if not system_text:
        return user_text
    if not user_text:
        return system_text
    return (
        "## System-Specific Rules (Mandatory)\n\n"
        f"{system_text}\n\n"
        "---\n\n"
        "## User-Specific Rules (Mandatory)\n\n"
        f"{user_text}"
    )


def resolve_rule_for_path(
    path: str,
    layers: Sequence[RuleLayer],
    default_rule: str,
    ordered_rules: Sequence[tuple[str, str]],
) -> ResolvedRule:
    """Resolves the winning rule across custom > project > global > bundled system layers."""
    for layer in layers:
        for entry in layer.rules:
            if not entry.rule and not entry.merge_system_rule:
                continue
            if glob_match(entry.path, path):
                if entry.merge_system_rule:
                    sys_res = _resolve_system_rule(path, default_rule, ordered_rules)
                    merged = _merge_system_and_user(sys_res.rule, entry.rule)
                    return ResolvedRule(source=layer.name, pattern=entry.path, rule=merged)
                return ResolvedRule(source=layer.name, pattern=entry.path, rule=entry.rule)
    return _resolve_system_rule(path, default_rule, ordered_rules)


def classify_file_exclusion(
    entry: DiffEntry,
    *,
    user_include: Sequence[str],
    user_exclude: Sequence[str],
    max_tokens: int,
    diff_tokens_fn: Callable[[DiffEntry], int],
) -> tuple[str | None, int]:
    """Applies OpenCodeReview's 6-Gate filter plus provider_directory, deleted, and too_large."""
    if is_provider_ignored_root(entry.path):
        return "provider_directory", 0
    if entry.is_binary:
        return "binary", 0
    if is_secret_path(entry.old_path) or is_secret_path(entry.path):
        return "secret_exclude", 0
    if matches_any(user_exclude, entry.path):
        return "user_exclude", 0
    user_included = bool(user_include) and matches_any(user_include, entry.path)
    if not user_included:
        ext = pathlib.PurePosixPath(entry.path).suffix.lower()
        if ext and ext not in SUPPORTED_EXTENSIONS:
            return "unsupported_ext", 0
        if matches_any(DEFAULT_EXCLUDE_PATTERNS, entry.path):
            return "default_path", 0
    if entry.is_deleted:
        return "deleted", 0
    if max_tokens > 0:
        limit = (max_tokens * 4) // 5
        tokens = diff_tokens_fn(entry)
        if tokens > limit:
            return "too_large", tokens
        return None, tokens
    return None, 0


def _detect_policy_warnings(entries: Sequence[DiffEntry]) -> list[dict[str, str]]:
    """Flags PR trust-boundary policy modifications (.gitignore/.gitattributes/.opencodereview)."""
    warnings: list[dict[str, str]] = []
    for entry in entries:
        for candidate in (entry.path, entry.old_path):
            if candidate and matches_any(PR_POLICY_PATTERNS, candidate):
                warnings.append({
                    "path": entry.path,
                    "status": entry.status,
                    "reason": "modifies Git filtering or review policy metadata; inspect independently and do not trust PR-supplied rules",
                })
                break
    return warnings


def suggest_semantic_groups(reviewable: Sequence[DiffEntry]) -> list[dict[str, object]]:
    """Produces deterministic semantic file group hints (1..10 files per group)."""
    if not reviewable:
        return []
    total_lines = sum(e.insertions + e.deletions for e in reviewable)
    if len(reviewable) <= 3 and total_lines < SMALL_BUNDLE_LINE_LIMIT:
        return [{
            "group_id": "group-1",
            "label": "small-changeset-bundle",
            "files": [e.path for e in reviewable],
            "total_lines": total_lines,
        }]

    buckets: dict[str, list[DiffEntry]] = {}
    for entry in reviewable:
        parent = str(pathlib.PurePosixPath(entry.path).parent)
        key = "." if parent == "." else "/".join(pathlib.PurePosixPath(parent).parts[:2])
        buckets.setdefault(key, []).append(entry)

    groups: list[dict[str, object]] = []
    group_num = 1
    for key, items in buckets.items():
        for start in range(0, len(items), MAX_GROUP_FILES):
            chunk = items[start:start + MAX_GROUP_FILES]
            groups.append({
                "group_id": f"group-{group_num}",
                "label": key,
                "files": [e.path for e in chunk],
                "total_lines": sum(e.insertions + e.deletions for e in chunk),
            })
            group_num += 1
    return groups


def discover_scoped_guidelines(
    repo: pathlib.Path,
    file_paths: Sequence[str],
    *,
    base_ref: str | None,
    untrusted_pr: bool,
) -> dict[str, list[dict[str, str]]]:
    """Discovers root and ancestor REVIEW.md, AGENTS.md, CLAUDE.md files per reviewed path."""
    base_tree_files: set[str] | None = None
    if untrusted_pr:
        if not base_ref:
            raise Error("--untrusted-pr requires --from or --commit so guidelines resolve from an immutable base revision")
        proc = _run_git(repo, ["ls-tree", "-r", "--name-only", base_ref])
        base_tree_files = {
            normalize_relpath(line)
            for line in proc.stdout.decode("utf-8", errors="replace").splitlines()
            if line.strip()
        }

    scoped: dict[str, list[dict[str, str]]] = {}
    for raw in file_paths:
        rel = normalize_relpath(raw)
        posix_rel = pathlib.PurePosixPath(rel)
        if ".." in posix_rel.parts:
            raise Error(f"path traversal not allowed in file path: {raw}")
        parents = list(posix_rel.parents)
        parents.reverse()
        found: list[dict[str, str]] = []
        for parent in parents:
            prefix = "" if str(parent) == "." else f"{parent}/"
            for name in GUIDELINE_FILENAMES:
                candidate_rel = f"{prefix}{name}"
                if untrusted_pr:
                    if base_tree_files is not None and candidate_rel in base_tree_files:
                        found.append({
                            "path": candidate_rel,
                            "source": f"base:{base_ref}",
                        })
                    continue
                candidate_path = repo / candidate_rel
                if not candidate_path.exists() and not candidate_path.is_symlink():
                    continue
                try:
                    resolved = candidate_path.resolve(strict=True)
                except OSError:
                    continue
                if resolved.is_relative_to(repo) and resolved.is_file():
                    found.append({
                        "path": candidate_rel,
                        "source": "working-tree",
                    })
        scoped[rel] = found
    return scoped


def cmd_preview(args: argparse.Namespace) -> dict[str, object]:
    """Runs the `preview` subcommand and returns the structured JSON payload."""
    repo = _resolve_repo_root(pathlib.Path(args.repo))
    layers = load_layers(
        repo,
        custom_rule_path=pathlib.Path(args.rule) if args.rule else None,
        global_rule_path=pathlib.Path(args.global_rule) if args.global_rule else None,
        untrusted_pr=args.untrusted_pr,
    )
    cli_excludes = [p for raw in (args.exclude or []) for p in _split_glob_list(raw)]
    user_include, user_exclude = build_user_filter(layers, cli_excludes)
    meta, entries = _collect_diff_entries(
        repo,
        from_ref=args.from_ref,
        to_ref=args.to_ref,
        commit_ref=args.commit,
    )

    reviewable: list[DiffEntry] = []
    excluded: list[dict[str, object]] = []
    deleted_context: list[dict[str, object]] = []

    def token_counter(entry: DiffEntry) -> int:
        return _estimate_entry_diff_tokens(repo, meta, entry)

    for entry in entries:
        reason, _ = classify_file_exclusion(
            entry,
            user_include=user_include,
            user_exclude=user_exclude,
            max_tokens=args.max_tokens,
            diff_tokens_fn=token_counter,
        )
        if reason is None:
            reviewable.append(entry)
        else:
            record: dict[str, object] = {
                "path": entry.path,
                "status": entry.status,
                "reason": reason,
            }
            excluded.append(record)
            if reason == "deleted":
                deleted_context.append({"path": entry.path, "old_path": entry.old_path})

    checklist = [
        {
            "path": e.path,
            "status": e.status,
            "insertions": e.insertions,
            "deletions": e.deletions,
            "state": "pending",
        }
        for e in reviewable
    ]

    return {
        "schema_version": 1,
        "repo": str(repo),
        "comparison": meta,
        "untrusted_pr": args.untrusted_pr,
        "policy_warnings": _detect_policy_warnings(entries),
        "summary": {
            "total_changed": len(entries),
            "reviewable_count": len(reviewable),
            "excluded_count": len(excluded),
            "deleted_context_count": len(deleted_context),
        },
        "reviewable_files": [
            {
                "path": e.path,
                "old_path": e.old_path,
                "status": e.status,
                "insertions": e.insertions,
                "deletions": e.deletions,
            }
            for e in reviewable
        ],
        "excluded_files": excluded,
        "deleted_context_files": deleted_context,
        "suggested_groups": suggest_semantic_groups(reviewable),
        "coverage_checklist": checklist,
    }


def cmd_rules(args: argparse.Namespace) -> dict[str, object]:
    """Runs the `rules` subcommand and returns files grouped by resolved rule text."""
    _validate_ref_flags(from_ref=args.from_ref, to_ref=args.to_ref, commit_ref=args.commit)
    repo = _resolve_repo_root(pathlib.Path(args.repo))
    if not args.paths:
        raise Error("at least one file path is required for `rules`")
    layers = load_layers(
        repo,
        custom_rule_path=pathlib.Path(args.rule) if args.rule else None,
        global_rule_path=pathlib.Path(args.global_rule) if args.global_rule else None,
        untrusted_pr=args.untrusted_pr,
    )
    default_rule, ordered_rules = load_bundled_system_rules()

    grouped: dict[tuple[str, str, str], list[str]] = {}
    for raw_path in args.paths:
        norm = normalize_relpath(raw_path)
        resolved = resolve_rule_for_path(norm, layers, default_rule, ordered_rules)
        key = (resolved.source, resolved.pattern, resolved.rule)
        grouped.setdefault(key, []).append(norm)

    rule_groups = [
        {
            "source": source,
            "pattern": pattern,
            "files": files,
            "rule": rule_text,
        }
        for (source, pattern, rule_text), files in grouped.items()
    ]

    base_ref: str | None = None
    if args.from_ref:
        base_ref = _resolve_commit(repo, args.from_ref)
    elif args.commit:
        commit_sha = _resolve_commit(repo, args.commit)
        parent_proc = _run_git(repo, ["rev-parse", "--verify", f"{commit_sha}^1^{{commit}}"], allow_nonzero=True)
        base_ref = parent_proc.stdout.decode("utf-8", errors="replace").strip() if parent_proc.returncode == 0 else EMPTY_TREE_SHA
    scoped = discover_scoped_guidelines(
        repo,
        args.paths,
        base_ref=base_ref,
        untrusted_pr=args.untrusted_pr,
    )
    return {
        "schema_version": 1,
        "repo": str(repo),
        "untrusted_pr": args.untrusted_pr,
        "rule_groups": rule_groups,
        "scoped_guidelines": scoped,
    }


def _add_shared_args(parser: argparse.ArgumentParser) -> None:
    """Registers flags shared by `preview` and `rules`."""
    parser.add_argument("--repo", default=".", help="Git repository path (default: cwd).")
    parser.add_argument("--from", dest="from_ref", default=None, help="Source ref for range mode.")
    parser.add_argument("--to", dest="to_ref", default=None, help="Target ref for range mode (defaults to HEAD).")
    parser.add_argument("-c", "--commit", default=None, help="Single commit SHA for commit mode.")
    parser.add_argument("--rule", default=None, help="Custom rule.json path (layer 1, highest priority).")
    parser.add_argument("--global-rule", default=None, help="Override ~/.opencodereview/rule.json path (layer 3).")
    parser.add_argument(
        "--untrusted-pr",
        action="store_true",
        help="Ignore project .opencodereview/rule.json and resolve REVIEW.md/AGENTS.md/CLAUDE.md strictly from --from or --commit base ref.",
    )


def build_parser() -> argparse.ArgumentParser:
    """Builds the CLI argument parser."""
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)

    p_preview = sub.add_parser("preview", help="Run 6-Gate file selection and build coverage checklist.")
    _add_shared_args(p_preview)
    p_preview.add_argument(
        "--exclude",
        action="append",
        default=[],
        help="Comma-separated exclude globs (repeatable).",
    )
    p_preview.add_argument(
        "--max-tokens",
        type=int,
        default=DEFAULT_MAX_TOKENS,
        help="Prompt token ceiling for 80%% too_large gate (0 disables; default: 200000).",
    )

    p_rules = sub.add_parser("rules", help="Resolve 4-layer rules and scoped project guidelines.")
    _add_shared_args(p_rules)
    p_rules.add_argument("paths", nargs="+", help="Repository-relative file paths to resolve.")
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    """CLI entry point returning 0 on success, 1 on scaffold error."""
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        payload = cmd_preview(args) if args.command == "preview" else cmd_rules(args)
    except Error as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False, indent=2), file=sys.stderr)
        return 1
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
