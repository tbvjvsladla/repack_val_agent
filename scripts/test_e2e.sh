#!/usr/bin/env bash
# Test argv and cwd in an isolated checkout without launching an agent or using credentials.
set -euo pipefail
cd -- "$(dirname -- "$0")/.."
src_launcher="$PWD/scripts/e2e.sh"
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT

mkdir -p "$tmp/bin" "$tmp/repo/scripts"
cp "$src_launcher" "$tmp/repo/scripts/e2e.sh"
: > "$tmp/repo/AGENTS.md"

for cli in codex claude agy; do
    cat > "$tmp/bin/$cli" <<'STUB'
#!/usr/bin/env bash
printf '<%s>' "${0##*/}" "$@"
exit 17
STUB
    chmod +x "$tmp/bin/$cli"
done
export PATH="$tmp/bin:$PATH"

check_launch() {
    local cli=$1 expected=$2 status=0 result
    result=$(cd "$tmp/repo" && bash scripts/e2e.sh "$cli" '한글 공백' '' '*') || status=$?
    [[ $status == 17 && $result == "<$cli>${expected}<한글 공백><><*>" ]]
}
check_rejected() {
    local status=0
    (cd "$tmp/repo" && bash scripts/e2e.sh "$@" 2>/dev/null) || status=$?
    [[ $status == 2 ]]
}

check_launch codex '<--dangerously-bypass-approvals-and-sandbox>'
check_launch claude '<--permission-mode><auto>'

# 1. Without `.agents/agy-settings.local.json`: falls back to `--mode accept-edits`.
check_launch agy '<--mode><accept-edits>'

# 2. With `.agents/agy-settings.local.json`: passes `--settings .agents/agy-settings.local.json`.
mkdir -p "$tmp/repo/.agents"
printf '{"agentMode":"accept-edits","toolPermission":"always-proceed"}\n' > "$tmp/repo/.agents/agy-settings.local.json"
check_launch agy '<--settings><.agents/agy-settings.local.json>'

check_rejected
check_rejected unknown
check_rejected codex exec --cd /tmp
check_rejected codex -C/tmp

outside_status=0
(cd "$tmp/bin" && bash "$tmp/repo/scripts/e2e.sh" claude 2>/dev/null) || outside_status=$?
[[ $outside_status == 2 ]]

echo 'E2E launcher checks passed'
