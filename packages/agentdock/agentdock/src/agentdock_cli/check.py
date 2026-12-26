"""`dock check` and `dock doctor`."""

from __future__ import annotations

import argparse
import json
import os
import platform
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

from agentdock_cli import SPEC_VERSION, __version__
from agentdock_cli.adapters import (
    DISPATCH_EVENTS,
    codex_config_path,
    dispatch_events_present,
    find_codex_hooks,
    has_dock_context_hook,
    load_codex_trusted_hashes,
)
from agentdock_cli.context import (
    collect_context_with_meta,
)
from agentdock_cli.core import (
    ID_RE,
    MAX_CONTEXT_BYTES,
    MAX_INHERIT_BYTES,
    VALID_INHERIT,
    WINDOWS_RESERVED,
    current_hostname,
    display_path,
    dock_path,
    effective_inherit,
    find_dock_root,
    find_registry_entry_by_path,
    has_cycle,
    host_allowed,
    is_link,
    load_manifest,
    load_registry,
    manifest_version_ok,
    real_path,
    registry_path,
    wants_rules,
)
from agentdock_cli.start import START_SECTIONS

KNOWN_AGENTS = ("claude", "codex", "agy", "opencode", "cursor", "windsurf", "aider", "gemini", "grok", "copilot")


def _dispatcher_reaches(reg: dict[str, Any], dock_id: str) -> bool:
    """A dispatcher in the dock itself or in any ancestor serves it."""
    seen: set[str] = set()
    while dock_id and dock_id not in seen:
        seen.add(dock_id)
        path = dock_path(reg, dock_id)
        if path and any(dispatch_events_present(path, harness) for harness in DISPATCH_EVENTS):
            return True
        dock_id = (reg["docks"].get(dock_id) or {}).get("parent") or ""
    return False


def check_one_dock(dock_dir: Path, reg: dict[str, Any]) -> tuple[list[str], list[str]]:
    errors: list[str] = []
    warnings: list[str] = []
    rdir = real_path(dock_dir)

    mf = load_manifest(rdir)
    if not mf:
        errors.append("missing or invalid agentdock.json")
        return errors, warnings

    if not manifest_version_ok(mf):
        warnings.append(f"unsupported agentdock version '{mf.get('agentdock')}' (failing closed to inherit=none)")

    mf_id = mf.get("id")
    if not mf_id or not isinstance(mf_id, str) or not ID_RE.fullmatch(mf_id) or mf_id in WINDOWS_RESERVED:
        errors.append("agentdock.json missing or invalid 'id'")
    inherit = mf.get("inherit", "none")
    if inherit not in VALID_INHERIT:
        errors.append(f"invalid inherit '{inherit}' (expected one of {VALID_INHERIT})")
    if "allowed_hosts" in mf:
        hosts = mf.get("allowed_hosts")
        if not isinstance(hosts, list) or not hosts or not all(isinstance(h, str) and h for h in hosts):
            errors.append("allowed_hosts must be a non-empty list of host name patterns (it currently allows no host)")
        elif not host_allowed(mf):
            errors.append(
                f"host '{current_hostname()}' is not in allowed_hosts: this dock must not be used on this machine"
            )
    if "exclusive_writes" in mf and not isinstance(mf.get("exclusive_writes"), bool):
        errors.append("exclusive_writes must be true or false")
    if "start" in mf:
        wanted = mf.get("start")
        if not isinstance(wanted, list) or not all(s in START_SECTIONS for s in wanted):
            errors.append(f"start must be a list of {', '.join(START_SECTIONS)}")

    ignore_lines: set[str] = set()
    for ignore_file in (rdir / ".gitignore", rdir / ".git" / "info" / "exclude"):
        if ignore_file.is_file():
            ignore_lines.update(
                ln.strip() for ln in ignore_file.read_text(encoding="utf-8-sig", errors="replace").splitlines()
            )
    if not ignore_lines & {"docks/", "/docks/", "docks", "/docks"}:
        warnings.append("docks/ is not listed in .gitignore")

    # .agentdock/ holds inherited ancestor rules: it must stay local, private and untracked.
    ad_dir = rdir / ".agentdock"
    if is_link(ad_dir):
        errors.append(".agentdock must be a real directory, not a symlink")
    else:
        if not ignore_lines & {".agentdock/", "/.agentdock/", ".agentdock", "/.agentdock"}:
            warnings.append(".agentdock/ is not listed in .gitignore (inherited rules could be committed)")
        if ad_dir.is_dir():
            if (ad_dir / "inherited.md").is_symlink():
                errors.append(".agentdock/inherited.md must be a regular file, not a symlink")
            if (rdir / ".git").exists() and shutil.which("git"):
                try:
                    tracked = subprocess.run(
                        ["git", "-C", str(rdir), "ls-files", "--", ".agentdock"],
                        text=True,
                        capture_output=True,
                        timeout=10,
                        check=False,
                    ).stdout.strip()
                except Exception:
                    tracked = ""
                if tracked:
                    errors.append(".agentdock/ is tracked by git (run: git rm -r --cached .agentdock)")
            if os.name == "posix":
                for private in (ad_dir, ad_dir / "inherited.md"):
                    try:
                        if not private.is_symlink() and private.exists() and private.stat().st_mode & 0o077:
                            warnings.append(
                                f"{private.relative_to(rdir).as_posix()} is group/world accessible (run 'dock sync')"
                            )
                    except OSError:
                        pass

    inh_file = rdir / "INHERIT.md"
    if inh_file.is_symlink():
        errors.append("INHERIT.md must be a regular file, not a symlink")
    elif inh_file.is_file():
        size = inh_file.stat().st_size
        if size > MAX_INHERIT_BYTES:
            errors.append(f"INHERIT.md is {size} bytes (max {MAX_INHERIT_BYTES})")

    ctx, raw_ctx_bytes = collect_context_with_meta(rdir)
    if raw_ctx_bytes > MAX_CONTEXT_BYTES:
        warnings.append(f"untruncated dock context is {raw_ctx_bytes} bytes (truncated to {MAX_CONTEXT_BYTES})")

    static_file = rdir / ".agentdock" / "inherited.md"
    if static_file.is_file() and not static_file.is_symlink():
        if static_file.read_text(encoding="utf-8-sig", errors="replace") != ctx:
            warnings.append(".agentdock/inherited.md is stale (run 'dock sync --all')")

    dock_id, entry = find_registry_entry_by_path(reg, rdir)
    inherits = effective_inherit(mf, entry) == "rules"
    needs_hook = inherits or bool(mf.get("start"))

    claude_cfg = rdir / ".claude" / "settings.json"
    if claude_cfg.is_file():
        try:
            cdata = json.loads(claude_cfg.read_text(encoding="utf-8-sig"))
            if needs_hook and not has_dock_context_hook(cdata.get("hooks", {}).get("SessionStart")):
                warnings.append("no 'dock context' SessionStart hook in .claude/settings.json")
        except Exception as exc:
            errors.append(f"invalid .claude/settings.json: {exc}")
    elif needs_hook:
        warnings.append(".claude/settings.json missing")

    codex_hooks = rdir / ".codex" / "hooks.json"
    if codex_hooks.is_file():
        found = find_codex_hooks(codex_hooks)
        if needs_hook and not any(ev == "SessionStart" for _k, _h, ev in found):
            warnings.append("no 'dock context' SessionStart hook in .codex/hooks.json")
        if found and (codex_config_path().is_file() or shutil.which("codex")):
            trusted = load_codex_trusted_hashes()
            untrusted = [event for key, _hash, event in found if not trusted.get(key)]
            changed = [event for key, want, event in found if trusted.get(key) not in (None, "", want)]
            if untrusted:
                warnings.append(
                    f"untrusted Codex hooks ({', '.join(untrusted)}): Codex skips them silently "
                    "until you start it in this dock and trust them once"
                )
            if changed:
                warnings.append(f"Codex hooks changed since you trusted them ({', '.join(changed)}): trust them again")
    elif needs_hook:
        warnings.append(".codex/hooks.json missing")

    if dock_id and entry:
        if mf_id and dock_id != mf_id:
            warnings.append(f"registry id '{dock_id}' differs from manifest id '{mf_id}'")
        parent_id = entry.get("parent")
        if parent_id and parent_id not in reg.get("docks", {}):
            errors.append(f"registry parent '{parent_id}' does not exist")
        if mf.get("isolated") is True and (parent_id or entry.get("attach") in ("read", "full")):
            warnings.append(
                f"isolated, but linked with a parent or attach (run: dock link {dock_id} {display_path(rdir)})"
            )
        if parent_id and wants_rules(mf) and entry.get("inherit") is None:
            warnings.append(
                "agentdock.json asks for its parent's rules, but this machine has not agreed "
                f"(run: dock link {dock_id} {display_path(rdir)} --inherit rules, or --inherit none to decline)"
            )
        if inherits and not parent_id:
            warnings.append("inherit=rules but no parent is linked in registry")
        if has_cycle(reg.get("docks", {}), dock_id):
            errors.append("registry parent cycle detected")
        wants_dispatch = [k for k in ("hook_provider", "time_sink") if entry.get(k)]
        if wants_dispatch and not _dispatcher_reaches(reg, dock_id):
            warnings.append(
                f"{'/'.join(wants_dispatch)} configured but no 'dock hook' dispatcher installed "
                "here or in a parent (run 'dock adapters install --hooks' where your sessions start)"
            )
    else:
        warnings.append("not registered in local registry (run 'dock link')")

    return errors, warnings


def cmd_check(args: argparse.Namespace) -> int:
    reg = load_registry()
    targets: list[tuple[str, Path]] = []
    if args.all:
        for did, entry in sorted(reg.get("docks", {}).items()):
            if isinstance(entry, dict) and entry.get("path"):
                targets.append((did, Path(entry["path"]).expanduser()))
        if not targets:
            print("No docks registered.")
            return 0
    else:
        d = find_dock_root(Path(args.dir or Path.cwd())) or real_path(args.dir or Path.cwd())
        targets.append((d.name, d))

    exit_code = 0
    for label, path in targets:
        print(f"[{label}] {display_path(path)}")
        if not path.is_dir():
            print("  ERROR: directory missing")
            exit_code = 1
            continue
        errors, warnings = check_one_dock(path, reg)
        for e in errors:
            print(f"  ERROR: {e}")
            exit_code = 1
        for w in warnings:
            print(f"  WARN:  {w}")
        if not errors and not warnings:
            print("  OK")
    return exit_code


def cmd_doctor(_args: argparse.Namespace) -> int:
    print(f"agentdock {__version__} (spec {SPEC_VERSION})")
    print(f"  os:       {platform.system()} {platform.release()} ({os.name})")
    print(f"  python:   {platform.python_version()} ({sys.executable})")
    print(f"  dock bin: {shutil.which('dock') or 'NOT ON PATH'}")
    rp = registry_path()
    reg = load_registry()
    print(
        f"  registry: {display_path(rp)} (v{reg.get('version')}, view={reg.get('view', 'auto')}, {len(reg.get('docks', {}))} docks)"
    )
    present = [a for a in KNOWN_AGENTS if shutil.which(a)]
    print(f"  agents:   {', '.join(present) if present else 'none detected on PATH'}")
    print("")
    return cmd_check(argparse.Namespace(all=True, dir=None))
