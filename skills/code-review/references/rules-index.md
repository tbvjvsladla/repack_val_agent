# Review Rules & 6-Gate File Filter Reference

Reference for `scripts/review_scaffold.py` (`preview` and `rules`), adapted from `alibaba/open-code-review` (`v1.15.2`, Apache-2.0).

## 6-Gate File Filter Order (`preview`)

Every changed or untracked file passes through deterministic gates in strict order:

| Order | Gate / Reason | Behavior | Overridable by `include`? |
|---|---|---|---|
| 0 | `provider_directory` | Repository-root noisy dirs (`.idea`, `.vscode`, `.svn`, `.git`, `vendor`, `node_modules`, `target`, `.happypack`, `.cachefile`, `_packages`, `rpm`) | No |
| 1 | `binary` | Binary diff (`-` numstat) or NUL byte in untracked file | No |
| 2 | `secret_exclude` | Built-in secret paths (`**/.ssh/**`, `**/id_{rsa,dsa,ecdsa,ed25519}`, `**/.netrc`, `**/_netrc`, `**/.npmrc`, `**/.pypirc`, `**/.dockercfg`, plus `.env` and `.env.*` except `.env.example`/`.sample`/`.template`), checked on both old and new paths | No |
| 3 | `user_exclude` | Exclude patterns from the highest-priority `rule.json` layer that defines `include` or `exclude`, merged with `--exclude` CLI globs (brace-aware comma splitting) | No |
| 4 | `user_include` | Include patterns from that same highest-priority `rule.json` layer — **immediately keeps** matching files, bypassing Gates 5 and 6 | — |
| 5 | `unsupported_ext` | Extension not in OpenCodeReview's supported source/config allowlist (extensionless files pass) | Yes |
| 6 | `default_path` | Built-in test, snapshot, generated, lockfile, cache, and nested dependency/build output patterns (`dist`, `.next`, `.gradle`, `__pycache__`, `.venv`, `*_test.*`, etc.) | Yes |
| Post | `deleted` | File deleted on new side — excluded from new-line review but retained in `deleted_context_files` for old-side interface/caller analysis | No |
| Post | `too_large` | Estimated raw diff tokens exceed 80% of `--max-tokens` (default `200000`; `0` disables) | No |

## 4-Layer Rule Priority Chain (`rules`)

For each file path, layers are evaluated in order; the first matching glob wins (case-insensitive doublestar `**` and `{a,b}` brace expansion):

| Priority | Source | Location | Notes |
|---|---|---|---|
| 1 (highest) | `custom` | `--rule <path>` | CLI override; always wins when matched |
| 2 | `project` | `<repo>/.opencodereview/rule.json` | Confined inside canonical repo root; **omitted** under `--untrusted-pr` |
| 3 | `global` | `~/.opencodereview/rule.json` | User-wide defaults (override with `--global-rule`) |
| 4 (lowest) | `system` | Bundled `references/rules/*.md` | 15 core language/format rules + `default.md` fallback |

### `rule.json` Format & `merge_system_rule`

```json
{
  "include": ["**/*.md"],
  "exclude": ["**/generated/**"],
  "rules": [
    {
      "path": "**/*.py",
      "rule": "Validate external inputs and never swallow exceptions silently.",
      "merge_system_rule": true
    },
    {
      "path": "src/sql/**/*.sql",
      "rule": "docs/sql-review-checklist.md"
    }
  ]
}
```

- `merge_system_rule` defaults to `false` (user rule replaces system rule). When `true`, the matched per-file system rule and the user rule are combined under `## System-Specific Rules (Mandatory)` and `## User-Specific Rules (Mandatory)`.
- A single-line `rule` value without spaces ending in `.md`, `.txt`, or `.markdown` is loaded as a file reference (regular file ≤512 KiB; for the `project` layer, symlink-resolved strictly inside the repository root).

## Bundled 15 Core Language & Format Rules (`references/rules/`)

Evaluated in the exact declaration order below before falling back to [default.md](rules/default.md). Upstream rule docs are preserved verbatim; any `file_read` or `code_search` references inside them map to the host agent's native file-read and search tools.

| Order | Glob Pattern | Bundled Rule File | Scope |
|---|---|---|---|
| 1 | `**/*.properties` | [properties.md](rules/properties.md) | i18n & Java/config properties |
| 2 | `**/package.json` | [package_json.md](rules/package_json.md) | npm manifests, dependencies & scripts |
| 3 | `**/Cargo.toml` | [cargo_toml.md](rules/cargo_toml.md) | Rust Cargo manifests & feature flags |
| 4 | `**/*.{json,json5,jsonc}` | [json.md](rules/json.md) | JSON / JSON5 / JSONC config files |
| 5 | `.github/workflows/**/*.{yaml,yml}` | [github_workflows.md](rules/github_workflows.md) | GitHub Actions security & workflow correctness |
| 6 | `**/*.{yaml,yml}` | [yaml.md](rules/yaml.md) | Generic YAML configuration |
| 7 | `**/*.java` | [java.md](rules/java.md) | Java correctness, concurrency & null safety |
| 8 | `**/*.go` | [go.md](rules/go.md) | Go error handling, goroutines, context & defer |
| 9 | `**/*.{ts,js,tsx,jsx,mjs,cjs,mts,cts}` | [ts_js_tsx_jsx.md](rules/ts_js_tsx_jsx.md) | TypeScript / JavaScript / React |
| 10 | `**/*.rs` | [rust.md](rules/rust.md) | Rust ownership, unsafe, async & error handling |
| 11 | `**/*.{cpp,cc,cxx,hpp,hxx}` | [cpp.md](rules/cpp.md) | C++ memory, RAII, concurrency & UB |
| 12 | `**/*.c` | [c.md](rules/c.md) | C buffers, pointers, leaks & integer overflow |
| 13 | `**/*.{py,pyi,ipynb}` | [python.md](rules/python.md) | Python typing, resources, exceptions & security |
| 14 | `**/*.sql` | [sql.md](rules/sql.md) | SQL queries, migrations, indexes & injection |
| 15 | _(fallback)_ | [default.md](rules/default.md) | General correctness, security, perf, maintainability & tests |

## Scoped Repository Guidelines (Claude Layer)

Alongside the 4-layer rule chain, `review_scaffold.py rules` collects every `REVIEW.md`, `AGENTS.md`, and `CLAUDE.md` from the repository root down to each reviewed file's directory:
- In normal local mode, discovered files are verified to resolve inside the repository root (`source: "working-tree"`).
- Under `--untrusted-pr`, all three guideline files are resolved fail-closed from `--from <base>` (or `--commit` parent) via `git ls-tree` (`source: "base:<sha>"`), preventing PR-injected prompt instructions from affecting review behavior.
