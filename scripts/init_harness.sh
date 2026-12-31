#!/usr/bin/env bash
# Initialize local autonomous (Auto/YOLO) configs and progress-monitor hooks
# for Codex, Claude Code, and Antigravity CLI (agy).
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

Creates local autonomous-mode and progress-monitor hook configuration files (Git-ignored) for:
  - .codex/config.toml                 (Codex CLI: YOLO full-access)
  - .codex/hooks.json                  (Codex CLI: Stop, PostToolUse, PreToolUse hooks)
  - .claude/settings.local.json        (Claude Code: local allow defaults + Stop, PostToolUse, PreToolUse hooks)
  - .agents/agy-settings.local.json    (Antigravity CLI: accept-edits + always-proceed + deny/ask guardrails)
  - .agents/hooks.json                 (Antigravity CLI: progress-monitor Stop + PreToolUse hooks, and the
                                        agy-gate PreToolUse hook that applies agy-settings.local.json)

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

write_local ".codex/hooks.json" <<'EOF'
{
  "hooks": {
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "python3 -B skills/progress-monitor/scripts/pm.py stop-hook --harness codex",
            "timeout": 30
          }
        ]
      }
    ],
    "PostToolUse": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "python3 -B skills/progress-monitor/scripts/pm.py post-tool-hook --harness codex",
            "timeout": 30
          }
        ]
      }
    ],
    "PreToolUse": [
      {
        "matcher": "*",
        "hooks": [
          {
            "type": "command",
            "command": "python3 -B skills/progress-monitor/scripts/pm.py pre-tool-hook --harness codex",
            "timeout": 30
          }
        ]
      }
    ]
  }
}
EOF

write_local ".claude/settings.local.json" <<'EOF'
{
  "permissions": {
    "allow": [
      "Bash(cd *)"
    ]
  },
  "hooks": {
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "python3 -B \"${CLAUDE_PROJECT_DIR}/skills/progress-monitor/scripts/pm.py\" stop-hook --harness claude",
            "timeout": 30
          }
        ]
      }
    ],
    "PostToolUse": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "python3 -B \"${CLAUDE_PROJECT_DIR}/skills/progress-monitor/scripts/pm.py\" post-tool-hook --harness claude",
            "timeout": 30
          }
        ]
      }
    ],
    "PreToolUse": [
      {
        "matcher": "*",
        "hooks": [
          {
            "type": "command",
            "command": "python3 -B \"${CLAUDE_PROJECT_DIR}/skills/progress-monitor/scripts/pm.py\" pre-tool-hook --harness claude",
            "timeout": 30
          }
        ]
      }
    ]
  }
}
EOF

write_local ".agents/hooks.json" <<'EOF'
{
  "progress-monitor": {
    "Stop": [
      {
        "type": "command",
        "command": "python3 -B ../skills/progress-monitor/scripts/pm.py stop-hook --harness agy",
        "timeout": 30
      }
    ],
    "PreToolUse": [
      {
        "matcher": "*",
        "hooks": [
          {
            "type": "command",
            "command": "python3 -B ../skills/progress-monitor/scripts/pm.py pre-tool-hook --harness agy",
            "timeout": 30
          }
        ]
      }
    ]
  },
  "agy-gate": {
    "PreToolUse": [
      {
        "matcher": "*",
        "hooks": [
          {
            "type": "command",
            "command": "python3 -B ../scripts/agy_gate.py --workspace .. || printf '%s' '{\"reason\":\"agy_gate unavailable\"}'",
            "timeout": 10
          }
        ]
      }
    ]
  }
}
EOF

agy_rel=".agents/agy-settings.local.json"
agy_target="$root/$agy_rel"
mkdir -p -- "$(dirname -- "$agy_target")"
if [[ -e "$agy_target" && $force -eq 0 ]]; then
    printf '[keep]   %s (already exists; pass --force to overwrite)\n' "$agy_rel"
else
    python3 - "$agy_target" <<'PY'
import json
import os
import sys

home = os.path.expanduser("~")
# Do NOT include "$schema": `agy --settings` rejects unknown top-level keys.
# Use `accept-edits` + `always-proceed` + common guardrails so both Personal
# and Google Workspace / Enterprise accounts run autonomously without falling
# back to `default` (`agentMode: "auto"` is personal-account-only).
payload = {
    "agentMode": "accept-edits",
    "toolPermission": "always-proceed",
    "enableTerminalSandbox": False,
    "allowNonWorkspaceAccess": True,
    "artifactReviewPolicy": "always-proceed",
    # The same command rules as .claude/settings.json; scripts/test_agy_gate.py compares the two lists.
    "permissions": {
        "deny": [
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
            f"write_file({home}/.claude)",
            f"write_file({home}/.codex)",
            f"write_file({home}/.gemini)",
        ],
        "ask": [
            "command(git push)",
            "command(git rebase)",
        ],
    },
}
with open(sys.argv[1], "w", encoding="utf-8") as fh:
    json.dump(payload, fh, indent=2)
    fh.write("\n")
PY
    printf '[write]  %s\n' "$agy_rel"
fi

cat <<'EOF'

Harness initialization complete. Launch commands:
  - Antigravity CLI: agy                                              (or: bash scripts/e2e.sh agy)
  - Claude Code:     claude --permission-mode auto                    (or: bash scripts/e2e.sh claude)
  - Codex CLI:       codex                                            (or: bash scripts/e2e.sh codex)
EOF
