"""Time tracking: canonical `agentdock.time.v1` events, local ledger, dock sinks, report."""

from __future__ import annotations

import datetime as _dt
import hashlib
import json
import os
import re
import subprocess
import time
import uuid
from pathlib import Path
from typing import Any

from agentdock_cli import state
from agentdock_cli.core import ID_RE, real_path, resolve_argv, sanitize_inline
from agentdock_cli.entry import env_flag

EVENT_VERSION = 1
THROTTLE_SECONDS = 300
GAP_SECONDS = 15 * 60
PAD_SECONDS = 5 * 60
SINK_TIMEOUT = 5
SCOPE_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$")
SOURCE_LEAVE = "DockLeave"
SOURCE_ENTER = "DockEnter"
SOURCE_MANUAL = "manual"


def time_disabled() -> bool:
    return env_flag("AGENTDOCK_TIME_DISABLED") or env_flag("AGENTDOCK_DISABLE")


def validate_scope(scope: str) -> str:
    if not isinstance(scope, str) or not SCOPE_RE.fullmatch(scope) or ".." in scope:
        raise SystemExit(
            f"agentdock: invalid scope '{sanitize_inline(str(scope), 80)}' "
            "(must match ^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$)."
        )
    return scope


def current_actor() -> str:
    raw = os.environ.get("AGENTDOCK_ACTOR", "")
    if not raw:
        try:
            import getpass

            raw = getpass.getuser()
        except Exception:
            raw = ""
    return sanitize_inline(raw, 64) or "unknown"


def current_host() -> str:
    try:
        import socket

        return sanitize_inline(socket.gethostname(), 64) or "unknown"
    except Exception:
        return "unknown"


def normalize_event_path(dock_root: Path | None, target: Path | str | None) -> str:
    """Dock-relative POSIX path, or '' when the target is outside the dock. Never free text."""
    if not dock_root or not target:
        return ""
    try:
        rel = real_path(target).relative_to(real_path(dock_root))
    except (ValueError, OSError):
        return ""
    text = sanitize_inline(rel.as_posix(), 200)
    return "" if text in ("", ".") else text


def effective_scope(st: dict[str, Any] | None, dock: str) -> tuple[str, bool]:
    scope = ((st or {}).get("scopes") or {}).get(dock)
    if isinstance(scope, str) and SCOPE_RE.fullmatch(scope):
        return scope, True
    return dock, False


def _throttle_file(host: str, session_id: str, dock: str, scope: str, activity: str) -> Path:
    key = "\0".join((host, session_id, dock, scope, activity))
    return state.state_dir() / "throttle" / hashlib.sha256(key.encode("utf-8")).hexdigest()[:32]


def ledger_file(dock: str, ts: _dt.datetime) -> Path:
    return state.state_dir() / "timelog" / dock / f"{ts:%Y-%m}.jsonl"


def _run_sink(argv: Any, dock_root: Path | None, line: str) -> None:
    if not isinstance(argv, list) or not argv or not dock_root or not dock_root.is_dir():
        return
    cmd = resolve_argv(dock_root, argv)
    if not cmd:
        return
    env = os.environ.copy()
    env["AGENTDOCK_HOOK_DEPTH"] = "1"
    try:
        subprocess.run(
            cmd,
            input=line + "\n",
            cwd=str(dock_root),
            env=env,
            text=True,
            encoding="utf-8",
            capture_output=True,
            timeout=SINK_TIMEOUT,
            check=False,
        )
    except Exception:
        pass


def record_event(
    *,
    dock: str,
    dock_root: Path | None,
    root_dock: str,
    session_id: str,
    activity: str,
    source: str,
    scope: str,
    scope_explicit: bool,
    path: str = "",
    force: bool = False,
    sink: Any = None,
    extra: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    """Append one event to the dock's ledger and its optional sink. Returns None if skipped."""
    if time_disabled() or not ID_RE.fullmatch(dock or "") or activity not in ("human", "agent"):
        return None
    host = current_host()
    stamp = _throttle_file(host, session_id, dock, scope, activity)
    if not force:
        try:
            if time.time() - stamp.stat().st_mtime < THROTTLE_SECONDS:
                return None
        except OSError:
            pass
    now = _dt.datetime.now().astimezone()
    event: dict[str, Any] = {
        "v": EVENT_VERSION,
        "ts": now.isoformat(timespec="seconds"),
        "recorded_at": state.utc_now_iso(),
        "event_id": uuid.uuid4().hex,
        "dock": dock,
        "root_dock": root_dock or dock,
        "session_id": session_id,
        "actor": current_actor(),
        "host": host,
        "source": sanitize_inline(source, 64),
        "activity": activity,
        "scope": scope,
        "scope_explicit": bool(scope_explicit),
        "path": path,
    }
    if extra:
        event.update(extra)
    line = json.dumps(event, ensure_ascii=False, separators=(",", ":"))
    try:
        state.append_private_line(ledger_file(dock, now), line)
        state.atomic_write_private(stamp, "")
    except OSError:
        return None
    _run_sink(sink, dock_root, line)
    return event


# --- report ----------------------------------------------------------------------------


def parse_ts(value: Any) -> _dt.datetime | None:
    if not isinstance(value, str):
        return None
    try:
        ts = _dt.datetime.fromisoformat(value.replace("Z", "+00:00") if value.endswith("Z") else value)
    except ValueError:
        return None
    return ts if ts.tzinfo is not None else None


def load_events(since: _dt.datetime | None = None) -> list[dict[str, Any]]:
    base = state.state_dir() / "timelog"
    events: dict[str, dict[str, Any]] = {}
    if not base.is_dir():
        return []
    min_month = f"{since:%Y-%m}" if since else ""
    for dock_dir in sorted(base.iterdir()):
        if not dock_dir.is_dir() or not ID_RE.fullmatch(dock_dir.name):
            continue
        for ledger in sorted(dock_dir.glob("*.jsonl")):
            # A local-time event can land in the previous UTC month file; keep one month of slack.
            if min_month and ledger.stem < _prev_month(min_month):
                continue
            try:
                lines = ledger.read_text(encoding="utf-8", errors="replace").splitlines()
            except OSError:
                continue
            for raw in lines:
                try:
                    ev = json.loads(raw)
                except ValueError:
                    continue
                if not isinstance(ev, dict) or ev.get("v") != EVENT_VERSION:
                    continue
                ts = parse_ts(ev.get("ts"))
                if ts is None or (since and ts < since) or not isinstance(ev.get("dock"), str):
                    continue
                ev["_ts"] = ts
                events.setdefault(str(ev.get("event_id") or f"{ledger}:{raw}"), ev)
    return sorted(events.values(), key=lambda e: e["_ts"])


def _prev_month(ym: str) -> str:
    year, month = int(ym[:4]), int(ym[5:7])
    return f"{year - 1}-12" if month == 1 else f"{year}-{month - 1:02d}"


def sessionize(events: list[dict[str, Any]]) -> dict[tuple[str, str], float]:
    """Seconds per (dock, scope) on one timeline per actor.

    Events closer than GAP_SECONDS form a block; a block ends PAD_SECONDS after its last
    event. A dock or scope change is a hard boundary at the switching event, so parallel or
    interleaved docks never count the same wall-clock time twice.
    """
    totals: dict[tuple[str, str], float] = {}

    def add(key: tuple[str, str], seconds: float) -> None:
        if seconds > 0:
            totals[key] = totals.get(key, 0.0) + seconds

    by_actor: dict[str, list[dict[str, Any]]] = {}
    for ev in events:
        by_actor.setdefault(str(ev.get("actor") or ""), []).append(ev)

    for actor_events in by_actor.values():
        cur_key: tuple[str, str] | None = None
        start = last = None
        for ev in actor_events:
            ts = ev["_ts"]
            key = (ev["dock"], str(ev.get("scope") or ev["dock"]))
            source = ev.get("source")
            if source == SOURCE_MANUAL:
                minutes = ev.get("minutes")
                if isinstance(minutes, (int, float)) and not isinstance(minutes, bool):
                    add(key, float(minutes) * 60)
                continue
            if cur_key is not None and (ts - last).total_seconds() > GAP_SECONDS:
                add(cur_key, (last - start).total_seconds() + PAD_SECONDS)
                cur_key = None
            if source == SOURCE_LEAVE:
                if cur_key is not None and cur_key[0] == ev["dock"]:
                    add(cur_key, (ts - start).total_seconds())
                    cur_key = None
                continue
            if cur_key is not None and key != cur_key:
                add(cur_key, (ts - start).total_seconds())
                cur_key = None
            if cur_key is None:
                cur_key, start = key, ts
            last = ts
        if cur_key is not None:
            add(cur_key, (last - start).total_seconds() + PAD_SECONDS)
    return totals


def parse_since(value: str | None) -> _dt.datetime:
    if value:
        try:
            day = _dt.date.fromisoformat(value)
        except ValueError:
            raise SystemExit(
                f"agentdock: invalid --since '{sanitize_inline(value, 40)}' (expected YYYY-MM-DD)."
            ) from None
    else:
        day = _dt.date.today().replace(day=1)
    return _dt.datetime(day.year, day.month, day.day).astimezone()


def format_duration(seconds: float) -> str:
    minutes = int(round(seconds / 60))
    return f"{minutes // 60}:{minutes % 60:02d}"


def build_report(since_arg: str | None, dock_filter: str | None) -> dict[str, Any]:
    since = parse_since(since_arg)
    totals = sessionize(load_events(since))
    rows = [
        {"dock": dock, "scope": scope, "minutes": int(round(seconds / 60))}
        for (dock, scope), seconds in sorted(totals.items())
        if not dock_filter or dock == dock_filter
    ]
    return {
        "since": since.date().isoformat(),
        "rows": rows,
        "total_minutes": sum(r["minutes"] for r in rows),
    }
