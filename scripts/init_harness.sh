#!/usr/bin/env bash
# Initialize local auto-mode configs for Codex, Claude Code, and Antigravity CLI (agy).
# Generated files are machine-local and ignored by Git (.gitignore).
set -euo pipefail

root=$(cd -- "$(dirname -- "$0")/.." && pwd -P)
if [[ $(pwd -P) != "$root" || ! -f "$root/AGENTS.md" ]]; then
    echo 'Run from the repository root.' >&2
    exit 2
fi

force=0
for arg in "$@"; do
    case "$arg" in
        --force) force=1 ;;
        -h|--help)
            cat <<'EOF'
Usage: bash scripts/init_harness.sh [--force]

Creates local auto-mode configuration files (Git-ignored) for:
  - .codex/config.toml                 (Codex CLI)
  - .claude/settings.local.json        (Claude Code)
  - .agents/agy-settings.local.json    (Antigravity CLI)

Existing files are preserved unless --force is passed.
EOF
            exit 0 ;;
        *)
            echo "Unknown argument: $arg" >&2
            echo 'Usage: bash scripts/init_harness.sh [--force]' >&2
            exit 2 ;;
    esac
done

write_local() {
    local rel=$1
    local target="$root/$rel"
    mkdir -p -- "$(dirname -- "$target")"
    if [[ -e "$target" && $force -eq 0 ]]; then
        printf '[keep]   %s (already exists; pass --force to overwrite)\n' "$rel"
        return 0
    fi
    cat > "$target"
    printf '[write]  %s\n' "$rel"
}

write_local ".codex/config.toml" <<'EOF'
# Local Codex project configuration.
default_permissions = ":danger-full-access"
approval_policy = "never"
EOF

write_local ".claude/settings.local.json" <<'EOF'
{
  "permissions": {
    "allow": [
      "Bash(cd *)"
    ]
  }
}
EOF

write_local ".agents/agy-settings.local.json" <<'EOF'
{
  "$schema": "https://antigravity.google/schemas/v1/settings.json",
  "agentMode": "auto",
  "enableTerminalSandbox": true,
  "toolPermission": "proceed-in-sandbox"
}
EOF

cat <<'EOF'

Harness initialization complete. Launch commands:
  - Antigravity CLI: agy --settings .agents/agy-settings.local.json   (or: bash scripts/e2e.sh agy)
  - Claude Code:     claude --permission-mode auto                    (or: bash scripts/e2e.sh claude)
  - Codex CLI:       codex                                            (or: bash scripts/e2e.sh codex)
EOF
