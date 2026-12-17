#!/usr/bin/env python3
"""Deterministic commit & push helper using SKILL_PAT_TOKEN (zero external deps).

Supports dry-run by default (--apply to execute), refuses force-push or detached
HEAD pushes, reads SKILL_PAT_TOKEN from process env first and envs/.env second,
and passes HTTPS credentials only via a temporary GIT_ASKPASS script (mode 0700)
deleted immediately in a finally block. Never prints secret values.
"""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
from typing import Any

PROJECT_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_ENV_FILE = PROJECT_ROOT / "envs" / ".env"
DEFAULT_TOKEN_ENV = "SKILL_PAT_TOKEN"


def parse_dotenv_key(env_file: Path, key: str) -> str | None:
    """Read a single key from a .env file without mutating os.environ."""
    if not env_file.is_file():
        return None
    for raw_line in env_file.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:].strip()
        if "=" not in line:
            continue
        k, v = line.split("=", 1)
        if k.strip() != key:
            continue
        val = v.strip()
        if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
            val = val[1:-1]
        return val if val else None
    return None


def resolve_token(token_env: str, env_file: Path) -> tuple[str | None, str | None]:
    """Return (token_value, source) with process env taking precedence."""
    from_proc = os.environ.get(token_env)
    if from_proc:
        return from_proc, f"env:{token_env}"
    from_file = parse_dotenv_key(env_file, token_env)
    if from_file:
        return from_file, f"file:{env_file}"
    return None, None


def sanitize_url(url: str) -> str:
    """Strip any embedded userinfo from an HTTP(S) remote URL before reporting."""
    if "://" not in url:
        return url
    scheme, rest = url.split("://", 1)
    if "@" in rest.split("/", 1)[0]:
        _, host_and_path = rest.split("@", 1)
        return f"{scheme}://{host_and_path}"
    return url


def redact(text: str, secret: str | None) -> str:
    if not secret:
        return text
    return text.replace(secret, "***REDACTED***")


def run_git(
    repo: Path,
    args: list[str],
    *,
    env: dict[str, str] | None = None,
) -> subprocess.CompletedProcess[str]:
    proc_env = os.environ.copy()
    proc_env["GIT_TERMINAL_PROMPT"] = "0"
    if env:
        proc_env.update(env)
    return subprocess.run(
        ["git", "-C", str(repo), *args],
        capture_output=True,
        text=True,
        env=proc_env,
        check=False,
    )


def auth_mode_for_url(url: str) -> str:
    if url.startswith("https://") or url.startswith("http://"):
        return "https-pat"
    if url.startswith("ssh://") or (":" in url and "@" in url.split(":", 1)[0]):
        return "ssh"
    return "local-or-other"


def inspect_repo(
    repo: Path,
    remote: str,
    branch: str | None,
    token_env: str,
    env_file: Path,
) -> dict[str, Any]:
    repo = repo.resolve()
    if not repo.is_dir():
        return {"ok": False, "error": f"Repository path does not exist: {repo}"}

    inside = run_git(repo, ["rev-parse", "--is-inside-work-tree"])
    if inside.returncode != 0 or inside.stdout.strip() != "true":
        return {"ok": False, "error": f"Not a git work tree: {repo}"}

    head_branch = run_git(repo, ["symbolic-ref", "--quiet", "--short", "HEAD"])
    current_branch = head_branch.stdout.strip() if head_branch.returncode == 0 else None
    target_branch = branch or current_branch

    remote_res = run_git(repo, ["remote", "get-url", remote])
    if remote_res.returncode != 0:
        return {
            "ok": False,
            "repo": str(repo),
            "branch": current_branch,
            "error": f"Remote '{remote}' not found",
        }
    remote_url = remote_res.stdout.strip()
    mode = auth_mode_for_url(remote_url)

    status_res = run_git(repo, ["status", "--porcelain"])
    dirty_lines = [l for l in status_res.stdout.splitlines() if l.strip()]

    head_sha_res = run_git(repo, ["rev-parse", "--short", "HEAD"])
    head_sha = head_sha_res.stdout.strip() if head_sha_res.returncode == 0 else None

    token, token_source = resolve_token(token_env, env_file)
    token_required = mode == "https-pat"
    ready = bool(target_branch) and (not token_required or token is not None)

    return {
        "ok": ready,
        "repo": str(repo),
        "branch": current_branch,
        "target_branch": target_branch,
        "detached_head": current_branch is None,
        "head": head_sha,
        "remote": remote,
        "remote_url": sanitize_url(remote_url),
        "auth_mode": mode,
        "token_env": token_env,
        "token_required": token_required,
        "token_found": token is not None,
        "token_source": token_source if token is not None else None,
        "dirty_count": len(dirty_lines),
        "dirty_sample": dirty_lines[:20],
    }


def make_askpass_script(token_env: str) -> Path:
    fd, raw_path = tempfile.mkstemp(prefix="git-askpass-", suffix=".sh")
    script_path = Path(raw_path)
    content = (
        "#!/usr/bin/env bash\n"
        'case "$1" in\n'
        '  *Username*) printf "%s\\n" "x-access-token" ;;\n'
        f'  *Password*) printf "%s\\n" "${{{token_env}}}" ;;\n'
        "esac\n"
    )
    os.write(fd, content.encode("utf-8"))
    os.close(fd)
    script_path.chmod(stat.S_IRWXU)
    return script_path


def cmd_check(args: argparse.Namespace) -> int:
    info = inspect_repo(
        Path(args.repo),
        args.remote,
        args.branch,
        args.token_env,
        Path(args.env_file),
    )
    print(json.dumps(info, ensure_ascii=False, indent=2))
    return 0 if info.get("ok") else 1


def cmd_push(args: argparse.Namespace) -> int:
    repo = Path(args.repo).resolve()
    env_file = Path(args.env_file)
    info = inspect_repo(repo, args.remote, args.branch, args.token_env, env_file)

    if not info.get("ok"):
        print(json.dumps({"ok": False, "applied": False, "check": info}, ensure_ascii=False, indent=2))
        return 1

    if info["detached_head"] and not args.branch:
        print(
            json.dumps(
                {
                    "ok": False,
                    "applied": False,
                    "error": "Detached HEAD push is refused without explicit --branch",
                    "check": info,
                },
                ensure_ascii=False,
                indent=2,
            )
        )
        return 1

    target_branch: str = info["target_branch"]
    will_commit = bool(args.commit_message) and info["dirty_count"] > 0
    plan: dict[str, Any] = {
        "ok": True,
        "applied": False,
        "repo": info["repo"],
        "remote": args.remote,
        "remote_url": info["remote_url"],
        "branch": target_branch,
        "auth_mode": info["auth_mode"],
        "token_found": info["token_found"],
        "token_source": info["token_source"],
        "will_commit": will_commit,
        "commit_paths": args.paths if args.paths else ["<all>"],
        "dirty_count": info["dirty_count"],
    }

    if not args.apply:
        print(json.dumps(plan, ensure_ascii=False, indent=2))
        return 0

    commit_sha: str | None = None
    if will_commit:
        add_args = ["add", "--", *args.paths] if args.paths else ["add", "-A"]
        add_res = run_git(repo, add_args)
        if add_res.returncode != 0:
            print(
                json.dumps(
                    {
                        **plan,
                        "ok": False,
                        "applied": True,
                        "stage": "git-add",
                        "stderr": add_res.stderr.strip(),
                    },
                    ensure_ascii=False,
                    indent=2,
                )
            )
            return 1
        staged = run_git(repo, ["diff", "--cached", "--quiet"])
        if staged.returncode == 1:
            c_res = run_git(repo, ["commit", "-m", args.commit_message])
            if c_res.returncode != 0:
                print(
                    json.dumps(
                        {
                            **plan,
                            "ok": False,
                            "applied": True,
                            "stage": "git-commit",
                            "stderr": c_res.stderr.strip(),
                            "stdout": c_res.stdout.strip(),
                        },
                        ensure_ascii=False,
                        indent=2,
                    )
                )
                return 1
            commit_sha = run_git(repo, ["rev-parse", "--short", "HEAD"]).stdout.strip()

    token, _ = resolve_token(args.token_env, env_file)
    askpass_path: Path | None = None
    extra_env: dict[str, str] = {}
    try:
        if info["auth_mode"] == "https-pat":
            assert token is not None
            askpass_path = make_askpass_script(args.token_env)
            extra_env["GIT_ASKPASS"] = str(askpass_path)
            extra_env[args.token_env] = token
        push_res = run_git(repo, ["push", args.remote, target_branch], env=extra_env)
    finally:
        if askpass_path is not None:
            try:
                askpass_path.unlink(missing_ok=True)
            except OSError:
                pass

    out = {
        **plan,
        "ok": push_res.returncode == 0,
        "applied": True,
        "commit": commit_sha,
        "exit_code": push_res.returncode,
        "stdout": redact(push_res.stdout.strip(), token),
        "stderr": redact(push_res.stderr.strip(), token),
    }
    print(json.dumps(out, ensure_ascii=False, indent=2))
    return 0 if push_res.returncode == 0 else 1


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Deterministic git commit & push helper using SKILL_PAT_TOKEN."
    )
    sub = parser.add_subparsers(dest="command", required=True)

    for name in ("check", "push"):
        sp = sub.add_parser(name)
        sp.add_argument("--repo", default=".", help="Target git repository path.")
        sp.add_argument("--remote", default="origin", help="Git remote name.")
        sp.add_argument("--branch", default=None, help="Target branch (defaults to current branch).")
        sp.add_argument(
            "--token-env",
            default=DEFAULT_TOKEN_ENV,
            help=f"Environment variable / .env key for HTTPS PAT (default: {DEFAULT_TOKEN_ENV}).",
        )
        sp.add_argument(
            "--env-file",
            default=str(DEFAULT_ENV_FILE),
            help=f"Path to .env file fallback (default: {DEFAULT_ENV_FILE}).",
        )
        if name == "push":
            sp.add_argument("--commit-message", default=None, help="Optional commit message when dirty.")
            sp.add_argument("--paths", nargs="*", default=[], help="Specific paths to stage when committing.")
            sp.add_argument("--apply", action="store_true", help="Execute commit/push (default is dry-run).")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    if args.command == "check":
        return cmd_check(args)
    if args.command == "push":
        return cmd_push(args)
    return 2


if __name__ == "__main__":
    sys.exit(main())
