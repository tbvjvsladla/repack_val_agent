#!/usr/bin/env bash
# Test scripts/init_harness.sh in an isolated temporary repository copy.
set -euo pipefail

cd -- "$(dirname -- "$0")/.."
src_script="$PWD/scripts/init_harness.sh"
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT

mkdir -p "$tmp/scripts" "$tmp/fake home"
cp "$src_script" "$tmp/scripts/init_harness.sh"
: > "$tmp/AGENTS.md"

# 1. Fresh clone initialization creates all five local harness & hook files cleanly
#    (even when HOME contains spaces) without "$schema" in agy settings.
(cd "$tmp" && HOME="$tmp/fake home" bash scripts/init_harness.sh >/dev/null)
[[ -f "$tmp/.codex/config.toml" ]]
[[ -f "$tmp/.codex/hooks.json" ]]
[[ -f "$tmp/.claude/settings.local.json" ]]
[[ -f "$tmp/.agents/agy-settings.local.json" ]]
[[ -f "$tmp/.agents/hooks.json" ]]

grep -Fq 'default_permissions = ":danger-full-access"' "$tmp/.codex/config.toml"
grep -Fq 'approval_policy = "never"' "$tmp/.codex/config.toml"

python3 - "$tmp/.claude/settings.local.json" "$tmp/.codex/hooks.json" "$tmp/.agents/hooks.json" \
          "$tmp/.agents/agy-settings.local.json" "$tmp/fake home" <<'PY'
import json, sys

claude = json.load(open(sys.argv[1], encoding="utf-8"))
assert claude["permissions"]["allow"] == ["Bash(cd *)"], claude
for event, subcmd in (("Stop", "stop-hook"), ("PostToolUse", "post-tool-hook"), ("PreToolUse", "pre-tool-hook")):
    group = claude["hooks"][event][0]
    if event == "PreToolUse":
        assert group["matcher"] == "*", group
    cmd = group["hooks"][0]["command"]
    assert f"{subcmd} --harness claude" in cmd and "${CLAUDE_PROJECT_DIR}/skills/progress-monitor/scripts/pm.py" in cmd, cmd

codex = json.load(open(sys.argv[2], encoding="utf-8"))
for event, subcmd in (("Stop", "stop-hook"), ("PostToolUse", "post-tool-hook"), ("PreToolUse", "pre-tool-hook")):
    group = codex["hooks"][event][0]
    if event == "PreToolUse":
        assert group["matcher"] == "*", group
    cmd = group["hooks"][0]["command"]
    assert f"{subcmd} --harness codex" in cmd and "skills/progress-monitor/scripts/pm.py" in cmd, cmd

agy_hooks = json.load(open(sys.argv[3], encoding="utf-8"))
pm_hooks = agy_hooks["progress-monitor"]
# Stop is a flat handler array
assert isinstance(pm_hooks["Stop"], list) and "hooks" not in pm_hooks["Stop"][0], pm_hooks["Stop"]
assert pm_hooks["Stop"][0]["type"] == "command", pm_hooks["Stop"]
assert "../skills/progress-monitor/scripts/pm.py stop-hook --harness agy" in pm_hooks["Stop"][0]["command"], pm_hooks["Stop"]
# PreToolUse MUST be a grouped matcher array
pre_group = pm_hooks["PreToolUse"][0]
assert pre_group["matcher"] == "*", pre_group
assert isinstance(pre_group["hooks"], list) and pre_group["hooks"][0]["type"] == "command", pre_group
assert "../skills/progress-monitor/scripts/pm.py pre-tool-hook --harness agy" in pre_group["hooks"][0]["command"], pre_group

gate_group = agy_hooks["agy-gate"]["PreToolUse"][0]
assert gate_group["matcher"] == "*", gate_group
assert "../scripts/agy_gate.py --workspace .." in gate_group["hooks"][0]["command"], gate_group

agy = json.load(open(sys.argv[4], encoding="utf-8"))
expected_home = sys.argv[5]
assert "$schema" not in agy, agy
assert agy["agentMode"] == "accept-edits", agy
assert agy["toolPermission"] == "always-proceed", agy
assert agy["enableTerminalSandbox"] is False and agy["allowNonWorkspaceAccess"] is True, agy
assert agy["artifactReviewPolicy"] == "always-proceed", agy
assert agy["permissions"]["deny"] == [
    "command(git push --force)",
    "command(git push -f)",
    "command(git push --force-with-lease)",
    "command(git reset --hard)",
    "command(git clean -f)",
    "command(git clean -fd)",
    "command(git clean -fdx)",
    "command(git filter-branch)",
    "command(git filter-repo)",
    "command(git branch -D)",
    f"write_file({expected_home}/.claude)",
    f"write_file({expected_home}/.codex)",
    f"write_file({expected_home}/.gemini)",
], agy
assert agy["permissions"]["ask"] == [
    "command(git push)",
    "command(git rebase)",
], agy
PY

# 2. If `agy` is installed, verify its native `--settings` parser accepts the
#    generated file (exit 0) and rejects a `$schema`-bearing file (negative control).
if command -v agy >/dev/null 2>&1; then
    agy --settings "$tmp/.agents/agy-settings.local.json" conversations --help >/dev/null 2>&1
    printf '{"$schema":"https://antigravity.google/schemas/v1/settings.json","agentMode":"accept-edits"}\n' > "$tmp/bad-agy.json"
    bad_status=0
    bad_out=$(agy --settings "$tmp/bad-agy.json" conversations --help 2>&1) || bad_status=$?
    [[ $bad_status -eq 1 ]]
    printf '%s\n' "$bad_out" | grep -Fq 'unknown setting "$schema"'
fi

# 3. Re-running without --force preserves existing local customizations.
printf '# custom\n' > "$tmp/.codex/config.toml"
printf '{"custom":true}\n' > "$tmp/.codex/hooks.json"
printf '{"custom":true}\n' > "$tmp/.agents/hooks.json"
printf '{"agentMode":"plan"}\n' > "$tmp/.agents/agy-settings.local.json"
(cd "$tmp" && bash scripts/init_harness.sh >/dev/null)
[[ "$(cat "$tmp/.codex/config.toml")" == "# custom" ]]
grep -Fq '"custom":true' "$tmp/.codex/hooks.json"
grep -Fq '"custom":true' "$tmp/.agents/hooks.json"
grep -Fq '"agentMode":"plan"' "$tmp/.agents/agy-settings.local.json"

# 4. Re-running with --force restores all default templates.
(cd "$tmp" && bash scripts/init_harness.sh --force >/dev/null)
grep -Fq 'approval_policy = "never"' "$tmp/.codex/config.toml"
grep -Fq 'pre-tool-hook --harness codex' "$tmp/.codex/hooks.json"
grep -Fq 'pre-tool-hook --harness agy' "$tmp/.agents/hooks.json"
grep -Fq '"toolPermission": "always-proceed"' "$tmp/.agents/agy-settings.local.json"

# 5. Rejects execution outside the repository root.
status=0
(cd "$tmp/scripts" && bash init_harness.sh 2>/dev/null) || status=$?
[[ $status -eq 2 ]]

echo 'Harness init checks passed'
