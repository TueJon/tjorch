"""What a session is told at its start: the dock's own start block and inherited rules."""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

from agentdock_cli import skills, start
from agentdock_cli.core import (
    MAX_CONTEXT_BYTES,
    MAX_INHERIT_BYTES,
    current_hostname,
    disabled,
    display_path,
    find_dock_root,
    find_registry_entry_by_path,
    host_allowed,
    load_manifest,
    load_registry,
    manifest_version_ok,
    real_path,
    registry_lock,
    report,
    rules_parent,
    safe_rel_path,
    safe_write_path,
    sanitize_inline,
    save_registry,
    truncate_bytes,
)

MAX_READ_INHERIT_BYTES = 65536


CONTEXT_HEADER = "agentdock: dock "  # first words of everything written to inherited.md


def _read_bounded_text(path: Path, max_bytes: int = MAX_READ_INHERIT_BYTES) -> str:
    with path.open("rb") as fh:
        raw = fh.read(max_bytes)
    return raw.decode("utf-8-sig", errors="replace").strip()


def collect_context_with_meta(cwd: Path) -> tuple[str, int]:
    dock_root = find_dock_root(cwd)
    if not dock_root:
        return "", 0
    mf = load_manifest(dock_root)
    if not mf:
        return "", 0

    reg = load_registry()
    dock_id, entry = find_registry_entry_by_path(reg, dock_root)
    if not dock_id or not entry:
        return "", 0

    ancestors: list[tuple[str, str]] = []
    seen: set[str] = {dock_id}
    while True:
        parent_id = rules_parent(reg, mf, entry)
        if not parent_id or parent_id in seen:
            break
        seen.add(parent_id)
        entry = reg["docks"][parent_id]
        parent_path = real_path(entry["path"])
        mf = load_manifest(parent_path) or {}
        inherit_file = parent_path / "INHERIT.md"
        if inherit_file.is_file() and not inherit_file.is_symlink():
            body = _read_bounded_text(inherit_file)
            if body:
                ancestors.append((parent_id, truncate_bytes(body, MAX_INHERIT_BYTES).strip()))

    if not ancestors:
        return "", 0

    lines = [f"{CONTEXT_HEADER}{dock_id} ({display_path(dock_root)}). Write to this dock only."]
    for anc_id, body in ancestors:
        lines.append(f"Inherited from {anc_id} (rules):")
        lines.append(body)
    raw_text = "\n".join(lines) + "\n"
    raw_bytes = len(raw_text.encode("utf-8"))
    return truncate_bytes(raw_text, MAX_CONTEXT_BYTES), raw_bytes


def collect_context(cwd: Path) -> str:
    ctx, _ = collect_context_with_meta(cwd)
    return ctx


def collect_start_block(cwd: Path) -> str:
    """The dock's own opt-in start block (manifest `start`). Live only: never written by `dock sync`."""
    root = find_dock_root(cwd)
    mf = load_manifest(root) if root else None
    if not root or not mf or not manifest_version_ok(mf) or not host_allowed(mf) or not start.sections(mf):
        return ""
    paths = mf.get("paths")
    open_rel = safe_rel_path(paths.get("open"), "") if isinstance(paths, dict) else ""
    return truncate_bytes(start.build(root, mf, current_hostname(), open_rel, sanitize_inline), start.MAX_START_BYTES)


def cmd_context(args: argparse.Namespace) -> int:
    if disabled():
        return 0
    cwd = Path(args.cwd) if args.cwd else Path.cwd()
    ctx = collect_start_block(cwd) + collect_context(cwd)
    if not ctx:
        return 0
    if args.hook == "codex":
        print(
            json.dumps(
                {
                    "hookSpecificOutput": {
                        "hookEventName": "SessionStart",
                        "additionalContext": ctx,
                    }
                }
            )
        )
    elif args.hook == "agy":
        print(
            json.dumps(
                {
                    "injectSteps": [
                        {
                            "systemMessage": {
                                "systemMessage": ctx,
                            }
                        }
                    ]
                }
            )
        )
    else:
        sys.stdout.write(ctx)
    return 0


def _is_generated(path: Path) -> bool:
    with path.open("rb") as fh:
        return fh.read(len(CONTEXT_HEADER)) == CONTEXT_HEADER.encode("utf-8")


def write_inherited(dock_dir: Path, ctx: str) -> str | None:
    """Write or clear `.agentdock/inherited.md`; never through a symlink. Returns a note."""
    out_file = safe_write_path(dock_dir, Path(".agentdock") / "inherited.md")
    out_dir = out_file.parent
    ours = not out_file.exists() or out_file.stat().st_size == 0 or _is_generated(out_file)
    if not ours and ctx:
        raise SystemExit(f"agentdock: {display_path(out_file)} was not written by agentdock; left alone. Move it away.")
    if not ctx:
        if ours and out_file.is_file():
            out_file.unlink()
            return f"cleared {display_path(out_file)}"
        return None
    out_dir.mkdir(parents=True, exist_ok=True)
    flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0)
    fd = os.open(str(out_file), flags, 0o600)
    with os.fdopen(fd, "wb") as fh:
        fh.write(ctx.encode("utf-8"))
    if os.name == "posix":
        os.chmod(out_dir, 0o700)
        os.chmod(out_file, 0o600)
    return f"wrote {display_path(out_file)} ({len(ctx.encode('utf-8'))} B)"


def cmd_sync(args: argparse.Namespace) -> int:
    if disabled():
        return 0
    rc = 0
    with registry_lock():
        reg = load_registry()
        before = json.dumps(reg.get("managed_skills"), sort_keys=True)
        targets: list[Path] = []
        if args.all:
            for entry in reg.get("docks", {}).values():
                if isinstance(entry, dict) and entry.get("path"):
                    p = real_path(entry["path"])
                    if p.is_dir():
                        targets.append(p)
        else:
            d = find_dock_root(Path(args.dir or Path.cwd())) or real_path(args.dir or Path.cwd())
            targets.append(d)

        for dock_dir in targets:
            try:
                note = write_inherited(dock_dir, collect_context(dock_dir))
                if note:
                    print(note)
            except SystemExit as exc:
                sys.stderr.write(f"{exc}\n")
                rc = 1
            except OSError as exc:
                sys.stderr.write(f"agentdock: could not write inherited rules in {display_path(dock_dir)}: {exc}\n")
                rc = 1
            dock_id, _ = find_registry_entry_by_path(reg, dock_dir)
            if dock_id:
                rc |= report(skills.sync_stub_skills(reg, dock_id, dock_dir))
        if json.dumps(reg.get("managed_skills"), sort_keys=True) != before:
            save_registry(reg)
    return rc
