"""Commands that act on the running session: attach, use, detach, status, time."""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path
from typing import Any

from agentdock_cli import mcp, skills, state, timelog
from agentdock_cli.core import (
    DEFAULT_HOOK_TIMEOUT,
    MAX_CONTEXT_BYTES,
    MAX_CONTEXT_BYTES_CEILING,
    MAX_HOOK_TIMEOUT,
    disabled,
    display_path,
    dock_path,
    dock_problem,
    entry_limit,
    find_dock_root,
    find_registry_entry_by_path,
    host_allowed,
    is_isolated,
    load_manifest,
    load_registry,
    resolve_argv,
    safe_rel_path,
    sanitize_inline,
    truncate_bytes,
    validate_attach_target,
    validate_dock_id,
)
from agentdock_cli.entry import env_flag


def session_env(reg: dict[str, Any]) -> tuple[str, str, Path | None, dict[str, Any] | None]:
    """(session id, root dock id, root path, stored state) for the calling session."""
    cwd_root = find_dock_root(Path.cwd())
    cwd_id = ""
    if cwd_root:
        # Only a registered checkout counts: a manifest id alone must not borrow a dock's consent.
        reg_id, _ = find_registry_entry_by_path(reg, cwd_root)
        cwd_id = reg_id or ""
    sid = state.resolve_session_id(cwd_root or Path.cwd())
    st = state.load_session(sid)
    # Terminal/directory fallback ids outlive a session: drop state that belongs elsewhere.
    if st and not state.explicit_candidates() and cwd_id and cwd_id != st["root"] and cwd_id not in st["attached"]:
        st = None
    if st:
        _drop_lost_focus(reg, st)
        return sid, st["root"], dock_path(reg, st["root"]) if st["root"] else None, st
    return sid, cwd_id, cwd_root, None


def _require_open_root(reg: dict[str, Any], root_id: str) -> None:
    """A session whose own dock is isolated or not usable here must not reach into others."""
    if not root_id:
        return
    problem = dock_problem(reg, root_id)
    if problem:
        raise SystemExit(f"agentdock: {problem}")
    if is_isolated(dock_path(reg, root_id)):
        raise SystemExit(f"agentdock: isolated dock '{root_id}' cannot attach other docks.")


def _drop_lost_focus(reg: dict[str, Any], st: dict[str, Any]) -> None:
    """Focus needs `attach: full` today, not when it was taken."""
    active = st.get("active")
    if active != st.get("root") and (reg["docks"].get(active) or {}).get("attach") != "full":
        st["active"] = st.get("root") or ""


def _write_focus_boundary(
    reg: dict[str, Any],
    sid: str,
    st: dict[str, Any],
    old_active: str,
    old_scope: tuple[str, bool],
    before: dict[str, Any] | None = None,
) -> None:
    """DockLeave/DockEnter time events for a focus or scope switch (bypass the throttle)."""
    new_active = st.get("active") or ""
    new_scope = timelog.effective_scope(st, new_active)
    if new_active == old_active and new_scope == old_scope:
        return
    # The dock being left is judged by the state before the change (it may just have been detached).
    for dock, source, (scope, explicit), membership in (
        (old_active, timelog.SOURCE_LEAVE, old_scope, before or st),
        (new_active, timelog.SOURCE_ENTER, new_scope, st),
    ):
        if not dock or not session_dock_ok(reg, membership, dock):
            continue
        entry = reg.get("docks", {}).get(dock)
        timelog.record_event(
            dock=dock,
            dock_root=dock_path(reg, dock),
            root_dock=st.get("root") or dock,
            session_id=sid,
            activity="agent",
            source=source,
            scope=scope,
            scope_explicit=explicit,
            force=True,
            sink=entry.get("time_sink") if isinstance(entry, dict) else None,
        )


def session_dock_ok(reg: dict[str, Any], st: dict[str, Any] | None, dock: str) -> bool:
    """True for the session root and for attached docks that are still consented and not isolated."""
    if not st or not dock:
        return False
    if dock == st.get("root"):
        return not dock_problem(reg, dock)
    if st.get("root") and (dock_problem(reg, st["root"]) or is_isolated(dock_path(reg, st["root"]))):
        return False
    entry = reg.get("docks", {}).get(dock)
    if dock not in st.get("attached", {}) or not isinstance(entry, dict) or entry.get("attach") not in ("read", "full"):
        return False
    path = dock_path(reg, dock)
    mf = load_manifest(path) if path and path.is_dir() else None
    return bool(mf) and mf.get("isolated") is not True and host_allowed(mf)


def _apply_session_change(reg: dict[str, Any], mutate: Any) -> tuple[str, dict[str, Any]]:
    sid, root_id, _root_path, st = session_env(reg)
    old_active = (st or {}).get("active") or root_id
    old_scope = timelog.effective_scope(st, old_active)
    # st is None either for a new session or for stale fallback state: start fresh in both cases

    def _change(cur: dict[str, Any]) -> None:
        _drop_lost_focus(reg, cur)
        mutate(cur)

    new_st = state.update_session(sid, root_id, _change, reset=st is None)
    _write_focus_boundary(reg, sid, new_st, old_active, old_scope, before=st)
    return sid, new_st


def _run_dock_context_cmd(target: Path, cmd: list[str], entry: dict[str, Any] | None = None) -> str:
    argv = resolve_argv(target, cmd)
    if not argv:
        return ""
    timeout = entry_limit(entry, "hook_timeout", DEFAULT_HOOK_TIMEOUT, MAX_HOOK_TIMEOUT)
    cap = int(entry_limit(entry, "context_bytes", MAX_CONTEXT_BYTES, MAX_CONTEXT_BYTES_CEILING))
    try:
        res = subprocess.run(argv, cwd=str(target), text=True, capture_output=True, timeout=timeout, check=False)
        out = (res.stdout or "").strip()
        return truncate_bytes(out, cap).strip() if out else ""
    except Exception:
        return ""


def _reference_lines(target: Path, mf: dict[str, Any]) -> list[str]:
    """Where to look things up in a dock; only paths that exist."""
    paths = mf.get("paths") if isinstance(mf.get("paths"), dict) else {}
    index = target / safe_rel_path(paths.get("index"), "INDEX.md")
    open_rel = safe_rel_path(paths.get("open"), "")
    lines = [f"  index:  {display_path(index)}"] if index.is_file() else []
    if open_rel and (target / open_rel).is_dir():
        lines.append(f"  open:   {display_path(target / open_rel)}")
    return lines


def _print_full_attach(dock_id: str, root_id: str, target: Path, mf: dict[str, Any], entry: dict[str, Any]) -> None:
    """Everything an agent needs when a full-attach dock first enters the session."""
    print(f"agentdock attach (full read/write): {dock_id} — {sanitize_inline(mf.get('title', dock_id))}")
    print(f"  path:   {display_path(target)}")
    for line in _reference_lines(target, mf):
        print(line)
    if (target / "config" / "services.json").is_file():
        print(f"  repos:  {display_path(target / 'config' / 'services.json')}")
    names = skills.exposed_skills(target, "all")
    if names:
        print(f"  skills: {', '.join(names)} ({display_path(target / '.agents' / 'skills')})")
    servers = sorted(mcp.load_servers(target))
    if servers:
        print(f"  mcp:    {', '.join(servers)} (compose at launch: dock run <id> --with {dock_id} --with-mcp)")
    back = f" Back: dock use {root_id}." if root_id and root_id != dock_id else ""
    print(f"  focus:  This session now works in {dock_id}.{back}")
    print(f"  next:   Read {display_path(target / 'AGENTS.md')} and follow it while {dock_id} has focus.")
    print("          Keep each dock's content in that dock.")
    ctx_cmd = entry.get("context_cmd")
    if isinstance(ctx_cmd, list) and ctx_cmd and not env_flag("AGENTDOCK_NO_CONTEXT"):
        live_ctx = _run_dock_context_cmd(target, ctx_cmd, entry)
        if live_ctx:
            print(f"--- LIVE CONTEXT ({dock_id}) ---")
            print(live_ctx)


def cmd_attach(args: argparse.Namespace) -> int:
    if disabled():
        return 0
    reg = load_registry()
    target, mf, entry = validate_attach_target(reg, args.id)
    mode = entry.get("attach", "read")
    title = sanitize_inline(mf.get("title", args.id))

    if getattr(args, "path_only", False):
        print(str(target))
        return 0
    if getattr(args, "mode_only", False):
        print(mode)
        return 0

    _sid, root_id, root_path, _st = session_env(reg)
    _require_open_root(reg, root_id)
    if args.id != root_id:

        def _record(st: dict[str, Any]) -> None:
            st["attached"][args.id] = mode
            if mode == "full":
                st["active"] = args.id

        try:
            _apply_session_change(reg, _record)
        except OSError as exc:
            sys.stderr.write(f"agentdock: session state not written: {exc}\n")

    if mode == "full":
        _print_full_attach(args.id, root_id, target, mf, entry)
        return 0

    print(f"agentdock attach (read-only): {args.id} — {title}")
    print(f"  path:   {display_path(target)}")
    for line in _reference_lines(target, mf):
        print(line)
    print("  rules:  Reference only. Never write to this dock or read its credentials.")
    print(f"          To work in {args.id}, start a session there: dock run {args.id}")
    return 0


def cmd_use(args: argparse.Namespace) -> int:
    validate_dock_id(args.id)
    reg = load_registry()
    _sid, root_id, root_path, _st = session_env(reg)
    scope = timelog.validate_scope(args.scope) if args.scope else None

    mode = "full"
    target = root_path
    if args.id == root_id:
        problem = dock_problem(reg, root_id)
        if problem:
            raise SystemExit(f"agentdock: {problem}")
    else:
        _require_open_root(reg, root_id)
        target, use_mf, use_entry = validate_attach_target(reg, args.id)
        mode = use_entry.get("attach", "read")
    first_entry = args.id != root_id and args.id not in ((_st or {}).get("attached") or {})

    def _use(st: dict[str, Any]) -> None:
        if args.id != st["root"]:
            st["attached"][args.id] = mode
        if mode == "full":
            st["active"] = args.id
        if scope:
            st["scopes"][args.id] = scope

    _sid, st = _apply_session_change(reg, _use)
    shown_scope, explicit = timelog.effective_scope(st, args.id)
    if mode != "full":
        print(f"agentdock: {args.id} attached read-only; focus stays on {st['active'] or '(none)'}.")
        print(f"  path:  {display_path(target)} (reference only, never write here)")
        return 0
    print(f"agentdock: focus {args.id} (scope {shown_scope}{'' if explicit else ', default'})")
    if first_entry and target:
        # First entry in this session: same bootstrap as `dock attach` (rules, skills, live context).
        _print_full_attach(args.id, root_id, target, use_mf, use_entry)
        return 0
    if target:
        print(f"  path:  {display_path(target)}")
        if args.id != root_id:
            print(f"  rules: {display_path(target / 'AGENTS.md')} (read and follow while this dock has focus)")
    return 0


def cmd_detach(args: argparse.Namespace) -> int:
    validate_dock_id(args.id)
    reg = load_registry()
    _sid, root_id, _root_path, st = session_env(reg)
    if args.id == root_id:
        sys.stderr.write(f"agentdock: '{args.id}' is this session's root dock and cannot be detached.\n")
        return 2
    if not st or args.id not in st["attached"]:
        print(f"agentdock: '{args.id}' is not attached in this session.")
        return 0

    def _detach(cur: dict[str, Any]) -> None:
        cur["attached"].pop(args.id, None)
        cur["scopes"].pop(args.id, None)
        if cur.get("active") == args.id:
            cur["active"] = cur["root"]

    _sid, new_st = _apply_session_change(reg, _detach)
    print(f"agentdock: detached {args.id}; focus {new_st['active'] or '(none)'}.")
    return 0


def cmd_status(args: argparse.Namespace) -> int:
    reg = load_registry()
    sid, root_id, root_path, st = session_env(reg)
    st = st or state.new_session(root_id)
    active = st.get("active") or root_id
    scope, explicit = timelog.effective_scope(st, active)
    if getattr(args, "json", False):
        print(
            json.dumps(
                {
                    "session_id": sid,
                    "root": st["root"],
                    "active": active,
                    "scope": scope,
                    "scope_explicit": explicit,
                    "attached": st["attached"],
                    "scopes": st["scopes"],
                    "generation": st["generation"],
                    "updated_at": st["updated_at"],
                }
            )
        )
        return 0
    print(f"session:  {sid}")
    print(f"root:     {st['root'] or '(none)'}" + (f" ({display_path(root_path)})" if root_path else ""))
    print(f"active:   {active or '(none)'}")
    print(f"scope:    {scope or '(none)'}{'' if explicit or not scope else ' (default)'}")
    if st["attached"]:
        parts = []
        for did, mode in sorted(st["attached"].items()):
            extra = f", scope {st['scopes'][did]}" if did in st["scopes"] else ""
            parts.append(f"{did} ({mode}{extra})")
        print(f"attached: {', '.join(parts)}")
    else:
        print("attached: none")
    return 0


def cmd_time(args: argparse.Namespace) -> int:
    reg = load_registry()
    if args.action == "report":
        if args.dock:
            validate_dock_id(args.dock)
        report = timelog.build_report(args.since, args.dock)
        if args.json:
            print(json.dumps(report))
            return 0
        print(f"Time since {report['since']} (15m gap, 5m pad; one timeline across docks)")
        if not report["rows"]:
            print("  no tracked time")
            return 0
        width = max(len(r["dock"]) for r in report["rows"])
        for row in report["rows"]:
            print(f"  {row['dock']:<{width}}  {timelog.format_duration(row['minutes'] * 60):>6}  {row['scope']}")
        print(f"  {'total':<{width}}  {timelog.format_duration(report['total_minutes'] * 60):>6}")
        return 0

    sid, root_id, _root_path, st = session_env(reg)
    active = (st or {}).get("active") or root_id
    if args.action == "scope":
        scope = timelog.validate_scope(args.project)
        if not active:
            sys.stderr.write("agentdock: no dock in this session (run inside a dock or 'dock use <id>').\n")
            return 2

        def _scope(cur: dict[str, Any]) -> None:
            cur["scopes"][cur.get("active") or cur["root"]] = scope

        _apply_session_change(reg, _scope)
        print(f"agentdock: scope {scope} (dock {active})")
        return 0

    if args.action == "add":
        scope = timelog.validate_scope(args.project)
        if args.minutes < 1 or args.minutes > 1440:
            sys.stderr.write("agentdock: <minutes> must be between 1 and 1440.\n")
            return 2
        dock = args.dock or active
        if not dock:
            sys.stderr.write("agentdock: no dock in this session (pass --dock ID).\n")
            return 2
        validate_dock_id(dock)
        entry = reg.get("docks", {}).get(dock)
        if not isinstance(entry, dict) or not session_dock_ok(reg, st or {"root": root_id}, dock):
            sys.stderr.write(
                f"agentdock: '{dock}' is not this session's root or an attached dock (run: dock use {dock}).\n"
            )
            return 2
        if timelog.time_disabled():
            sys.stderr.write("agentdock: time tracking is disabled; nothing recorded.\n")
            return 0
        event = timelog.record_event(
            dock=dock,
            dock_root=dock_path(reg, dock),
            root_dock=root_id or dock,
            session_id=sid,
            activity="human",
            source=timelog.SOURCE_MANUAL,
            scope=scope,
            scope_explicit=True,
            force=True,
            sink=entry.get("time_sink") if isinstance(entry, dict) else None,
            extra={"minutes": args.minutes},
        )
        if not event:
            sys.stderr.write("agentdock: time entry could not be recorded.\n")
            return 1
        print(f"agentdock: added {args.minutes} min to {dock}/{scope}")
        return 0
    return 2
