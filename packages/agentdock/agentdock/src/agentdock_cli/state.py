"""Machine-local ephemeral state: private state dir, atomic writes, per-session focus."""

from __future__ import annotations

import datetime as _dt
import hashlib
import json
import os
import re
import time
from pathlib import Path
from typing import Any, Callable

from agentdock_cli.core import atomic_write, file_lock

SESSION_VERSION = 1
PRUNE_SECONDS = 7 * 86400
SID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
# Session ids some harnesses export to the shells and hooks they spawn.
NATIVE_SESSION_ENV = ("CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID")
ATTACH_MODES = ("read", "full")


def state_dir() -> Path:
    override = os.environ.get("AGENTDOCK_STATE_DIR")
    if override:
        return Path(override).expanduser()
    if os.name == "nt":
        localapp = os.environ.get("LOCALAPPDATA")
        base = Path(localapp) if localapp else Path.home() / "AppData" / "Local"
        return base / "agentdock"
    xdg = os.environ.get("XDG_STATE_HOME")
    base = Path(xdg) if xdg and Path(xdg).is_absolute() else Path.home() / ".local" / "state"
    return base / "agentdock"


def ensure_private_dir(path: Path) -> Path:
    """Create `path` and keep it and every state-dir level above it at 0700 on POSIX."""
    path.mkdir(parents=True, exist_ok=True)
    if os.name != "nt":
        base = state_dir()
        for level in (path, *path.parents):
            if level != base and base not in level.parents:
                break
            try:
                os.chmod(level, 0o700)
            except OSError:
                pass
    return path


def atomic_write_private(path: Path, text: str) -> None:
    ensure_private_dir(path.parent)
    atomic_write(path, text)


def append_private_line(path: Path, line: str) -> None:
    """Append one line with a single write; creates the file 0600 on POSIX."""
    ensure_private_dir(path.parent)
    flags = os.O_WRONLY | os.O_APPEND | os.O_CREAT | getattr(os, "O_BINARY", 0)
    fd = os.open(str(path), flags, 0o600)
    try:
        os.write(fd, (line.rstrip("\n") + "\n").encode("utf-8"))
    finally:
        os.close(fd)


def prune_dir(path: Path, max_age: int = PRUNE_SECONDS) -> None:
    cutoff = time.time() - max_age
    try:
        entries = list(os.scandir(path))
    except OSError:
        return
    for item in entries:
        try:
            if item.is_file(follow_symlinks=False) and item.stat(follow_symlinks=False).st_mtime < cutoff:
                os.unlink(item.path)
        except OSError:
            pass


def utc_now_iso() -> str:
    return _dt.datetime.now(_dt.timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


# --- session ids -----------------------------------------------------------------------


def clean_sid(value: Any) -> str:
    if not isinstance(value, str) or not value.strip():
        return ""
    sid = re.sub(r"[^A-Za-z0-9._-]", "-", value.strip())[:128]
    return sid if SID_RE.fullmatch(sid) else ""


def _short_hash(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8", errors="replace")).hexdigest()[:16]


def explicit_candidates(native: str | None = None) -> list[str]:
    """Ids that identify exactly one session: launcher env, then the harness's own id."""
    env_sid = clean_sid(os.environ.get("AGENTDOCK_SESSION_ID", ""))
    if env_sid:
        return [env_sid]
    out: list[str] = []
    for raw in (native, *(os.environ.get(name) for name in NATIVE_SESSION_ENV)):
        sid = clean_sid(raw or "")
        if sid and sid not in out:
            out.append(sid)
    return out


def fallback_candidates(anchor: Path | None) -> list[str]:
    """Best-effort ids (terminal, then start directory) for sessions without an explicit id."""
    out: list[str] = []
    ttyname = getattr(os, "ttyname", None)
    if callable(ttyname):
        for fd in (0, 1, 2):
            try:
                out.append("tty-" + _short_hash(ttyname(fd)))
                break
            except OSError:
                continue
    if anchor is not None:
        out.append("root-" + _short_hash(os.path.normcase(os.path.realpath(str(anchor)))))
    return out


def sessions_dir() -> Path:
    return state_dir() / "sessions"


def session_file(sid: str) -> Path:
    return sessions_dir() / f"{sid}.json"


def resolve_session_id(anchor: Path | None, native: str | None = None) -> str:
    """Explicit ids identify one session and never share state; fallbacks are best effort."""
    candidates = explicit_candidates(native) or fallback_candidates(anchor)
    for sid in candidates:
        if session_file(sid).is_file():
            return sid
    return candidates[0] if candidates else "root-" + _short_hash(os.getcwd())


# --- session state ---------------------------------------------------------------------


def new_session(root_id: str) -> dict[str, Any]:
    return {
        "version": SESSION_VERSION,
        "root": root_id,
        "active": root_id,
        "attached": {},
        "scopes": {},
        "generation": 0,
        "updated_at": utc_now_iso(),
    }


def load_session(sid: str) -> dict[str, Any] | None:
    if not SID_RE.fullmatch(sid or ""):
        return None
    path = session_file(sid)
    try:
        if not path.is_file() or path.is_symlink():
            return None
        data = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return None
    if not isinstance(data, dict) or data.get("version") != SESSION_VERSION:
        return None
    if not isinstance(data.get("root"), str):
        return None
    attached = data.get("attached")
    data["attached"] = {
        k: v
        for k, v in (attached.items() if isinstance(attached, dict) else [])
        if isinstance(k, str) and v in ATTACH_MODES
    }
    scopes = data.get("scopes")
    data["scopes"] = {
        k: v
        for k, v in (scopes.items() if isinstance(scopes, dict) else [])
        if isinstance(k, str) and isinstance(v, str)
    }
    if not isinstance(data.get("active"), str) or not data["active"]:
        data["active"] = data["root"]
    if not isinstance(data.get("generation"), int):
        data["generation"] = 0
    return data


def save_session(sid: str, st: dict[str, Any]) -> None:
    if not SID_RE.fullmatch(sid or ""):
        raise SystemExit(f"agentdock: invalid session id '{sid}'.")
    st["version"] = SESSION_VERSION
    st["generation"] = int(st.get("generation") or 0) + 1
    st["updated_at"] = utc_now_iso()
    atomic_write_private(session_file(sid), json.dumps(st, indent=2) + "\n")
    for sub in ("sessions", "throttle", "mcp"):
        prune_dir(state_dir() / sub)


def update_session(
    sid: str, root_id: str, mutate: Callable[[dict[str, Any]], Any], reset: bool = False
) -> dict[str, Any]:
    """Load (or create) the session, apply `mutate`, and persist it under a lock.

    `reset` starts from a fresh session even if a (stale) file exists for this id.
    """
    with file_lock(ensure_private_dir(sessions_dir()) / ".lock"):
        st = (None if reset else load_session(sid)) or new_session(root_id)
        mutate(st)
        save_session(sid, st)
    return st


def _change_sessions(change: Callable[[dict[str, Any]], bool]) -> None:
    """Apply `change` to every stored session; it returns whether there was anything to change."""
    folder = sessions_dir()
    if not folder.is_dir():
        return
    with file_lock(ensure_private_dir(folder) / ".lock"):
        for path in folder.glob("*.json"):
            st = load_session(path.stem)
            if st and change(st):
                st["generation"] += 1
                st["updated_at"] = utc_now_iso()
                atomic_write_private(path, json.dumps(st, indent=2) + "\n")


def revoke_attachment(dock_id: str, mode: str) -> None:
    """Lower a dock's attachment in every session of other docks, so that lost focus stays lost."""

    def lower(st: dict[str, Any]) -> bool:
        if st["root"] == dock_id or (dock_id not in st["attached"] and st["active"] != dock_id):
            return False
        if mode == "read" and dock_id in st["attached"]:
            st["attached"][dock_id] = "read"
        else:
            st["attached"].pop(dock_id, None)
            st["scopes"].pop(dock_id, None)
        if st["active"] == dock_id:
            st["active"] = st["root"]
        return True

    _change_sessions(lower)


def reset_sessions_of(root_id: str) -> None:
    """The dock became isolated: sessions started in it let go of everything else."""

    def let_go(st: dict[str, Any]) -> bool:
        if st["root"] != root_id or not (st["attached"] or st["active"] != root_id):
            return False
        st["attached"] = {}
        st["scopes"] = {k: v for k, v in st["scopes"].items() if k == root_id}
        st["active"] = root_id
        return True

    _change_sessions(let_go)
