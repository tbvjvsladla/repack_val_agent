# Provenance, Adaptation & Dependencies

This skill is a host-contained, inner-harness-neutral (Codex, Claude Code, Antigravity CLI) hybrid code review skill combining two Apache-2.0 upstream projects. Both upstreams use the Apache-2.0 license; the original [LICENSE](../LICENSE) is preserved unchanged.

## Upstream Lineage

### 1. Primary Axis — OpenCodeReview (Alibaba Group)
- **Repository**: https://github.com/alibaba/open-code-review
- **Snapshot analyzed**: `42808948` (`v1.15.2` + 2 commits, Apache-2.0, Copyright 2026 Alibaba / open-code-review Contributors)
- **Adopted architecture & contracts**:
  - Delegation-mode philosophy: deterministic engineering scaffolding separated from host-agent LLM reasoning.
  - 6-Gate file selection (`internal/agent/selection.go`), `provider_directory` (`internal/diff/git.go`), `deleted` old-side retention, and `too_large` token ceiling, re-implemented in zero-dependency Python 3 stdlib (`scripts/review_scaffold.py`).
  - Mandatory `(path, status)` coverage accounting (`total_files`, `reviewed_files`, `skipped_files`, `coverage_rate`).
  - 4-layer rule priority chain (`--rule` > `<repo>/.opencodereview/rule.json` > `~/.opencodereview/rule.json` > bundled system rules) with `merge_system_rule` and symlink-confined file references (`internal/config/rules/system_rules.go`).
  - 15 core language/format rule documents copied verbatim from `internal/config/rules/rule_docs/` into `references/rules/`.
  - Semantic file grouping (1–10 files/group), optional Round-1 planning, multi-round `confirmed_comments` injection (`low`/`medium`/`high`), strict `<review_files>` focus, and `old`/`new` dual-side comparison.
  - Asymmetric fact-check reflection (`review_filter_task_*.md`) with Ground A / Ground B removal rules and 5 Protected-Subject Vetoes.
  - Behavior & Impact Analysis (`behavior_system.md`) with concrete Before→After scenarios and `Pre-merge maintainer decisions`.
  - Host verification two-group reporting (**Reproduced** vs **Uncertain**) and PR trust-boundary policy guards (`review_pr.py`, `ASSURANCE_CASE.md`).
- **Deliberately omitted**:
  - OpenCodeReview Native mode (external `ocr` Go CLI installation, standalone OCR LLM provider configuration/API keys, JSONL session viewer, and external MCP server execution). All LLM reasoning runs through the host coding agent's existing model and subagent facility.
  - Remaining 56 niche language `rule_docs` (projects needing them can supply `.opencodereview/rule.json` or `--rule`).

### 2. Secondary Axis — Claude Code `code-review` Plugin (Anthropic)
- **Repository**: https://github.com/anthropics/claude-plugins-official (`plugins/code-review/`)
- **Installed revision**: `a7ba5b93db0c7c8d17f3f1d25853adca79598a1a`, version `1.0.1` (Apache-2.0; original README credits Boris Cherny).
- **Upstream update check (2026-12-27)**: Live check of `anthropics/claude-plugins-official/commits/main/plugins/code-review` confirmed plugin version remains `1.0.1` with latest commit on `2026-10-26` (`9780cf4`, `c905cd8`) — no open-source plugin changes since the `2026-11-03` installation. Separate Claude Code hosted documentation (`code.claude.com/docs/en/code-review`) introduced base-branch `REVIEW.md` guidance and review depth tiers, which are incorporated cleanly via `--untrusted-pr` base-ref guideline resolution and `--effort` rounds.
- **Retained contracts**:
  - PR pre-flight triage (skip closed/draft/trivial/already-reviewed unchanged PRs while still reviewing AI-authored PRs).
  - Independent directory-scoped `REVIEW.md`/`AGENTS.md`/`CLAUDE.md` compliance passes requiring exact rule quotation.
  - Fresh-context high-signal validation rejecting pre-existing issues, routine compiler/linter trivia, subjective nitpicks, and duplicate root causes.
  - Read-only default and explicit `--comment` separation with full 40-char SHA `L[start]-L[end]` GitHub links and strict committable-suggestion rules.

## Runtime Dependencies & Boundaries

- **Required for local review**: Git + Python 3.10+ (standard library only; zero `pip`/`npm` packages, zero external `ocr` binary, zero extra API keys).
- **Optional for live GitHub PRs**: authenticated `gh` CLI (and host-supported GitHub inline-comment tool when `--comment` is requested).
- **Harness neutrality**: no `.codex/agents` or single-harness tool lock-in; subagents inherit the host's configured model and reasoning effort.
- **Benchmark caveat**: combining OpenCodeReview and Claude `code-review` procedures into a host-contained workflow does not certify numeric equivalence to OpenCodeReview's Go binary on AACR-Bench or Anthropic's hosted Code Review service without an explicit comparative benchmark.

## Revision History

- `2026-11-03`: Initial project-local Codex port of Anthropic `code-review` 1.0.1.
- `2026-11-04`: Removed cross-tool orchestration guidance to preserve tool independence.
- `2026-11-14`: Made wording inner-harness neutral across Codex and Claude Code.
- `2026-12-27`: Upgraded to v2.0.0 hybrid architecture — OpenCodeReview (primary, host-contained Delegation & deterministic Python stdlib scaffold + 15 core rule docs) fused with Claude `code-review` (secondary, scoped compliance & high-signal validation) across Codex, Claude Code, and Antigravity CLI.
