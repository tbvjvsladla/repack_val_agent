#!/usr/bin/env python3
"""Manage Level 3 optional skill isolation and Level 2 MCP permission checks.

Optional skills listed in `skill-activation.yaml` are never exposed through
global discovery symlinks in `.agents/skills/` or `.claude/skills/`. Instead,
each campaign declares its allowed optional skills in
`campaigns/<instance>/activation.json` (`mode: "manifest"`), and `pm.py
pre-tool-hook` enforces per-session runtime isolation for both optional skill
files and their MCP servers.

    python3 scripts/skill_activation.py status
    python3 scripts/skill_activation.py enable <skill> [--apply]
    python3 scripts/skill_activation.py disable <skill> [--apply]
    python3 scripts/skill_activation.py sync [--apply]
    python3 scripts/skill_activation.py check
    python3 scripts/skill_activation.py candidates
    python3 scripts/skill_activation.py campaign-open <instance> --skills a,b|none [--hitl ID]
    python3 scripts/skill_activation.py campaign-close <instance>
    python3 scripts/skill_activation.py campaign-abort <instance>
    python3 scripts/skill_activation.py campaign-pause <instance>
    python3 scripts/skill_activation.py campaign-resume <instance>
    python3 scripts/skill_activation.py campaign-record <instance> --skills a,b --retroactive

MCP registrations are never written. For an optional skill with an `mcp` entry,
`enable` and `campaign-open` print the registration instructions. `check` allows
an MCP registration when at least one active open campaign requests that skill
or when `skill-activation.local.yaml` lists it under `mcp_allow`; otherwise
`check` fails and prints removal instructions.

Output is JSON. Exit codes: 0 ok, 1 a check failed or the request was refused,
2 usage error or an unreadable knob or record.
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import shlex
import sys
import tomllib

import yaml

ROOT = Path(__file__).resolve().parents[1]
ADAPTER_DIRS = (".agents/skills", ".claude/skills")
SHARED = "skill-activation.yaml"
AGY_PROJECT_MCP = ".agents/mcp_config.json"
AGY_USER_MCP = ".gemini/config/mcp_config.json"
LOCAL = "skill-activation.local.yaml"
RECORD = "activation.json"
NAME = re.compile(r"^[a-z0-9][a-z0-9-]*$")
LOCAL_HEADER = (
    "# Local overrides of skill-activation.yaml (Git-ignored).\n"
    "# Optional skills never use global discovery symlinks; `mcp_allow` records manual MCP allowances.\n"
)


class Usage(Exception):
    """Bad arguments or an unreadable knob or record (exit 2)."""


class Refused(Exception):
    """A request the current state does not allow (exit 1)."""

    def __init__(self, reason: str, **fields):
        super().__init__(reason)
        self.payload = {"ok": False, "refused": reason, **fields}


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def read_yaml(path: Path) -> dict:
    try:
        data = yaml.safe_load(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, yaml.YAMLError) as exc:
        raise Usage(f"{path.name}: cannot read: {exc}") from None
    if not isinstance(data, dict):
        raise Usage(f"{path.name}: must be a mapping")
    return data


BLOCK_ENTRY = re.compile(r"^  ([a-z0-9][a-z0-9-]*):")


def block_names(text: str) -> set[str]:
    """Names on the two-space lines under `skills:`, the form the stdlib readers expect."""
    names, inside = set(), False
    for line in text.splitlines():
        if line.startswith("skills:"):
            inside = True
        elif line and not line.startswith((" ", "#")):
            inside = False
        elif inside and (match := BLOCK_ENTRY.match(line)):
            names.add(match.group(1))
    return names


def check_keys(data: dict, allowed: set[str], where: str) -> None:
    unknown = sorted(set(data) - allowed)
    if unknown:
        raise Usage(f"{where}: unknown keys {unknown}")
    if data.get("schema_version") != 1:
        raise Usage(f"{where}: schema_version must be 1")


def check_values(values: object, where: str) -> dict[str, bool]:
    if not isinstance(values, dict):
        raise Usage(f"{where}: skills must be a mapping of name to on/off")
    for name, value in values.items():
        if not isinstance(name, str) or not NAME.match(name):
            raise Usage(f"{where}: bad skill name {name!r}")
        if not isinstance(value, bool):
            raise Usage(f"{where}: {name} must be on or off, not {value!r}")
    return dict(values)


def check_mcp_allow(raw: object, known_skills: set[str], where: str) -> list[str]:
    if raw is None:
        return []
    if not isinstance(raw, list) or any(not isinstance(item, str) or not NAME.match(item) for item in raw):
        raise Usage(f"{where}: mcp_allow must be a list of optional skill names")
    unknown = sorted(set(raw) - known_skills)
    if unknown:
        raise Usage(f"{where}: mcp_allow names {unknown}, which are not listed in {SHARED}")
    return sorted(set(raw))


def load_shared(root: Path) -> dict:
    path = root / SHARED
    if not path.is_file():
        raise Usage(f"{SHARED} missing at {root}")
    data = read_yaml(path)
    check_keys(data, {"schema_version", "skills", "mcp", "setup"}, SHARED)
    skills = check_values(data.get("skills"), SHARED)
    if not skills:
        raise Usage(f"{SHARED}: skills is empty")
    if block_names(path.read_text(encoding="utf-8")) != set(skills):
        raise Usage(f"{SHARED}: write skills as a block with one '  <name>: on|off' line per skill "
                    f"(the adapter check and the public export read those lines)")
    for name in skills:
        if not (root / "skills" / name / "SKILL.md").is_file():
            raise Usage(f"{SHARED}: skills/{name}/SKILL.md does not exist")
    mcp = data.get("mcp") or {}
    if not isinstance(mcp, dict):
        raise Usage(f"{SHARED}: mcp must be a mapping")
    for name, spec in mcp.items():
        if name not in skills:
            raise Usage(f"{SHARED}: mcp names {name!r}, which is not in skills")
        if (not isinstance(spec, dict) or set(spec) != {"server", "command"} or not isinstance(spec["server"], str)
                or not NAME.match(spec["server"]) or not isinstance(spec["command"], list) or not spec["command"]
                or not all(isinstance(part, str) and part for part in spec["command"])):
            raise Usage(f"{SHARED}: mcp.{name} needs server (a name) and command (a list of strings)")
    setup = data.get("setup") or {}
    if not isinstance(setup, dict) or not all(
            name in skills and isinstance(steps, list) and all(isinstance(s, str) for s in steps)
            for name, steps in setup.items()):
        raise Usage(f"{SHARED}: setup must map listed skills to lists of strings")
    return {"skills": skills, "mcp": mcp, "setup": setup}


def load_local(root: Path, shared: dict) -> dict:
    path = root / LOCAL
    if not path.exists():
        return {"skills": {}, "mcp_allow": []}
    data = read_yaml(path)
    check_keys(data, {"schema_version", "skills", "mcp_allow"}, LOCAL)
    values = check_values(data.get("skills") or {}, LOCAL)
    unknown = sorted(set(values) - set(shared["skills"]))
    if unknown:
        raise Usage(f"{LOCAL}: {unknown} are not listed in {SHARED}")
    mcp_allow = check_mcp_allow(data.get("mcp_allow"), set(shared["skills"]), LOCAL)
    return {"skills": values, "mcp_allow": mcp_allow}


def write_atomic(path: Path, text: str) -> None:
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, path)


def write_local(root: Path, values: dict[str, bool], mcp_allow: list[str]) -> None:
    lines = [LOCAL_HEADER, "schema_version: 1\n", "skills:\n" if values else "skills: {}\n"]
    lines += [f"  {name}: {'on' if values[name] else 'off'}\n" for name in sorted(values)]
    if mcp_allow:
        lines.append("mcp_allow:\n")
        lines += [f"  - {name}\n" for name in sorted(set(mcp_allow))]
    write_atomic(root / LOCAL, "".join(lines))


def skill_description(skill_md: Path) -> str:
    try:
        text = skill_md.read_text(encoding="utf-8")
    except OSError:
        return ""
    if not text.startswith("---\n"):
        return ""
    end = text.find("\n---", 4)
    if end == -1:
        return ""
    try:
        front = yaml.safe_load(text[4:end])
    except yaml.YAMLError:
        return ""
    if isinstance(front, dict) and isinstance(front.get("description"), str):
        return front["description"].strip()
    return ""


def skill_manifest(root: Path, shared: dict, requested: list[str]) -> dict[str, dict]:
    manifest: dict[str, dict] = {}
    for name in requested:
        entry_path = (root / "skills" / name / "SKILL.md").resolve()
        manifest[name] = {
            "entrypoint": str(entry_path),
            "description": skill_description(entry_path),
            "mcp_server": shared["mcp"][name]["server"] if name in shared["mcp"] else None,
        }
    return manifest


def link_state(root: Path, base: str, name: str) -> str:
    path = root / base / name
    if not os.path.lexists(path):
        return "absent"
    if path.is_symlink() and os.readlink(path) == f"../../skills/{name}":
        return "linked"
    return "foreign"


def sync(root: Path, shared: dict, apply: bool) -> dict:
    """Remove any lingering global discovery symlinks for optional skills. Never creates links."""
    actions, errors = [], []
    for name in sorted(shared["skills"]):
        for base in ADAPTER_DIRS:
            rel = f"{base}/{name}"
            state = link_state(root, base, name)
            if state == "foreign":
                errors.append(f"{rel} exists and is not the symlink ../../skills/{name}; remove it manually")
            elif state == "linked":
                if apply:
                    (root / rel).unlink()
                actions.append({"path": rel, "action": "removed" if apply else "would-remove"})
    return {"actions": actions, "errors": errors, "mcp_register": {}}


def home() -> Path:
    return Path(os.environ.get("HOME") or Path.home())


def mcp_registrations(root: Path) -> tuple[dict[str, list[str]], list[str]]:
    """Map each registered MCP server name to where it is registered; also unreadable files."""
    found: dict[str, list[str]] = {}
    unreadable = []

    def add(names, where):
        if isinstance(names, dict):
            for server in names:
                found.setdefault(server, []).append(where)

    claude = home() / ".claude.json"
    if claude.is_file():
        try:
            data = json.loads(claude.read_text(encoding="utf-8"))
            add(data.get("mcpServers"), "~/.claude.json (user)")
            project = (data.get("projects") or {}).get(str(root.resolve())) or {}
            add(project.get("mcpServers"), "~/.claude.json (local)")
        except (OSError, ValueError, AttributeError):
            unreadable.append("~/.claude.json")
    for path, where in ((root / ".mcp.json", ".mcp.json (project)"),
                        (root / AGY_PROJECT_MCP, f"{AGY_PROJECT_MCP} (project)"),
                        (home() / AGY_USER_MCP, f"~/{AGY_USER_MCP} (user)")):
        if path.is_file():
            try:
                config_text = path.read_text(encoding="utf-8")
                if path.name == "mcp_config.json" and not config_text:
                    continue  # Antigravity CLI treats an empty file as no registrations.
                add(json.loads(config_text).get("mcpServers"), where)
            except (OSError, ValueError, AttributeError):
                unreadable.append(where.split(" ", 1)[0])
    codex_home = os.environ.get("CODEX_HOME")
    codex_user = Path(codex_home) if codex_home else home() / ".codex"
    codex_user_label = "$CODEX_HOME/config.toml" if codex_home else "~/.codex/config.toml"
    for path, where in ((root / ".codex/config.toml", ".codex/config.toml (project)"),
                        (codex_user / "config.toml", f"{codex_user_label} (user)")):
        if path.is_file():
            try:
                add(tomllib.loads(path.read_text(encoding="utf-8")).get("mcp_servers"), where)
            except (OSError, ValueError):
                unreadable.append(where)
    return found, unreadable


def server_command(root: Path, shared: dict, name: str) -> list[str]:
    return [str(root.resolve() / part) if part.startswith("skills/") else part for part in shared["mcp"][name]["command"]]


def register_commands(root: Path, shared: dict, name: str) -> dict:
    server = shared["mcp"][name]["server"]
    command = server_command(root, shared, name)
    toml_args = ", ".join(json.dumps(part) for part in command[1:])
    return {
        "server": server,
        "claude": f"claude mcp add --scope local {server} -- {shlex.join(command)}",
        "codex": (f"[mcp_servers.{server}]\ncommand = {json.dumps(command[0])}\nargs = [{toml_args}]\n"
                  f"cwd = {json.dumps(str(root.resolve()))}"),
        "agy": {
            "path": AGY_PROJECT_MCP,
            "config": {"mcpServers": {
                server: {"command": command[0], "args": command[1:], "cwd": str(root.resolve())},
            }},
        },
        "note": "a person registers it; for agy, merge mcpServers into the specified file and start a new session",
    }


def remove_commands(server: str, places: list[str]) -> list[str]:
    hints = []
    for where in places:
        if where.startswith("~/.claude.json (local)"):
            hints.append(f"claude mcp remove --scope local {server}")
        elif where.startswith("~/.claude.json (user)"):
            hints.append(f"claude mcp remove --scope user {server}")
        elif where.startswith(".mcp.json"):
            hints.append(f"claude mcp remove --scope project {server}")
        elif where in (f"{AGY_PROJECT_MCP} (project)", f"~/{AGY_USER_MCP} (user)"):
            hints.append(f"remove mcpServers.{server} from {where.split(' ')[0]}")
        else:
            hints.append(f"delete the [mcp_servers.{server}] table from {where.split(' ')[0]}")
    return hints


def instance_dir(campaigns: Path, instance: str) -> Path:
    if not NAME.match(instance):
        raise Usage(f"not an instance name: {instance!r}")
    path = campaigns / instance
    if not path.is_dir():
        raise Usage(f"{path}: instance folder missing")
    return path


def read_record(path: Path) -> dict:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise Usage(f"{path}: cannot read: {exc}") from None
    if not isinstance(data, dict) or data.get("schema_version") != 1 \
            or data.get("state") not in ("open", "paused", "closed") \
            or not isinstance(data.get("requested"), list):
        raise Usage(f"{path}: not an activation record")
    if data.get("mode") != "manifest":
        if not all(isinstance(data.get(k), list) for k in ("enabled", "pre_existing")):
            raise Usage(f"{path}: not an activation record")
    else:
        if "manifest" in data and not isinstance(data["manifest"], dict):
            raise Usage(f"{path}: malformed manifest")
    pauses = data.get("pauses", [])
    if not isinstance(pauses, list) or not all(isinstance(p, dict) and isinstance(p.get("turned_off"), list)
                                               for p in pauses):
        raise Usage(f"{path}: malformed pauses")
    if data["state"] == "paused" and (not pauses or pauses[-1].get("resumed_utc") is not None):
        raise Usage(f"{path}: paused without an open pause entry")
    return data


def records(campaigns: Path) -> dict[str, dict]:
    found = {}
    if campaigns.is_dir():
        for folder in sorted(p for p in campaigns.iterdir() if p.is_dir() and (p / RECORD).is_file()):
            found[folder.name] = read_record(folder / RECORD)
    return found


def active_instances(campaigns: Path) -> list[str]:
    path = campaigns / "ACTIVE"
    if not path.is_file():
        return []
    names: list[str] = []
    for raw in path.read_text(encoding="utf-8").splitlines():
        name = raw.strip()
        if name and name not in names:
            names.append(name)
    return names


def write_record(path: Path, record: dict) -> None:
    write_atomic(path, json.dumps(record, ensure_ascii=False, indent=2) + "\n")


def parse_skills(text: str, shared: dict) -> list[str]:
    if text.strip() == "none":
        return []
    names = []
    for part in text.split(","):
        name = part.strip()
        if not name:
            raise Usage("--skills: empty name; use a comma list or none")
        if name not in shared["skills"]:
            raise Usage(f"--skills: {name!r} is not an optional skill; choose from {sorted(shared['skills'])} or none")
        if name not in names:
            names.append(name)
    return names


def campaign_open(root: Path, campaigns: Path, instance: str, skills: str, hitl: str | None) -> dict:
    folder = instance_dir(campaigns, instance)
    shared = load_shared(root)
    requested = parse_skills(skills, shared)
    path = folder / RECORD
    if path.exists():
        raise Refused("already-recorded", record=str(path),
                      hint=f"if an earlier open failed half way, undo it: python3 scripts/skill_activation.py "
                           f"campaign-abort {instance}")
    manifest = skill_manifest(root, shared, requested)
    record = {
        "schema_version": 1,
        "mode": "manifest",
        "campaign": instance,
        "state": "open",
        "requested": requested,
        "manifest": manifest,
        "enabled": [],
        "pre_existing": [],
        "hitl": hitl,
        "retroactive": False,
        "opened_utc": now(),
        "closed_utc": None,
        "turned_off": [],
        "left_as_changed": [],
    }
    try:
        write_record(path, record)
    except OSError as exc:
        raise Refused("write-failed", error=str(exc)) from None
    mcp_reg = {n: register_commands(root, shared, n) for n in requested if n in shared["mcp"]}
    return {"ok": True, "record": record, "actions": [], "errors": [], "mcp_register": mcp_reg}


def resume_hint(instance: str) -> str:
    return (f"resume it first: pm.py resume {instance} --reason <why>, then close it; if ACTIVE still names "
            f"{instance}, its pause stopped half way: run pm.py --instance {instance} pause --reason <why> again first")


def campaign_close(root: Path, campaigns: Path, instance: str, abort: bool = False) -> dict:
    folder = instance_dir(campaigns, instance)
    path = folder / RECORD
    if not path.is_file():
        raise Refused("no-record", hint="nothing to close")
    record = read_record(path)
    if record["state"] == "paused":
        raise Refused("paused", hint=resume_hint(instance))
    if record["state"] != "open":
        raise Refused("already-closed")
    load_shared(root)
    if abort:
        try:
            path.unlink()
        except OSError as exc:
            raise Refused("write-failed", error=str(exc)) from None
        return {"ok": True, "aborted": instance, "turned_off": [], "actions": [], "errors": [], "mcp_register": {}}
    record.update(state="closed", closed_utc=now(), turned_off=[], left_as_changed=[])
    try:
        write_record(path, record)
    except OSError as exc:
        raise Refused("write-failed", error=str(exc)) from None
    return {"ok": True, "record": record, "actions": [], "errors": [], "mcp_register": {}}


def campaign_pause(root: Path, campaigns: Path, instance: str) -> dict:
    """Mark this campaign's manifest activation record as paused without touching global links."""
    path = instance_dir(campaigns, instance) / RECORD
    if not path.is_file():
        raise Refused("no-record", hint="nothing to pause")
    record = read_record(path)
    if record["state"] != "open":
        raise Refused("not-open", state=record["state"])
    load_shared(root)
    record["state"] = "paused"
    record["pauses"] = record.get("pauses", []) + [
        {"paused_utc": now(), "turned_off": [], "resumed_utc": None, "turned_on": [], "found_on": []}]
    try:
        write_record(path, record)
    except OSError as exc:
        raise Refused("write-failed", error=str(exc)) from None
    return {"ok": True, "record": record, "turned_off": [], "actions": [], "errors": [], "mcp_register": {}}


def campaign_resume(root: Path, campaigns: Path, instance: str) -> dict:
    """Mark this campaign's paused activation record open again (parallel campaigns allowed)."""
    path = instance_dir(campaigns, instance) / RECORD
    if not path.is_file():
        raise Refused("no-record", hint="nothing to resume")
    record = read_record(path)
    if record["state"] != "paused":
        raise Refused("not-paused", state=record["state"])
    shared = load_shared(root)
    known = [n for n in record["requested"] if n in shared["skills"]]
    record["mode"] = "manifest"
    record["manifest"] = skill_manifest(root, shared, known)
    last = record["pauses"][-1]
    last.update(resumed_utc=now(), turned_on=[], found_on=[])
    record["state"] = "open"
    try:
        write_record(path, record)
    except OSError as exc:
        raise Refused("write-failed", error=str(exc)) from None
    mcp_reg = {n: register_commands(root, shared, n) for n in known if n in shared["mcp"]}
    return {"ok": True, "record": record, "turned_on": [], "found_on": [], "actions": [], "errors": [],
            "mcp_register": mcp_reg}


def campaign_record(root: Path, campaigns: Path, instance: str, skills: str) -> dict:
    folder = instance_dir(campaigns, instance)
    shared = load_shared(root)
    requested = parse_skills(skills, shared)
    path = folder / RECORD
    if path.exists():
        raise Refused("already-recorded", record=str(path))
    record = {
        "schema_version": 1,
        "mode": "manifest",
        "campaign": instance,
        "state": "open",
        "requested": requested,
        "manifest": skill_manifest(root, shared, requested),
        "enabled": [],
        "pre_existing": [],
        "hitl": None,
        "retroactive": True,
        "opened_utc": now(),
        "closed_utc": None,
        "turned_off": [],
        "left_as_changed": [],
    }
    write_record(path, record)
    return {"ok": True, "record": record}


def allowed_mcp_skills(root: Path, campaigns: Path, shared: dict, local: dict, all_records: dict[str, dict]) -> set[str]:
    allowed = set(local["mcp_allow"])
    for inst in active_instances(campaigns):
        rec = all_records.get(inst)
        if rec and rec["state"] == "open":
            allowed.update(n for n in rec["requested"] if n in shared["skills"])
    return allowed


def status(root: Path, campaigns: Path) -> dict:
    shared = load_shared(root)
    local = load_local(root, shared)
    all_records = records(campaigns)
    active_set = set(active_instances(campaigns))
    mcp_allowed = allowed_mcp_skills(root, campaigns, shared, local, all_records)
    registered, unreadable = mcp_registrations(root)
    rows = []
    for name in sorted(shared["skills"]):
        allowed_by = sorted(
            inst for inst in active_set
            if inst in all_records and all_records[inst]["state"] == "open" and name in all_records[inst]["requested"]
        )
        row = {
            "skill": name,
            "mode": "manifest",
            "entrypoint": str((root / "skills" / name / "SKILL.md").resolve()),
            "links": {base: link_state(root, base, name) for base in ADAPTER_DIRS},
            "allowed_by_campaigns": allowed_by,
        }
        if name in shared["mcp"]:
            server = shared["mcp"][name]["server"]
            row["mcp"] = {
                "server": server,
                "allowed": name in mcp_allowed,
                "registered": registered.get(server, []),
            }
        rows.append(row)
    return {
        "mode": "manifest",
        "active_campaigns": sorted(active_set),
        "mcp_allow": local["mcp_allow"],
        "skills": rows,
        "unreadable_mcp_config": unreadable,
    }


def check(root: Path, campaigns: Path) -> dict:
    shared = load_shared(root)
    local = load_local(root, shared)
    problems = []
    plan = sync(root, shared, apply=False)
    problems += plan["errors"]
    problems += [
        f"{a['path']} has a global optional-skill symlink ({a['action']}); optional skills must not be linked "
        f"globally — run: python3 scripts/skill_activation.py sync --apply"
        for a in plan["actions"]
    ]
    all_records = records(campaigns)
    active_list = active_instances(campaigns)
    active_set = set(active_list)
    for name, record in all_records.items():
        if record["state"] == "open" and name not in active_set:
            problems.append(
                f"campaigns/{name}/{RECORD} is open but {name} is not in ACTIVE ({active_list or 'empty'}); "
                f"close it: python3 scripts/skill_activation.py campaign-close {name}"
            )
        if record["state"] == "paused" and name in active_set:
            problems.append(
                f"ACTIVE lists {name} but its {RECORD} is paused; finish the pause "
                f"(pm.py --instance {name} pause --reason <why>) or resume it "
                f"(remove {name} from ACTIVE, then pm.py resume {name} --reason <why>)"
            )
    registered, unreadable = mcp_registrations(root)
    problems += [f"cannot read {where} to check MCP registrations" for where in unreadable]
    mcp_allowed = allowed_mcp_skills(root, campaigns, shared, local, all_records)
    for name, spec in sorted(shared["mcp"].items()):
        places = registered.get(spec["server"], [])
        if name not in mcp_allowed and places:
            problems.append(
                f"{name} is not allowed by any active campaign or mcp_allow, but MCP server {spec['server']!r} "
                f"is registered in {places}; remove it: {' ; '.join(remove_commands(spec['server'], places))}"
            )
    return {
        "status": "FAIL" if problems else "PASS",
        "mode": "manifest",
        "problems": problems,
        "active_campaigns": active_list,
        "mcp_allowed": sorted(n for n in shared["mcp"] if n in mcp_allowed),
    }


def toggle(root: Path, name: str, on: bool, apply: bool) -> dict:
    """Print setup/MCP guidance (and manage local `mcp_allow` for MCP skills). Never creates symlinks."""
    shared = load_shared(root)
    if name not in shared["skills"]:
        raise Usage(f"not an optional skill: {name!r}; choose from {sorted(shared['skills'])}")
    local = load_local(root, shared)
    new_mcp_allow = list(local["mcp_allow"])
    if name in shared["mcp"]:
        if on and name not in new_mcp_allow:
            new_mcp_allow.append(name)
        elif not on and name in new_mcp_allow:
            new_mcp_allow.remove(name)
        new_mcp_allow = sorted(set(new_mcp_allow))
    result = sync(root, shared, apply=apply)
    if apply and name in shared["mcp"] and new_mcp_allow != local["mcp_allow"]:
        write_local(root, local["skills"], new_mcp_allow)
    out = {
        "mode": "apply" if apply else "dry-run",
        "skill": name,
        "on": on,
        "entrypoint": str((root / "skills" / name / "SKILL.md").resolve()),
        "mcp_allow": new_mcp_allow,
        **result,
    }
    if on:
        if name in shared["mcp"]:
            out["mcp_register"] = {name: register_commands(root, shared, name)}
        out["next_steps"] = shared["setup"].get(name, [f"read skills/{name}/SKILL.md"])
    elif name in shared["mcp"]:
        server = shared["mcp"][name]["server"]
        places = mcp_registrations(root)[0].get(server, [])
        if places:
            out["mcp_remove"] = remove_commands(server, places)
    return out


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--root", type=Path, default=ROOT)
    parser.add_argument("--campaigns", type=Path, default=None)
    sub = parser.add_subparsers(dest="command", required=True)
    for name in ("status", "check", "candidates"):
        sub.add_parser(name)
    p = sub.add_parser("sync")
    p.add_argument("--apply", action="store_true")
    for name in ("enable", "disable"):
        p = sub.add_parser(name)
        p.add_argument("skill")
        p.add_argument("--apply", action="store_true")
    p = sub.add_parser("campaign-open")
    p.add_argument("instance")
    p.add_argument("--skills", required=True)
    p.add_argument("--hitl", default=None)
    for name in ("campaign-close", "campaign-abort", "campaign-pause", "campaign-resume"):
        sub.add_parser(name).add_argument("instance")
    p = sub.add_parser("campaign-record")
    p.add_argument("instance")
    p.add_argument("--skills", required=True)
    p.add_argument("--retroactive", action="store_true", required=True)
    try:
        args = parser.parse_args(argv)
    except SystemExit as exc:
        return 2 if exc.code not in (0, None) else 0
    root = args.root.resolve()
    campaigns = (args.campaigns or root / "campaigns").resolve()
    try:
        if args.command == "status":
            result = status(root, campaigns)
        elif args.command == "check":
            result = check(root, campaigns)
        elif args.command == "candidates":
            shared = load_shared(root)
            result = {
                "mode": "manifest",
                "candidates": [
                    {
                        "skill": n,
                        "on": False,
                        "default": shared["skills"][n],
                        "entrypoint": str((root / "skills" / n / "SKILL.md").resolve()),
                        "mcp_server": shared["mcp"][n]["server"] if n in shared["mcp"] else None,
                    }
                    for n in sorted(shared["skills"])
                ],
                "open_records": sorted(n for n, r in records(campaigns).items() if r["state"] == "open"),
            }
        elif args.command == "sync":
            shared = load_shared(root)
            result = sync(root, shared, apply=args.apply)
            result["mode"] = "apply" if args.apply else "dry-run"
        elif args.command in ("enable", "disable"):
            result = toggle(root, args.skill, args.command == "enable", args.apply)
        elif args.command == "campaign-open":
            result = campaign_open(root, campaigns, args.instance, args.skills, args.hitl)
        elif args.command in ("campaign-close", "campaign-abort"):
            result = campaign_close(root, campaigns, args.instance, abort=args.command == "campaign-abort")
        elif args.command == "campaign-pause":
            result = campaign_pause(root, campaigns, args.instance)
        elif args.command == "campaign-resume":
            result = campaign_resume(root, campaigns, args.instance)
        else:
            result = campaign_record(root, campaigns, args.instance, args.skills)
    except Usage as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False, indent=2))
        return 2
    except Refused as exc:
        print(json.dumps(exc.payload, ensure_ascii=False, indent=2))
        return 1
    print(json.dumps(result, ensure_ascii=False, indent=2))
    failed = result.get("status") == "FAIL" or bool(result.get("errors"))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
