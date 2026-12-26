"""Commands that set docks up: init, link, view, tree."""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from pathlib import Path
from typing import Any

from agentdock_cli import SPEC_VERSION, skills, state
from agentdock_cli.adapters import (
    ADAPTER_INSTALLERS,
    DISPATCH_EVENTS,
    ensure_dispatch_hooks,
)
from agentdock_cli.context import collect_context, write_inherited
from agentdock_cli.core import (
    MAX_CONTEXT_BYTES_CEILING,
    MAX_HOOK_TIMEOUT,
    Problem,
    display_path,
    dock_path,
    dock_problem,
    has_cycle,
    host_allowed,
    host_refusal,
    is_isolated,
    is_nested,
    load_manifest,
    load_registry,
    manifest_version_ok,
    norm_key,
    real_path,
    registry_lock,
    registry_path,
    report,
    rules_parent,
    safe_write_path,
    same_path,
    sanitize_inline,
    save_registry,
    split_command,
    validate_dock_id,
    wants_rules,
    write_lf,
)
from agentdock_cli.links import (
    sync_docks_symlinks,
)


def describe_dock(reg: dict[str, Any], dock_id: str) -> dict[str, Any]:
    """Everything another program needs to know about a registered dock (`dock tree --json`)."""
    raw = reg["docks"][dock_id]
    entry = raw if isinstance(raw, dict) else {}
    path = dock_path(reg, dock_id)
    mf = (load_manifest(path) if path and path.is_dir() else None) or {}
    problem = dock_problem(reg, dock_id)
    attachable = not problem and mf.get("isolated") is not True and entry.get("attach") in ("read", "full")
    return {
        "id": dock_id,
        "title": sanitize_inline(mf.get("title", "")) or dock_id,
        "path": str(path) if path else "",
        "parent": entry.get("parent") or None,
        "inherit": "rules" if rules_parent(reg, mf, entry) else "none",
        "attach": entry["attach"] if attachable else "none",
        "launch": entry.get("launch") or None,
        "usable": not problem,
        "reason": problem,
    }


def cmd_tree(args: argparse.Namespace) -> int:
    reg = load_registry()
    docks = {dock_id: describe_dock(reg, dock_id) for dock_id in sorted(reg["docks"])}
    if args.json:
        print(json.dumps({"version": 1, "docks": list(docks.values())}, ensure_ascii=False))
        return 0
    if not docks:
        print(f"No docks registered in {display_path(registry_path())}.")
        print("Make one with: dock init --id <id> --dir <path>, then: dock link <id> <path> [--parent <id>]")
        return 0

    children: dict[str | None, list[str]] = {}
    for dock_id, dock in docks.items():
        parent = dock["parent"]
        children.setdefault(None if parent not in docks or has_cycle(reg["docks"], dock_id) else parent, []).append(
            dock_id
        )

    def render(dock_id: str, branch: str, indent: str) -> None:
        dock = docks[dock_id]
        line = f"{branch + dock_id:<18} {display_path(dock['path'])}  inherit={dock['inherit']}"
        if dock["attach"] != "none":
            line += f"  attach={dock['attach']}"
        if dock["title"] != dock_id:
            line += f"  ({dock['title']})"
        print(line)
        if not dock["usable"]:
            print(f"{indent}  ! {dock['reason']}")
        kids = children.get(dock_id, [])
        for n, kid in enumerate(kids, 1):
            last = n == len(kids)
            render(kid, indent + ("└── " if last else "├── "), indent + ("    " if last else "│   "))

    for root in children.get(None, []):
        render(root, "", "")
    return 0


def cmd_view(args: argparse.Namespace) -> int:
    with registry_lock():
        reg = load_registry()
        if args.mode:
            reg["view"] = args.mode
        notes = sync_docks_symlinks(reg)
        save_registry(reg)
    if notes:
        for n in notes:
            print(n)
    else:
        print(f"View up to date (mode={reg.get('view', 'auto')}).")
    return 0


def _moved_away(path: Path) -> bool:
    """The registered path now leads somewhere else: that checkout is not ours to clean."""
    return os.path.normcase(os.path.abspath(path)) != norm_key(path)


def _reconcile(reg: dict[str, Any], dock_id: str, released: Path | None) -> list[str]:
    """After a change of consent: save it, then take back what it no longer covers.

    Saved first, so that no file problem can keep withdrawn consent in force. No new rules or stubs are
    written here, that is up to `dock sync`. `released` is a checkout that left the registry.
    """
    save_registry(reg)
    notes: list[str] = []
    try:
        entry = reg["docks"].get(dock_id)
        mode = "none" if released or not entry else entry.get("attach", "none")
        if mode != "full":
            state.revoke_attachment(dock_id, mode)
        if is_isolated(dock_path(reg, dock_id)):
            state.reset_sessions_of(dock_id)
        notes += sync_docks_symlinks(reg, extra_parents=[released] if released else [])
    except OSError as exc:
        notes.append(Problem(f"clean-up is incomplete: {exc}"))

    checkouts: dict[str, Path] = {}
    for other_id, entry in reg["docks"].items():
        path = dock_path(reg, other_id)
        if path and path.is_dir() and not _moved_away(Path(entry["path"]).expanduser()):
            checkouts[other_id] = path
    if released and released.is_dir() and not _moved_away(released):
        if not any(same_path(released, path) for path in checkouts.values()):
            checkouts[""] = released

    # A stub can itself be exposed one level up, so repeat until nothing changes.
    for _round in checkouts:
        changes = []
        for other_id, path in checkouts.items():
            if reg["managed_skills"].get(norm_key(path)):
                changes += skills.sync_stub_skills(reg, other_id, path, add=False)
        notes += changes
        if all(isinstance(note, Problem) for note in changes):
            break
    save_registry(reg)

    for path in checkouts.values():
        notes += _refresh_inherited(path)
    return notes


def _refresh_inherited(dock_dir: Path) -> list[str]:
    written = dock_dir / ".agentdock" / "inherited.md"
    try:
        if not written.is_file():
            return []
        try:
            wanted = collect_context(dock_dir)
        except OSError:
            wanted = ""  # rules that cannot be checked are not left lying around
        if written.read_text(encoding="utf-8", errors="replace") == wanted:
            return []
        note = write_inherited(dock_dir, wanted)
        return [note] if note else []
    except SystemExit as exc:
        return [Problem(str(exc).replace("agentdock: ", "", 1))]
    except OSError as exc:
        return [Problem(f"could not refresh {display_path(written)}: {exc.strerror}")]


def _drop_children(reg: dict[str, Any], dock_id: str) -> None:
    for other in reg["docks"].values():
        if isinstance(other, dict) and other.get("parent") == dock_id:
            other.pop("parent", None)


def cmd_link(args: argparse.Namespace) -> int:
    validate_dock_id(args.id)
    with registry_lock():
        reg = load_registry()
        docks = reg.setdefault("docks", {})

        if args.unlink:
            if args.id not in docks:
                print(f"agentdock: '{args.id}' not in registry.")
                return 0
            old_path = Path(docks[args.id]["path"]).expanduser()
            del docks[args.id]
            _drop_children(reg, args.id)
            rc = report(_reconcile(reg, args.id, old_path))
            print(f"Unlinked '{args.id}'.")
            return rc

        if not args.path:
            sys.stderr.write("agentdock: <path> is required unless --unlink is set.\n")
            return 2

        target = real_path(args.path)
        if not target.is_dir():
            sys.stderr.write(f"agentdock: directory does not exist: {target}\n")
            return 2

        mf = load_manifest(target)
        if not mf:
            sys.stderr.write(
                f"agentdock: no valid agentdock.json in {display_path(target)} "
                f"(run: dock init --id {args.id} --dir {display_path(target)}).\n"
            )
            return 2
        if not host_allowed(mf):
            sys.stderr.write(f"agentdock: {host_refusal(args.id)}\n")
            return 2
        expose = None
        if args.expose_skills is not None:
            expose = skills.parse_expose(args.expose_skills)
        if mf.get("isolated") is True and (args.parent or args.attach in ("read", "full") or expose):
            sys.stderr.write(
                f"agentdock: dock '{args.id}' is marked isolated; parent, attach and skill exposure are refused.\n"
            )
            return 2

        for other_id, other in docks.items():
            if other_id == args.id or not isinstance(other, dict) or not other.get("path"):
                continue
            other_path = real_path(other["path"])
            if same_path(other_path, target):
                sys.stderr.write(f"agentdock: path {display_path(target)} is already registered as '{other_id}'.\n")
                return 2
            if is_nested(other_path, target):
                sys.stderr.write(
                    f"agentdock: nested checkouts are not supported in v0 "
                    f"({display_path(target)} vs '{other_id}' at {display_path(other_path)}).\n"
                )
                return 2

        if args.parent and args.parent == args.id:
            sys.stderr.write("agentdock: a dock cannot be its own parent.\n")
            return 2
        if args.parent and args.parent not in docks:
            sys.stderr.write(f"agentdock: parent '{args.parent}' is not registered yet. Link it first.\n")
            return 2

        if args.parent and is_isolated(dock_path(reg, args.parent)):
            sys.stderr.write(f"agentdock: dock '{args.parent}' is marked isolated and cannot be a parent.\n")
            return 2

        old = docks.get(args.id)
        old_same = isinstance(old, dict) and old.get("path") and same_path(Path(old["path"]).expanduser(), target)
        # Relinking to a DIFFERENT checkout resets every trust-sensitive local consent
        # (launch, attach, inherit, context_cmd, hook_provider, time_sink, expose_skills).
        entry: dict[str, Any] = dict(old) if old_same else {}
        entry["path"] = display_path(target)

        if args.no_parent:
            entry.pop("parent", None)
        elif args.parent is not None:
            entry["parent"] = args.parent
        elif not old_same and isinstance(old, dict) and old.get("parent"):
            entry["parent"] = old["parent"]

        if args.clear_launch:
            entry.pop("launch", None)
        elif args.launch is not None:
            entry["launch"] = split_command(args.launch)

        if args.clear_context_cmd:
            entry.pop("context_cmd", None)
        elif args.context_cmd is not None:
            entry["context_cmd"] = split_command(args.context_cmd)

        for key, value, clear in (
            ("hook_provider", args.hook_provider, args.clear_hook_provider),
            ("time_sink", args.time_sink, args.clear_time_sink),
        ):
            if clear:
                entry.pop(key, None)
            elif value is not None:
                parsed = split_command(value)
                if not parsed:
                    sys.stderr.write(f"agentdock: empty command for {key.replace('_', '-')}.\n")
                    return 2
                entry[key] = parsed

        for key, value, ceiling in (
            ("hook_timeout", args.hook_timeout, MAX_HOOK_TIMEOUT),
            ("context_bytes", args.context_bytes, MAX_CONTEXT_BYTES_CEILING),
        ):
            if value is None:
                continue
            if value <= 0:
                entry.pop(key, None)
            elif value > ceiling:
                sys.stderr.write(f"agentdock: --{key.replace('_', '-')} must be at most {int(ceiling)}.\n")
                return 2
            else:
                entry[key] = value

        if args.expose_skills is not None:
            if expose:
                entry["expose_skills"] = expose
            else:
                entry.pop("expose_skills", None)

        if args.attach is not None:
            entry["attach"] = args.attach
        if args.inherit is not None:
            entry["inherit"] = args.inherit
        if args.view is not None:
            entry["view"] = args.view

        if mf.get("isolated") is True:  # isolated since the last link: what it had agreed to is void
            for key in ("parent", "attach", "inherit", "expose_skills"):
                entry.pop(key, None)
            _drop_children(reg, args.id)

        docks[args.id] = entry
        if has_cycle(docks, args.id):
            if old is None:
                del docks[args.id]
            else:
                docks[args.id] = old
            sys.stderr.write("agentdock: link rejected — would create a parent cycle.\n")
            return 2

        old_path = Path(old["path"]).expanduser() if isinstance(old, dict) and old.get("path") else None
        rc = report(_reconcile(reg, args.id, None if old_same else old_path))

    parent_note = f" (parent: {entry['parent']})" if entry.get("parent") else ""
    print(f"Linked '{args.id}' -> {display_path(target)}{parent_note}")
    if entry.get("parent") and wants_rules(mf) and "inherit" not in entry:
        print(f"  note: it asks for {entry['parent']}'s rules. To agree on this machine, repeat with --inherit rules.")
    return rc


def ensure_gitignore_entries(dock_dir: Path, required: tuple[str, ...] = ("docks/", ".agentdock/")) -> list[str]:
    gi = safe_write_path(dock_dir, Path(".gitignore"))
    existing_bytes = gi.read_bytes() if gi.is_file() else b""
    existing_lines = {ln.strip() for ln in existing_bytes.decode("utf-8-sig", errors="replace").splitlines()}
    added: list[str] = []
    to_append = bytearray()
    if existing_bytes and not existing_bytes.endswith(b"\n"):
        to_append.extend(b"\n")
    for item in required:
        if item not in existing_lines and ("/" + item) not in existing_lines:
            to_append.extend((item + "\n").encode("utf-8"))
            added.append(item)
    if added:
        with gi.open("ab") as fh:
            fh.write(to_append)
    return added


AGENTS_TEMPLATE = """\
# {title}

What every agent working here has to know. Keep it short: it is read in every session.

- What this workspace is for:
- Rules that always hold:
- Where to look things up:
"""


def _scaffold_instructions(dock_dir: Path, title: str) -> list[str]:
    """Starter AGENTS.md and the CLAUDE.md that points at it; existing instructions are never touched."""
    agents = safe_write_path(dock_dir, Path("AGENTS.md"))
    claude = safe_write_path(dock_dir, Path("CLAUDE.md"))
    created = []
    if not agents.exists() and not claude.exists():
        write_lf(agents, AGENTS_TEMPLATE.format(title=title))
        created.append("AGENTS.md")
    if agents.exists() and not claude.exists():
        write_lf(claude, "@AGENTS.md\n")
        created.append("CLAUDE.md")
    return created


def cmd_init(args: argparse.Namespace) -> int:
    dock_dir = real_path(args.dir or Path.cwd())
    if not dock_dir.is_dir():
        sys.stderr.write(f"agentdock: directory does not exist: {dock_dir}\n")
        return 2

    mf_path = safe_write_path(dock_dir, Path("agentdock.json"))
    old = load_manifest(dock_dir)
    if mf_path.exists() and not old:
        sys.stderr.write(f"agentdock: {display_path(mf_path)} is not valid JSON; fix or remove it first.\n")
        return 2
    if old and args.force and not manifest_version_ok(old):
        sys.stderr.write(
            f"agentdock: {display_path(mf_path)} has version '{old.get('agentdock')}', "
            f"which this agentdock does not know; not changed.\n"
        )
        return 2
    title = sanitize_inline(args.title or (old or {}).get("title") or dock_dir.name)
    if old and not args.force:
        print(f"kept existing {display_path(mf_path)}")
    else:
        dock_id = args.id or (old or {}).get("id") or re.sub(r"[^a-z0-9_-]+", "-", dock_dir.name.lower()).strip("-")
        validate_dock_id(dock_id)
        # --force updates what was asked for and keeps the rest: boundaries such as `isolated`
        # or `allowed_hosts` must not vanish with a new title.
        mf = {"agentdock": SPEC_VERSION, "id": dock_id, "title": title, "inherit": "none"}
        mf.update({k: v for k, v in (old or {}).items() if k not in ("agentdock", "id", "title")})
        if args.inherit is not None:
            mf["inherit"] = args.inherit
        write_lf(mf_path, json.dumps(mf, indent=2, ensure_ascii=False) + "\n")
        print(f"wrote {display_path(mf_path)}")

    created = _scaffold_instructions(dock_dir, title)
    if created:
        print(f"created {', '.join(created)}")
    ignored = ensure_gitignore_entries(dock_dir)
    if ignored:
        print(f"added {', '.join(ignored)} to .gitignore")
    for name in DISPATCH_EVENTS:
        if ADAPTER_INSTALLERS[name](dock_dir):
            print(f"configured {name} adapter")
        if args.hooks and ensure_dispatch_hooks(dock_dir, name):
            print(f"configured {name} dispatcher hooks")
    return 0
