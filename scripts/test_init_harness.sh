#!/usr/bin/env bash
# Test scripts/init_harness.sh in an isolated temporary repository copy.
set -euo pipefail

cd -- "$(dirname -- "$0")/.."
src_script="$PWD/scripts/init_harness.sh"
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT

mkdir -p "$tmp/scripts"
cp "$src_script" "$tmp/scripts/init_harness.sh"
: > "$tmp/AGENTS.md"

# 1. Fresh clone initialization creates all three local harness files.
(cd "$tmp" && bash scripts/init_harness.sh >/dev/null)
[[ -f "$tmp/.codex/config.toml" ]]
[[ -f "$tmp/.claude/settings.local.json" ]]
[[ -f "$tmp/.agents/agy-settings.local.json" ]]

grep -Fq 'default_permissions = ":danger-full-access"' "$tmp/.codex/config.toml"
grep -Fq 'approval_policy = "never"' "$tmp/.codex/config.toml"

python3 - "$tmp/.claude/settings.local.json" "$tmp/.agents/agy-settings.local.json" <<'PY'
import json, sys
claude = json.load(open(sys.argv[1], encoding="utf-8"))
assert claude["permissions"]["allow"] == ["Bash(cd *)"], claude
agy = json.load(open(sys.argv[2], encoding="utf-8"))
assert agy["agentMode"] == "auto", agy
assert agy["enableTerminalSandbox"] is True, agy
assert agy["toolPermission"] == "proceed-in-sandbox", agy
PY

# 2. Re-running without --force preserves existing local customizations.
printf '# custom\n' > "$tmp/.codex/config.toml"
(cd "$tmp" && bash scripts/init_harness.sh >/dev/null)
[[ "$(cat "$tmp/.codex/config.toml")" == "# custom" ]]

# 3. Re-running with --force restores the default template.
(cd "$tmp" && bash scripts/init_harness.sh --force >/dev/null)
grep -Fq 'approval_policy = "never"' "$tmp/.codex/config.toml"

# 4. Rejects execution outside the repository root.
status=0
(cd "$tmp/scripts" && bash init_harness.sh 2>/dev/null) || status=$?
[[ $status -eq 2 ]]

echo 'Harness init checks passed'
