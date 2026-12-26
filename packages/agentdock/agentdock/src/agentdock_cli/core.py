"""Shared foundation: ids, paths, safe file writes, the manifest, the registry and local consent.

Every other module builds on this one; it imports none of them.
"""

from __future__ import annotations

import contextlib
import fnmatch
import json
import os
import re
import shlex
import shutil
import socket
import stat
import sys
import tempfile
import time
from collections.abc import Iterator
from pathlib import Path
from typing import Any

from agentdock_cli import REGISTRY_VERSION
from agentdock_cli.entry import env_flag

SUPPORTED_MAJOR = "0"
VALID_INHERIT = ("none", "rules")
VALID_ATTACH = ("none", "read", "full")
VALID_VIEW = ("auto", "symlink", "none")
MAX_INHERIT_BYTES = 1536
MAX_CONTEXT_BYTES = 3072
MAX_CONTEXT_BYTES_CEILING = 16384
DEFAULT_HOOK_TIMEOUT = 8.0
MAX_HOOK_TIMEOUT = 120.0
SUBCOMMANDS = {
    "tree",
    "run",
    "context",
    "attach",
    "sync",
    "link",
    "init",
    "adapters",
    "view",
    "check",
    "doctor",
    "use",
    "status",
    "detach",
    "time",
    "hook",
    "mcp",
    "update",  # reserved
    "version",
    "help",
    "-h",
    "--help",
}
WINDOWS_RESERVED = {
    "con",
    "prn",
    "aux",
    "nul",
    *(f"com{i}" for i in range(1, 10)),
    *(f"lpt{i}" for i in range(1, 10)),
}
ID_RE = re.compile(r"^[a-z][a-z0-9_-]{0,31}$")
CTRL_RE = re.compile(r"[\x00-\x1f\x7f]")


def disabled() -> bool:
    """Global kill-switch for shared hosts and autonomous workers (AGENTDOCK_DISABLE=1)."""
    return env_flag("AGENTDOCK_DISABLE")


def sanitize_inline(value: Any, max_len: int = 120) -> str:
    if not isinstance(value, str):
        return ""
    clean = CTRL_RE.sub(" ", value).strip()
    clean = re.sub(r"\s+", " ", clean)
    return clean[:max_len]


def safe_rel_path(value: Any, default: str) -> str:
    if not isinstance(value, str) or not value.strip():
        return default
    raw = sanitize_inline(value, 200)
    p = Path(raw)
    if p.is_absolute() or ".." in p.parts or raw.startswith(("~", "/", "\\")):
        return default
    return raw


def truncate_bytes(text: str, limit: int) -> str:
    raw = text.encode("utf-8")
    if len(raw) <= limit:
        return text
    suffix = "\n... (truncated)\n"
    cut = max(0, limit - len(suffix.encode("utf-8")))
    return raw[:cut].decode("utf-8", errors="ignore").rstrip() + suffix


def split_command(value: str) -> list[str]:
    """Split a command string into argv; on Windows surrounding quotes are removed per token."""
    if os.name != "nt":
        return shlex.split(value)
    parts = shlex.split(value, posix=False)
    return [p[1:-1] if len(p) >= 2 and p[0] == p[-1] and p[0] in "\"'" else p for p in parts]


def resolve_argv(dock_root: Path, argv: list[Any]) -> list[str] | None:
    """Resolve a locally consented argv: a relative executable path is taken from the dock."""
    if not argv:
        return None
    exe = str(argv[0])
    candidate = dock_root / exe if (os.sep in exe or "/" in exe) else None
    resolved = str(candidate) if (candidate and candidate.is_file()) else shutil.which(exe)
    if not resolved:
        return None
    return [resolved, *[str(x) for x in argv[1:]]]


class Problem(str):
    """A note about something that could not be done; `report` makes the command fail because of it."""


def report(notes: list[str]) -> int:
    """Print notes, problems to stderr. Returns the exit code."""
    problems = [n for n in dict.fromkeys(notes) if isinstance(n, Problem)]
    for note in notes:
        if not isinstance(note, Problem):
            print(note)
    for problem in problems:
        sys.stderr.write(f"agentdock: {problem}\n")
    return 1 if problems else 0


def display_path(p: str | Path) -> str:
    s = str(Path(p).expanduser())
    home = str(Path.home())
    if s == home:
        return "~"
    if s.startswith(home + os.sep):
        return "~" + s[len(home) :]
    return s


def real_path(p: str | Path) -> Path:
    return Path(os.path.realpath(str(Path(p).expanduser())))


def norm_key(p: Path) -> str:
    return os.path.normcase(str(real_path(p)))


def same_path(a: Path, b: Path) -> bool:
    try:
        if a.exists() and b.exists():
            return os.path.samefile(a, b)
    except OSError:
        pass
    return norm_key(a) == norm_key(b)


def is_inside(path: Path, directory: Path) -> bool:
    """`path` is `directory` or lies below it, symlinks resolved."""
    inner, outer = norm_key(path), norm_key(directory)
    return inner == outer or inner.startswith(outer.rstrip(os.sep) + os.sep)


def is_nested(a: Path, b: Path) -> bool:
    return not same_path(a, b) and (is_inside(a, b) or is_inside(b, a))


def is_link(p: Path) -> bool:
    """Symlink, or a Windows junction (Path.is_junction needs Python 3.12)."""
    try:
        info = os.lstat(p)
    except (OSError, ValueError):
        return False
    return stat.S_ISLNK(info.st_mode) or getattr(info, "st_reparse_tag", 0) == 0xA0000003  # mount point


def safe_write_path(base: Path, rel: Path) -> Path:
    cur = base
    for part in rel.parts:
        cur = cur / part
        if cur.is_symlink() or is_link(cur):
            raise SystemExit(f"agentdock: refused to write through symlink: {display_path(cur)}")
    return cur


def write_lf(path: Path, text: str) -> None:
    """Write UTF-8 text with LF line endings on every OS (Path.write_text(newline=) needs 3.10+)."""
    with open(path, "w", encoding="utf-8", newline="\n") as fh:
        fh.write(text)


def load_manifest(dock_dir: Path) -> dict[str, Any] | None:
    mf = dock_dir / "agentdock.json"
    if not mf.is_file() or mf.is_symlink():
        return None
    try:
        data = json.loads(mf.read_text(encoding="utf-8-sig"))
    except Exception:
        return None
    return data if isinstance(data, dict) else None


def manifest_version_ok(mf: dict[str, Any]) -> bool:
    ver = str(mf.get("agentdock", ""))
    return ver.split(".", 1)[0] == SUPPORTED_MAJOR


def wants_rules(mf: dict[str, Any]) -> bool:
    """The committed half of the consent: this dock asks for its parent's rules."""
    return mf.get("isolated") is not True and manifest_version_ok(mf) and mf.get("inherit") == "rules"


def effective_inherit(mf: dict[str, Any], entry: dict[str, Any] | None) -> str:
    """`rules` only if the manifest asks for it, this machine agreed and the dock may run here."""
    agreed = isinstance(entry, dict) and entry.get("inherit") == "rules"
    return "rules" if agreed and wants_rules(mf) and host_allowed(mf) else "none"


def current_hostname() -> str:
    """Short lower-case host name; AGENTDOCK_HOSTNAME overrides it (tests, containers)."""
    name = os.environ.get("AGENTDOCK_HOSTNAME") or socket.gethostname() or ""
    return name.split(".")[0].strip().lower()


def host_allowed(mf: dict[str, Any] | None) -> bool:
    """False when the manifest's `allowed_hosts` patterns exclude this machine. Fails closed:
    a present but malformed or empty list allows no host."""
    if not isinstance(mf, dict) or "allowed_hosts" not in mf:
        return True
    patterns = mf.get("allowed_hosts")
    if not isinstance(patterns, list) or not patterns or not all(isinstance(p, str) and p for p in patterns):
        return False
    host = current_hostname()
    return bool(host) and any(fnmatch.fnmatchcase(host, p.lower()) for p in patterns)


def host_refusal(dock_id: str) -> str:
    return f"dock '{dock_id}' is not allowed on host '{current_hostname()}' (manifest allowed_hosts)."


def entry_limit(entry: dict[str, Any] | None, key: str, default: float, ceiling: float) -> float:
    """Locally consented per-dock limit from the registry entry, clamped to (0, ceiling]."""
    value = (entry or {}).get(key)
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value <= 0:
        return default
    return min(float(value), ceiling)


def find_dock_root(cwd: Path) -> Path | None:
    cur = real_path(cwd)
    for candidate in (cur, *cur.parents):
        if (candidate / "agentdock.json").is_file():
            return candidate
    return None


def validate_dock_id(dock_id: str) -> None:
    if dock_id in SUBCOMMANDS or dock_id in WINDOWS_RESERVED or not ID_RE.fullmatch(dock_id):
        raise SystemExit(
            f"agentdock: invalid dock id '{dock_id}' (must match ^[a-z][a-z0-9_-]{{0,31}}$ and not be a reserved name)."
        )


def registry_path() -> Path:
    override = os.environ.get("AGENTDOCK_REGISTRY")
    if override:
        return Path(override).expanduser()
    if os.name == "nt":
        localapp = os.environ.get("LOCALAPPDATA")
        base = Path(localapp) if localapp else Path.home() / "AppData" / "Local"
        return base / "agentdock" / "registry.json"
    xdg = os.environ.get("XDG_CONFIG_HOME")
    if xdg and Path(xdg).is_absolute():
        base = Path(xdg)
    else:
        base = Path.home() / ".config"
    return base / "agentdock" / "registry.json"


@contextlib.contextmanager
def file_lock(lock_file: Path) -> Iterator[None]:
    """Exclusive advisory lock on `lock_file` (created if missing)."""
    with lock_file.open("a+b") as fh:
        if os.name == "nt":
            import msvcrt

            fh.seek(0)
            with contextlib.suppress(OSError):
                msvcrt.locking(fh.fileno(), msvcrt.LK_LOCK, 1)
            try:
                yield
            finally:
                fh.seek(0)
                with contextlib.suppress(OSError):
                    msvcrt.locking(fh.fileno(), msvcrt.LK_UNLCK, 1)
        else:
            import fcntl

            fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
            try:
                yield
            finally:
                fcntl.flock(fh.fileno(), fcntl.LOCK_UN)


def atomic_write(path: Path, text: str) -> None:
    """Replace `path` in one step; the new file is 0600 on POSIX (mkstemp default)."""
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}-", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(text)
            fh.flush()
            with contextlib.suppress(OSError):
                os.fsync(fh.fileno())
        for attempt in range(5):
            try:
                os.replace(tmp_name, path)
                break
            except PermissionError:  # Windows: another process has the file open
                if attempt == 4:
                    raise
                time.sleep(0.05 * (attempt + 1))
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp_name)
        raise


@contextlib.contextmanager
def registry_lock() -> Iterator[None]:
    rp = registry_path()
    rp.parent.mkdir(parents=True, exist_ok=True)
    with file_lock(rp.parent / (rp.name + ".lock")):
        yield


def load_registry() -> dict[str, Any]:
    rp = registry_path()
    if not rp.is_file():
        return {"version": REGISTRY_VERSION, "view": "auto", "docks": {}, "managed_links": {}, "managed_skills": {}}
    try:
        data = json.loads(rp.read_text(encoding="utf-8-sig"))
    except Exception as exc:
        raise SystemExit(f"agentdock: failed to parse registry {rp}: {exc}") from exc
    if not isinstance(data, dict) or not isinstance(data.get("docks"), dict):
        raise SystemExit(f"agentdock: invalid registry format in {rp}")
    data.setdefault("version", REGISTRY_VERSION)
    data.setdefault("view", "auto")
    if not isinstance(data.get("managed_links"), dict):
        data["managed_links"] = {}
    if not isinstance(data.get("managed_skills"), dict):
        data["managed_skills"] = {}
    return data


def save_registry(reg: dict[str, Any]) -> None:
    reg.setdefault("version", REGISTRY_VERSION)
    rp = registry_path()
    rp.parent.mkdir(parents=True, exist_ok=True)
    if os.name != "nt" and not os.environ.get("AGENTDOCK_REGISTRY"):
        with contextlib.suppress(OSError):
            os.chmod(rp.parent, 0o700)
    atomic_write(rp, json.dumps(reg, indent=2) + "\n")


def dock_path(reg: dict[str, Any], dock_id: str) -> Path | None:
    entry = reg.get("docks", {}).get(dock_id)
    if isinstance(entry, dict) and entry.get("path"):
        return real_path(entry["path"])
    return None


def find_registry_entry_by_path(reg: dict[str, Any], dock_root: Path) -> tuple[str | None, dict[str, Any] | None]:
    for dock_id, entry in reg.get("docks", {}).items():
        raw = entry.get("path") if isinstance(entry, dict) else None
        if not raw:
            continue
        if same_path(Path(raw).expanduser(), dock_root):
            return dock_id, entry
    return None, None


def has_cycle(docks: dict[str, Any], start_id: str) -> bool:
    seen: set[str] = set()
    cur: str | None = start_id
    while cur:
        if cur in seen:
            return True
        seen.add(cur)
        entry = docks.get(cur)
        if not isinstance(entry, dict):
            break
        cur = entry.get("parent")
    return False


def dock_problem(reg: dict[str, Any], dock_id: str) -> str:
    """Why this dock cannot be used on this machine right now, or '' if it can."""
    path = dock_path(reg, dock_id)
    if path is None:
        return f"unknown dock '{dock_id}'. Run 'dock' to list docks."
    if not path.is_dir():
        return f"dock '{dock_id}' path missing: {path}"
    mf = load_manifest(path)
    if not mf:
        return f"dock '{dock_id}' has missing or invalid agentdock.json."
    return "" if host_allowed(mf) else host_refusal(dock_id)


def is_isolated(path: Path | None) -> bool:
    return bool(path) and (load_manifest(path) or {}).get("isolated") is True


def rules_parent(reg: dict[str, Any], mf: dict[str, Any], entry: dict[str, Any]) -> str | None:
    """Id of the dock whose rules this one receives here, or None if anything stands in the way."""
    parent_id = entry.get("parent")
    if effective_inherit(mf, entry) != "rules" or not parent_id or dock_problem(reg, parent_id):
        return None
    parent_mf = load_manifest(dock_path(reg, parent_id)) or {}
    return parent_id if parent_mf.get("isolated") is not True and manifest_version_ok(parent_mf) else None


def validate_attach_target(reg: dict[str, Any], dock_id: str) -> tuple[Path, dict[str, Any], dict[str, Any]]:
    """(path, manifest, registry entry) of a dock this machine agreed to attach; exits otherwise."""
    validate_dock_id(dock_id)
    problem = dock_problem(reg, dock_id)
    if problem:
        raise SystemExit(f"agentdock: {problem}")
    entry = reg["docks"][dock_id]
    target = real_path(entry["path"])
    mf = load_manifest(target) or {}
    if mf.get("isolated") is True:
        raise SystemExit(f"agentdock: dock '{dock_id}' is marked isolated and cannot be attached.")
    if entry.get("attach") not in ("read", "full"):
        raise SystemExit(
            f"agentdock: dock '{dock_id}' is not attachable "
            f"(run: dock link {dock_id} {display_path(target)} --attach read|full)."
        )
    return target, mf, entry
