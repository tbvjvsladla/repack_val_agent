#!/usr/bin/env bash
# Test argv and cwd without launching an agent or using credentials.
set -euo pipefail
cd -- "$(dirname -- "$0")/.."
launcher="$PWD/scripts/e2e.sh"
tmp=$(mktemp -d)
trap 'rm -f -- "$tmp"/{claude,codex,agy}; rmdir -- "$tmp"' EXIT
for cli in codex claude agy; do
    cat > "$tmp/$cli" <<'STUB'
#!/usr/bin/env bash
printf '<%s>' "${0##*/}" "$@"
exit 17
STUB
    chmod +x "$tmp/$cli"
done
export PATH="$tmp:$PATH"

check_launch() {
    local cli=$1 expected=$2 status=0 result
    result=$(bash "$launcher" "$cli" '한글 공백' '' '*') || status=$?
    [[ $status == 17 && $result == "<$cli>${expected}<한글 공백><><*>" ]]
}
check_rejected() {
    local status=0
    bash "$launcher" "$@" 2>/dev/null || status=$?
    [[ $status == 2 ]]
}
check_launch codex '<--dangerously-bypass-approvals-and-sandbox>'
check_launch claude '<--permission-mode><auto>'
if [[ -f "$PWD/.agents/agy-settings.local.json" ]]; then
    check_launch agy '<--settings><.agents/agy-settings.local.json>'
else
    check_launch agy '<--mode><auto>'
fi
check_rejected
check_rejected unknown
check_rejected codex exec --cd /tmp
check_rejected codex -C/tmp
(cd "$tmp" && check_rejected claude)
echo 'E2E launcher checks passed'
