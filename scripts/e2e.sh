#!/usr/bin/env bash
# Explicit long-running session in this checkout. Codex runs without a sandbox.
set -euo pipefail

root=$(cd -- "$(dirname -- "$0")/.." && pwd -P)
if [[ $(pwd -P) != "$root" || ! -f "$root/AGENTS.md" ]]; then
    echo 'Run from the repository root.' >&2
    exit 2
fi

cli=${1:-}
if (( $# )); then shift; fi
case "$cli" in
    codex)
        for arg in "$@"; do
            case "$arg" in
                --) break ;;
                -C*|--cd|--cd=*)
                    echo 'Use the native CLI to change workspaces.' >&2
                    exit 2 ;;
            esac
        done
        exec codex --dangerously-bypass-approvals-and-sandbox "$@" ;;
    claude) exec claude --permission-mode auto "$@" ;;
    agy)
        if [[ -f "$root/.agents/agy-settings.local.json" ]]; then
            exec agy --settings .agents/agy-settings.local.json "$@"
        fi
        exec agy --mode accept-edits "$@" ;;
    *) echo 'Usage: bash scripts/e2e.sh {codex|claude|agy} [CLI arguments...]' >&2
       exit 2 ;;
esac
