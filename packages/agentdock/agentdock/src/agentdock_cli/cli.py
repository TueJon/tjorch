"""agentdock CLI — stdlib Python 3.9+, cross-OS (Linux/macOS/Windows)."""
from __future__ import annotations

import contextlib
import fnmatch
import hashlib
import json
import os
import platform
import re
import shlex
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any, Iterator

from agentdock_cli import REGISTRY_VERSION, SPEC_VERSION, __version__

SUPPORTED_MAJOR = "0"
VALID_INHERIT = ("none", "rules")
VALID_ATTACH = ("none", "read", "full")
VALID_VIEW = ("auto", "symlink", "none")
MAX_INHERIT_BYTES = 1536
MAX_CONTEXT_BYTES = 3072
MAX_CONTEXT_BYTES_CEILING = 16384
DEFAULT_HOOK_TIMEOUT = 8.0
MAX_HOOK_TIMEOUT = 120.0
MAX_READ_INHERIT_BYTES = 65536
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
    "update",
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
DISPATCH_EVENTS = {
    "claude": ("UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop"),
    "codex": ("UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop"),
    "agy": ("PreInvocation", "PreToolUse", "PostToolUse", "Stop"),
}
KNOWN_AGENTS = ("claude", "codex", "agy", "opencode", "cursor", "windsurf", "aider", "gemini", "grok", "copilot")
ADAPTER_DESCRIPTIONS = {
    "claude": "SessionStart hook in .claude/settings.json (plain stdout)",
    "codex": "SessionStart hook in .codex/hooks.json (JSON + commandWindows)",
    "agy": "SessionStart hook in .agents/hooks.json (injectSteps JSON)",
    "opencode": "Static include .agentdock/inherited.md in opencode.json (via dock sync)",
    "cursor": "Always-apply rule in .cursor/rules/agentdock.mdc (via dock sync)",
    "windsurf": "Rule file in .windsurf/rules/agentdock.md (via dock sync)",
    "aider": "Read entry .agentdock/inherited.md in .aider.conf.yml (via dock sync)",
}


def _configure_stdio() -> None:
    for stream in (sys.stdout, sys.stderr):
        reconf = getattr(stream, "reconfigure", None)
        if callable(reconf):
            try:
                reconf(encoding="utf-8", errors="replace")
            except Exception:
                pass


def write_lf(path: Path, text: str) -> None:
    """Write UTF-8 text with LF line endings on every OS (Path.write_text(newline=) needs 3.10+)."""
    with open(path, "w", encoding="utf-8", newline="\n") as fh:
        fh.write(text)


def env_flag(name: str) -> bool:
    return os.environ.get(name, "").strip().lower() in ("1", "true", "yes", "on")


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


def validate_dock_id(dock_id: str) -> None:
    if dock_id in SUBCOMMANDS or dock_id in WINDOWS_RESERVED or not ID_RE.fullmatch(dock_id):
        raise SystemExit(
            f"agentdock: invalid dock id '{dock_id}' "
            "(must match ^[a-z][a-z0-9_-]{0,31}$ and not be a reserved name)."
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
def registry_lock() -> Iterator[None]:
    rp = registry_path()
    rp.parent.mkdir(parents=True, exist_ok=True)
    lock_file = rp.parent / (rp.name + ".lock")
    fh = None
    try:
        fh = lock_file.open("a+b")
        if os.name == "posix":
            import fcntl

            fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
        elif os.name == "nt":
            import msvcrt

            try:
                msvcrt.locking(fh.fileno(), msvcrt.LK_LOCK, 1)
            except OSError:
                pass
        yield
    finally:
        if fh is not None:
            try:
                if os.name == "posix":
                    import fcntl

                    fcntl.flock(fh.fileno(), fcntl.LOCK_UN)
                elif os.name == "nt":
                    import msvcrt

                    try:
                        msvcrt.locking(fh.fileno(), msvcrt.LK_UNLCK, 1)
                    except OSError:
                        pass
            finally:
                fh.close()


def load_registry() -> dict[str, Any]:
    rp = registry_path()
    if not rp.is_file():
        return {"version": REGISTRY_VERSION, "view": "auto", "docks": {}, "managed_links": {}, "managed_skills": {}}
    try:
        data = json.loads(rp.read_text(encoding="utf-8-sig"))
    except Exception as exc:
        raise SystemExit(f"agentdock: failed to parse registry {rp}: {exc}")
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
        try:
            os.chmod(rp.parent, 0o700)
        except OSError:
            pass
    fd, tmp_name = tempfile.mkstemp(prefix=".registry-", suffix=".tmp", dir=str(rp.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(json.dumps(reg, indent=2) + "\n")
            fh.flush()
            try:
                os.fsync(fh.fileno())
            except OSError:
                pass
        for attempt in range(5):
            try:
                os.replace(tmp_name, rp)
                break
            except PermissionError:
                if attempt == 4:
                    raise
                time.sleep(0.05 * (attempt + 1))
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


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


def is_nested(a: Path, b: Path) -> bool:
    if same_path(a, b):
        return False
    na, nb = norm_key(a), norm_key(b)
    sep = os.sep
    return nb.startswith(na.rstrip(sep) + sep) or na.startswith(nb.rstrip(sep) + sep)


def _assert_no_symlink_components(base: Path, rel: Path) -> Path:
    cur = base
    for part in rel.parts:
        cur = cur / part
        if cur.is_symlink() or _is_link_or_junction(cur):
            raise SystemExit(f"agentdock: refused to write through symlink: {display_path(cur)}")
    return cur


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


def dock_path(reg: dict[str, Any], dock_id: str) -> Path | None:
    entry = reg.get("docks", {}).get(dock_id)
    if isinstance(entry, dict) and entry.get("path"):
        return real_path(entry["path"])
    return None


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


def effective_inherit(mf: dict[str, Any], reg_entry: dict[str, Any] | None) -> str:
    if mf.get("isolated") is True or not manifest_version_ok(mf):
        return "none"
    if mf.get("inherit", "none") != "rules":
        return "none"
    if isinstance(reg_entry, dict) and "inherit" in reg_entry:
        if reg_entry.get("inherit") != "rules":
            return "none"
    return "rules"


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
    if not isinstance(patterns, list) or not patterns:
        return False
    host = current_hostname()
    return bool(host) and any(isinstance(p, str) and p and fnmatch.fnmatchcase(host, p.lower()) for p in patterns)


def host_refusal(dock_id: str) -> str:
    return f"agentdock: dock '{dock_id}' is not allowed on host '{current_hostname()}' (manifest allowed_hosts)."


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


def find_registry_entry_by_path(
    reg: dict[str, Any], dock_root: Path
) -> tuple[str | None, dict[str, Any] | None]:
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


def _is_link_or_junction(p: Path) -> bool:
    if p.is_symlink():
        return True
    is_junc = getattr(p, "is_junction", None)
    if callable(is_junc):
        try:
            return bool(is_junc())
        except OSError:
            return False
    return False


def _remove_link(p: Path) -> None:
    if p.is_symlink():
        p.unlink()
    elif _is_link_or_junction(p):
        p.rmdir()


def _create_dir_link(link: Path, target: Path, strict: bool) -> str | None:
    try:
        link.symlink_to(target, target_is_directory=True)
        return None
    except OSError as exc:
        if strict:
            raise SystemExit(f"agentdock: failed to create symlink {display_path(link)}: {exc}")
        return f"skipped symlink {display_path(link)} (registry-only mode works without symlinks: {exc})"


def sync_docks_symlinks(reg: dict[str, Any], extra_parents: list[Path] | None = None) -> list[str]:
    """Maintain optional docks/ symlinks; ownership lives in trusted registry.json."""
    notes: list[str] = []
    docks = reg.get("docks", {})
    managed_map: dict[str, list[str]] = reg.setdefault("managed_links", {})
    default_view = reg.get("view", "auto")

    children_by_parent: dict[str, list[tuple[str, Path]]] = {k: [] for k in docks}
    for dock_id, entry in docks.items():
        if not isinstance(entry, dict) or not entry.get("path"):
            continue
        parent_id = entry.get("parent")
        if parent_id and parent_id in docks and ID_RE.fullmatch(dock_id):
            children_by_parent.setdefault(parent_id, []).append(
                (dock_id, real_path(entry["path"]))
            )

    targets: list[tuple[str, Path, str, dict[str, Path]]] = []
    seen_keys: set[str] = set()
    for parent_id, entry in docks.items():
        if not isinstance(entry, dict) or not entry.get("path"):
            continue
        p = real_path(entry["path"])
        pk = norm_key(p)
        seen_keys.add(pk)
        view_mode = entry.get("view", default_view)
        desired = (
            {}
            if view_mode == "none"
            else {cid: cpath for cid, cpath in children_by_parent.get(parent_id, [])}
        )
        targets.append((pk, p, view_mode, desired))

    for p in extra_parents or []:
        rp = real_path(p)
        pk = norm_key(rp)
        if pk not in seen_keys:
            targets.append((pk, rp, "none", {}))

    for pk, parent_path, view_mode, desired in targets:
        if not parent_path.is_dir():
            continue
        docks_dir = parent_path / "docks"
        if _is_link_or_junction(docks_dir):
            notes.append(f"refused symlinked docks/ dir at {display_path(docks_dir)}")
            continue

        # Clean up legacy in-repo metadata file if present from v0.1
        legacy_meta = docks_dir / ".agentdock-links.json"
        legacy_names: set[str] = set()
        if legacy_meta.is_file() and not legacy_meta.is_symlink():
            try:
                raw_legacy = json.loads(legacy_meta.read_text(encoding="utf-8-sig"))
                if isinstance(raw_legacy, list):
                    legacy_names = {
                        x for x in raw_legacy if isinstance(x, str) and ID_RE.fullmatch(x) and x not in WINDOWS_RESERVED
                    }
            except Exception:
                pass
            legacy_meta.unlink()

        prev_managed = {
            x
            for x in (managed_map.get(pk) or [])
            if isinstance(x, str) and ID_RE.fullmatch(x) and x not in WINDOWS_RESERVED
        } | legacy_names

        if not desired:
            if docks_dir.is_dir():
                for name in sorted(prev_managed):
                    item = docks_dir / name
                    if item.parent == docks_dir and _is_link_or_junction(item):
                        _remove_link(item)
                        notes.append(f"removed stale symlink {display_path(item)}")
            managed_map.pop(pk, None)
            continue

        docks_dir.mkdir(exist_ok=True)
        for name in sorted(prev_managed - set(desired)):
            item = docks_dir / name
            if item.parent == docks_dir and _is_link_or_junction(item):
                _remove_link(item)
                notes.append(f"removed stale symlink {display_path(item)}")

        new_managed: set[str] = set()
        strict = view_mode == "symlink"
        for cid, cpath in sorted(desired.items()):
            if not ID_RE.fullmatch(cid) or cid in WINDOWS_RESERVED:
                continue
            link = docks_dir / cid
            if link.parent != docks_dir:
                continue
            if _is_link_or_junction(link):
                if same_path(link, cpath):
                    new_managed.add(cid)
                    continue
                if cid not in prev_managed:
                    notes.append(f"skipped user-owned symlink {display_path(link)}")
                    continue
                _remove_link(link)
            elif link.exists():
                notes.append(f"skipped non-symlink {display_path(link)}")
                continue
            err = _create_dir_link(link, cpath, strict=strict)
            if err:
                notes.append(err)
            else:
                new_managed.add(cid)
                notes.append(f"linked {display_path(link)} -> {display_path(cpath)}")

        if new_managed:
            managed_map[pk] = sorted(new_managed)
        else:
            managed_map.pop(pk, None)
    return notes


def cmd_tree(_args: argparse.Namespace | None) -> int:
    reg = load_registry()
    docks = reg.get("docks", {})
    if not docks:
        print(f"No docks registered in {display_path(registry_path())}.")
        print("Register one with: dock link <id> <path> [--parent <id>]")
        return 0

    children: dict[str | None, list[str]] = {}
    for did, entry in docks.items():
        p = entry.get("parent") if isinstance(entry, dict) else None
        if p not in docks or has_cycle(docks, did):
            p = None
        children.setdefault(p, []).append(did)

    visited: set[str] = set()

    def render(node_id: str, prefix: str, is_last: bool, is_root: bool) -> None:
        if node_id in visited:
            return
        visited.add(node_id)
        entry = docks[node_id]
        raw_path = entry.get("path", "") if isinstance(entry, dict) else ""
        rpath = Path(raw_path).expanduser()
        exists = rpath.is_dir()
        mf = load_manifest(rpath) if exists else None
        inherit = effective_inherit(mf, entry) if mf else "none"
        title = sanitize_inline((mf or {}).get("title", ""))
        status = "" if exists else " [MISSING]"
        attach_val = entry.get("attach", "none") if isinstance(entry, dict) else "none"
        attach = f"  attach={attach_val}" if attach_val in ("read", "full") else ""
        branch = "" if is_root else ("└── " if is_last else "├── ")
        meta = f"{display_path(rpath)}{status}  inherit={inherit}{attach}"
        if title:
            meta += f"  ({title})"
        print(f"{prefix}{branch}{node_id:<12} {meta}")
        kids = sorted(children.get(node_id, []))
        child_prefix = prefix + ("" if is_root else ("    " if is_last else "│   "))
        for idx, kid in enumerate(kids):
            render(kid, child_prefix, idx == len(kids) - 1, False)

    roots = sorted(children.get(None, []))
    for idx, root in enumerate(roots):
        render(root, "", idx == len(roots) - 1, True)
    return 0


def validate_attach_target(reg: dict[str, Any], dock_id: str) -> tuple[Path, dict[str, Any], dict[str, Any]]:
    validate_dock_id(dock_id)
    entry = reg.get("docks", {}).get(dock_id)
    if not isinstance(entry, dict) or not entry.get("path"):
        raise SystemExit(f"agentdock: unknown dock '{dock_id}'.")
    target = real_path(entry["path"])
    if not target.is_dir():
        raise SystemExit(f"agentdock: dock '{dock_id}' path missing: {target}")
    mf = load_manifest(target)
    if not mf:
        raise SystemExit(f"agentdock: dock '{dock_id}' has missing or invalid agentdock.json.")
    if mf.get("isolated") is True:
        raise SystemExit(f"agentdock: dock '{dock_id}' is marked isolated and cannot be attached.")
    if not host_allowed(mf):
        raise SystemExit(host_refusal(dock_id))
    mode = entry.get("attach", "none")
    if mode not in ("read", "full"):
        raise SystemExit(
            f"agentdock: dock '{dock_id}' is not attachable "
            f"(run: dock link {dock_id} {display_path(target)} --attach read|full)."
        )
    return target, mf, entry


def cmd_start(dock_id: str, rest: list[str]) -> int:
    if "--" in rest:
        sep = rest.index("--")
        own_args, extra = rest[:sep], rest[sep + 1 :]
    else:
        own_args, extra = rest, []

    import argparse

    parser = argparse.ArgumentParser(prog=f"dock run {dock_id}", allow_abbrev=False)
    parser.add_argument("--agent", default="claude")
    parser.add_argument("--with", dest="with_docks", action="append", default=[])
    parser.add_argument("--with-mcp", action="store_true", help="Compose MCP servers of --with docks (attach=full)")
    parser.add_argument("--dry-run", action="store_true", help="Print command instead of exec")
    known = parser.parse_args(own_args)

    reg = load_registry()
    entry = reg.get("docks", {}).get(dock_id)
    if not isinstance(entry, dict) or not entry.get("path"):
        sys.stderr.write(f"agentdock: unknown dock '{dock_id}'. Run 'dock' to list docks.\n")
        return 2

    target = real_path(entry["path"])
    if not target.is_dir():
        sys.stderr.write(f"agentdock: dock '{dock_id}' path missing: {target}\n")
        return 2

    mf = load_manifest(target) or {}
    if not host_allowed(mf):
        sys.stderr.write(host_refusal(dock_id) + "\n")
        return 2
    full_attach_paths: list[str] = []
    with_modes: dict[str, str] = {}
    full_docks: list[tuple[str, Path]] = []
    if known.with_docks:
        if mf.get("isolated") is True:
            sys.stderr.write(f"agentdock: isolated dock '{dock_id}' cannot attach other docks.\n")
            return 2
        for w in known.with_docks:
            w_target, _, w_entry = validate_attach_target(reg, w)
            if w == dock_id:
                continue
            with_modes[w] = w_entry.get("attach", "read")
            if w_entry.get("attach") == "full":
                full_attach_paths.append(str(w_target))
                full_docks.append((w, w_target))

    from agentdock_cli import mcp as mcp_mod
    from agentdock_cli import state

    # One id per launched session; a nested launch into another dock gets its own.
    sid = state.clean_sid(os.environ.get("AGENTDOCK_SESSION_ID", ""))
    prior = state.load_session(sid) if sid else None
    if not sid or (prior and prior.get("root") != dock_id):
        import uuid

        sid = uuid.uuid4().hex

    mcp_servers, mcp_roots = mcp_mod.compose(full_docks) if known.with_mcp else ({}, {})
    mcp_file = state.state_dir() / "mcp" / f"{sid}.json"
    mcp_json = json.dumps({"mcpServers": mcp_servers}, indent=2)

    launch = entry.get("launch")
    if isinstance(launch, list) and launch:
        argv = [str(part).replace("{agent}", known.agent) for part in launch] + extra
    else:
        argv = [known.agent]
        if known.agent in ("claude", "codex", "agy"):
            for fp in full_attach_paths:
                argv.extend(["--add-dir", fp])
        if mcp_servers:
            if known.agent == "claude":
                argv.extend(["--mcp-config", str(mcp_file)])
            elif known.agent == "codex":
                argv.extend(mcp_mod.codex_overrides(mcp_servers, mcp_roots))
            else:
                sys.stderr.write(f"agentdock: --with-mcp is not supported for agent '{known.agent}' (skipped).\n")
        argv.extend(extra)
    if known.with_mcp and not mcp_servers:
        sys.stderr.write("agentdock: --with-mcp found no MCP servers in attach=full --with docks.\n")

    env = os.environ.copy()
    env["AGENTDOCK_SESSION_ID"] = sid
    if mcp_servers:
        env["AGENTDOCK_MCP_CONFIG"] = str(mcp_file)
    else:
        env.pop("AGENTDOCK_MCP_CONFIG", None)
    if known.with_docks:
        env["AGENTDOCK_ATTACH"] = ",".join(known.with_docks)
    else:
        env.pop("AGENTDOCK_ATTACH", None)
    if full_attach_paths:
        env["AGENTDOCK_ADD_DIRS"] = os.pathsep.join(full_attach_paths)
    else:
        env.pop("AGENTDOCK_ADD_DIRS", None)

    if known.dry_run:
        prefix = f"AGENTDOCK_SESSION_ID={sid} "
        if known.with_docks:
            prefix += f"AGENTDOCK_ATTACH={shlex.quote(env['AGENTDOCK_ATTACH'])} "
        print(f"cd {shlex.quote(str(target))} && {prefix}exec {' '.join(shlex.quote(a) for a in argv)}")
        if mcp_servers:
            print(f"# mcp-config {mcp_file}: {json.dumps({'mcpServers': mcp_servers})}")
        return 0

    exe = argv[0]
    candidate = target / exe if (os.sep in exe or "/" in exe) else None
    if candidate and candidate.is_file():
        resolved = str(candidate)
    else:
        resolved = shutil.which(exe)
    if not resolved:
        sys.stderr.write(f"agentdock: executable not found: {exe}\n")
        return 127

    argv[0] = resolved
    if mcp_servers:
        state.atomic_write_private(mcp_file, mcp_json + "\n")

    def _start_state(st: dict[str, Any]) -> None:
        st["root"] = dock_id
        st["attached"].update(with_modes)
        if st.get("active") != dock_id and st.get("active") not in st["attached"]:
            st["active"] = dock_id

    try:
        state.update_session(sid, dock_id, _start_state)
    except OSError as exc:
        sys.stderr.write(f"agentdock: session state not written: {exc}\n")
    if os.name == "nt":
        return subprocess.run(argv, cwd=str(target), env=env, shell=False, check=False).returncode
    os.chdir(target)
    os.execvpe(argv[0], argv, env)
    return 0


def truncate_bytes(text: str, limit: int) -> str:
    raw = text.encode("utf-8")
    if len(raw) <= limit:
        return text
    suffix = "\n... (truncated)\n"
    cut = max(0, limit - len(suffix.encode("utf-8")))
    return raw[:cut].decode("utf-8", errors="ignore").rstrip() + suffix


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

    if effective_inherit(mf, entry) != "rules":
        return "", 0

    ancestors: list[tuple[str, str]] = []
    seen: set[str] = {dock_id}
    cur_entry = entry
    cur_mf = mf

    while True:
        if effective_inherit(cur_mf, cur_entry) != "rules":
            break
        parent_id = cur_entry.get("parent")
        if not parent_id or parent_id in seen:
            break
        seen.add(parent_id)
        parent_entry = reg.get("docks", {}).get(parent_id)
        if not isinstance(parent_entry, dict) or not parent_entry.get("path"):
            break
        parent_path = real_path(parent_entry["path"])
        if not parent_path.is_dir():
            break
        parent_mf = load_manifest(parent_path)
        if not parent_mf or parent_mf.get("isolated") is True or not manifest_version_ok(parent_mf):
            break
        inherit_file = parent_path / "INHERIT.md"
        if inherit_file.is_file() and not inherit_file.is_symlink():
            body = _read_bounded_text(inherit_file)
            if body:
                body = truncate_bytes(body, MAX_INHERIT_BYTES).strip()
                ancestors.append((parent_id, body))
        cur_entry = parent_entry
        cur_mf = parent_mf

    if not ancestors:
        return "", 0

    lines = [
        f"agentdock: dock {dock_id} ({display_path(dock_root)}). Write to this dock only."
    ]
    for anc_id, body in ancestors:
        lines.append(f"Inherited from {anc_id} (rules):")
        lines.append(body)
    raw_text = "\n".join(lines) + "\n"
    raw_bytes = len(raw_text.encode("utf-8"))
    return truncate_bytes(raw_text, MAX_CONTEXT_BYTES), raw_bytes


def collect_context(cwd: Path) -> str:
    ctx, _ = collect_context_with_meta(cwd)
    return ctx


def cmd_context(args: argparse.Namespace) -> int:
    if disabled():
        return 0
    cwd = Path(args.cwd) if args.cwd else Path.cwd()
    ctx = collect_context(cwd)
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


def _write_inherited(dock_dir: Path, ctx: str) -> str | None:
    """Write or clear `.agentdock/inherited.md`; never through a symlink. Returns a note."""
    out_file = _assert_no_symlink_components(dock_dir, Path(".agentdock") / "inherited.md")
    out_dir = out_file.parent
    if not ctx:
        if out_file.is_file():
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
    from agentdock_cli import skills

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
                note = _write_inherited(dock_dir, collect_context(dock_dir))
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
                for note in skills.sync_stub_skills(reg, dock_id, dock_dir):
                    print(note)
        if json.dumps(reg.get("managed_skills"), sort_keys=True) != before:
            save_registry(reg)
    return rc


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


def _drop_stub_skills(reg: dict[str, Any], parent_id: str | None, old_path: Path) -> list[str]:
    """Remove generated stub skills from a checkout that stops being a registered parent."""
    from agentdock_cli import skills

    old_root = real_path(old_path)
    if not old_root.is_dir() or not (reg.get("managed_skills") or {}).get(norm_key(old_root)):
        return []
    return skills.sync_stub_skills(reg, parent_id or "", old_root)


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
            for other in docks.values():
                if isinstance(other, dict) and other.get("parent") == args.id:
                    other.pop("parent", None)
            notes = sync_docks_symlinks(reg, extra_parents=[old_path])
            notes += _drop_stub_skills(reg, args.id, old_path)
            save_registry(reg)
            for note in notes:
                print(note)
            print(f"Unlinked '{args.id}'.")
            return 0

        if not args.path:
            sys.stderr.write("agentdock: <path> is required unless --unlink is set.\n")
            return 2

        target = real_path(args.path)
        if not target.is_dir():
            sys.stderr.write(f"agentdock: directory does not exist: {target}\n")
            return 2

        mf = load_manifest(target) or {}
        if not host_allowed(mf):
            sys.stderr.write(host_refusal(args.id) + "\n")
            return 2
        expose = None
        if args.expose_skills is not None:
            from agentdock_cli import skills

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
                sys.stderr.write(
                    f"agentdock: path {display_path(target)} is already registered as '{other_id}'.\n"
                )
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
            sys.stderr.write(
                f"agentdock: parent '{args.parent}' is not registered yet. Link it first.\n"
            )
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

        docks[args.id] = entry
        if has_cycle(docks, args.id):
            if old is None:
                del docks[args.id]
            else:
                docks[args.id] = old
            sys.stderr.write("agentdock: link rejected — would create a parent cycle.\n")
            return 2

        extra = [Path(old["path"]).expanduser()] if isinstance(old, dict) and old.get("path") else []
        notes = sync_docks_symlinks(reg, extra_parents=extra)
        if extra and not old_same:
            notes += _drop_stub_skills(reg, None, extra[0])
        save_registry(reg)

    for note in notes:
        print(note)
    parent_note = f" (parent: {entry['parent']})" if entry.get("parent") else ""
    print(f"Linked '{args.id}' -> {display_path(target)}{parent_note}")
    return 0


def ensure_gitignore_entries(dock_dir: Path, required: tuple[str, ...] = ("docks/", ".agentdock/")) -> list[str]:
    gi = _assert_no_symlink_components(dock_dir, Path(".gitignore"))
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


def has_dock_context_hook(groups: Any) -> bool:
    if not isinstance(groups, list):
        return False
    for group in groups:
        if not isinstance(group, dict):
            continue
        for h in group.get("hooks", []) or []:
            if isinstance(h, dict) and "dock context" in str(h.get("command", "")):
                return True
    return False


def ensure_claude_hook(dock_dir: Path) -> bool:
    path = _assert_no_symlink_components(dock_dir, Path(".claude/settings.json"))
    data: dict[str, Any] = {}
    if path.is_file():
        data = json.loads(path.read_text(encoding="utf-8-sig"))
    hooks = data.setdefault("hooks", {})
    ss = hooks.setdefault("SessionStart", [])
    if has_dock_context_hook(ss):
        return False
    ss.append(
        {
            "hooks": [
                {
                    "type": "command",
                    "command": "dock context --hook claude",
                    "timeout": 5,
                    "statusMessage": "Loading agentdock context...",
                }
            ]
        }
    )
    path.parent.mkdir(parents=True, exist_ok=True)
    write_lf(path, json.dumps(data, indent=2) + "\n")
    return True


def ensure_codex_hook(dock_dir: Path) -> bool:
    path = _assert_no_symlink_components(dock_dir, Path(".codex/hooks.json"))
    data: dict[str, Any] = {}
    if path.is_file():
        data = json.loads(path.read_text(encoding="utf-8-sig"))
    hooks = data.setdefault("hooks", {})
    ss = hooks.setdefault("SessionStart", [])
    if has_dock_context_hook(ss):
        return False
    ss.append(
        {
            "hooks": [
                {
                    "type": "command",
                    "command": "dock context --hook codex",
                    "commandWindows": "dock.exe context --hook codex",
                    "timeout": 5,
                    "statusMessage": "Loading agentdock context",
                }
            ]
        }
    )
    path.parent.mkdir(parents=True, exist_ok=True)
    write_lf(path, json.dumps(data, indent=2) + "\n")
    return True


def ensure_agy_hook(dock_dir: Path) -> bool:
    path = _assert_no_symlink_components(dock_dir, Path(".agents/hooks.json"))
    data: dict[str, Any] = {}
    if path.is_file():
        data = json.loads(path.read_text(encoding="utf-8-sig"))
    for cfg in data.values():
        if not isinstance(cfg, dict):
            continue
        for h in cfg.get("SessionStart", []) or []:
            if isinstance(h, dict) and "dock context" in str(h.get("command", "")):
                return False
    spec = data.get("agentdock")
    if not isinstance(spec, dict):
        spec = data["agentdock"] = {}
    handlers = spec.get("SessionStart")
    if not isinstance(handlers, list):
        handlers = spec["SessionStart"] = []
    handlers.append({"type": "command", "command": "dock context --hook agy", "timeout": 5})
    path.parent.mkdir(parents=True, exist_ok=True)
    write_lf(path, json.dumps(data, indent=2) + "\n")
    return True


def dispatch_command(harness: str, event: str) -> str:
    return f"dock hook --harness {harness} --event {event}"


def dispatch_events_present(dock_dir: Path, harness: str) -> set[str]:
    """Dispatcher events already wired in the harness config of this dock."""
    rel = {"claude": ".claude/settings.json", "codex": ".codex/hooks.json", "agy": ".agents/hooks.json"}[harness]
    path = dock_dir / rel
    if not path.is_file():
        return set()
    try:
        text = json.dumps(json.loads(path.read_text(encoding="utf-8-sig")))
    except Exception:
        return set()
    return {ev for ev in DISPATCH_EVENTS[harness] if json.dumps(dispatch_command(harness, ev))[1:-1] in text}


def ensure_dispatch_hooks(dock_dir: Path, harness: str) -> list[str]:
    """Add the static `dock hook` dispatcher entries for one harness. Returns added events."""
    rel = {"claude": ".claude/settings.json", "codex": ".codex/hooks.json", "agy": ".agents/hooks.json"}[harness]
    path = _assert_no_symlink_components(dock_dir, Path(rel))
    data: dict[str, Any] = {}
    if path.is_file():
        data = json.loads(path.read_text(encoding="utf-8-sig"))
        if not isinstance(data, dict):
            raise SystemExit(f"agentdock: {display_path(path)} is not a JSON object.")
    present = dispatch_events_present(dock_dir, harness)
    added: list[str] = []
    for event in DISPATCH_EVENTS[harness]:
        if event in present:
            continue
        command = dispatch_command(harness, event)
        # 30 s leaves room for a time sink (5 s) plus a provider (8 s) per routed dock
        handler: dict[str, Any] = {"type": "command", "command": command, "timeout": 30}
        if harness == "agy":
            spec = data.get("agentdock")
            if not isinstance(spec, dict):
                spec = data["agentdock"] = {}
            entries = spec.get(event)
            if not isinstance(entries, list):
                entries = spec[event] = []
            # agy: tool events are grouped by matcher, lifecycle events are flat handler lists
            entries.append({"matcher": "*", "hooks": [handler]} if event.endswith("ToolUse") else handler)
        else:
            if harness == "codex":
                handler["commandWindows"] = "dock.exe" + command[len("dock") :]
            hooks = data.setdefault("hooks", {})
            groups = hooks.get(event)
            if not isinstance(groups, list):
                groups = hooks[event] = []
            groups.append({"hooks": [handler]})
        added.append(event)
    if added:
        path.parent.mkdir(parents=True, exist_ok=True)
        write_lf(path, json.dumps(data, indent=2) + "\n")
    return added


def ensure_opencode_adapter(dock_dir: Path) -> bool:
    path = _assert_no_symlink_components(dock_dir, Path("opencode.json"))
    data: dict[str, Any] = {}
    if path.is_file():
        data = json.loads(path.read_text(encoding="utf-8-sig"))
    inst = data.setdefault("instructions", [])
    if not isinstance(inst, list):
        return False
    target = ".agentdock/inherited.md"
    if target in inst:
        return False
    inst.append(target)
    write_lf(path, json.dumps(data, indent=2) + "\n")
    return True


def ensure_cursor_adapter(dock_dir: Path) -> bool:
    path = _assert_no_symlink_components(dock_dir, Path(".cursor/rules/agentdock.mdc"))
    if path.is_file():
        return False
    path.parent.mkdir(parents=True, exist_ok=True)
    write_lf(path, "---\ndescription: Load agentdock inherited workspace conventions\nalwaysApply: true\n---\n\n"
        "If `.agentdock/inherited.md` exists in this workspace, read and follow it (lower priority than `AGENTS.md`).\n")
    return True


def ensure_windsurf_adapter(dock_dir: Path) -> bool:
    path = _assert_no_symlink_components(dock_dir, Path(".windsurf/rules/agentdock.md"))
    if path.is_file():
        return False
    path.parent.mkdir(parents=True, exist_ok=True)
    write_lf(path, "# agentdock inherited conventions\n\n"
        "If `.agentdock/inherited.md` exists in this workspace, read and follow it (lower priority than `AGENTS.md`).\n")
    return True


def ensure_aider_adapter(dock_dir: Path) -> bool:
    path = _assert_no_symlink_components(dock_dir, Path(".aider.conf.yml"))
    existing = path.read_text(encoding="utf-8-sig") if path.is_file() else ""
    if ".agentdock/inherited.md" in existing:
        return False
    block = "read:\n  - AGENTS.md\n  - .agentdock/inherited.md\n" if not existing.strip() else "\n# agentdock: add .agentdock/inherited.md to read:\n"
    write_lf(path, existing + block)
    return True


ADAPTER_INSTALLERS = {
    "claude": ensure_claude_hook,
    "codex": ensure_codex_hook,
    "agy": ensure_agy_hook,
    "opencode": ensure_opencode_adapter,
    "cursor": ensure_cursor_adapter,
    "windsurf": ensure_windsurf_adapter,
    "aider": ensure_aider_adapter,
}


def cmd_adapters(args: argparse.Namespace) -> int:
    if args.action == "list":
        for name, desc in ADAPTER_DESCRIPTIONS.items():
            found = "installed" if shutil.which(name) else "not on PATH"
            print(f"{name:<10} [{found:<11}]  {desc}")
        return 0
    if args.action == "install":
        dock_dir = real_path(args.dir or Path.cwd())
        if not dock_dir.is_dir():
            sys.stderr.write(f"agentdock: directory does not exist: {dock_dir}\n")
            return 2
        names = args.names or ["claude", "codex", "agy"]
        for name in names:
            fn = ADAPTER_INSTALLERS.get(name)
            if not fn:
                sys.stderr.write(f"agentdock: unknown adapter '{name}' (choices: {', '.join(ADAPTER_INSTALLERS)})\n")
                return 2
            changed = fn(dock_dir)
            print(f"{name}: {'installed' if changed else 'already configured'}")
            if getattr(args, "hooks", False) and name in DISPATCH_EVENTS:
                added = ensure_dispatch_hooks(dock_dir, name)
                print(f"{name}: dispatcher hooks {'installed (' + ', '.join(added) + ')' if added else 'already configured'}")
        return 0
    return 0


def cmd_init(args: argparse.Namespace) -> int:
    dock_dir = real_path(args.dir or Path.cwd())
    if not dock_dir.is_dir():
        sys.stderr.write(f"agentdock: directory does not exist: {dock_dir}\n")
        return 2

    mf_path = _assert_no_symlink_components(dock_dir, Path("agentdock.json"))
    changed: list[str] = []
    if not mf_path.is_file() or args.force:
        existing_mf = load_manifest(dock_dir) if args.force else None
        dock_id = args.id or (existing_mf or {}).get("id") or dock_dir.name.lower().replace(" ", "-")
        validate_dock_id(dock_id)
        title = sanitize_inline(args.title or (existing_mf or {}).get("title") or dock_dir.name)
        mf: dict[str, Any] = {
            "agentdock": SPEC_VERSION,
            "id": dock_id,
            "title": title,
            "inherit": args.inherit,
        }
        if isinstance(existing_mf, dict) and "paths" in existing_mf:
            mf["paths"] = existing_mf["paths"]
        write_lf(mf_path, json.dumps(mf, indent=2) + "\n")
        changed.append(f"wrote {display_path(mf_path)}")
    else:
        changed.append(f"kept existing {display_path(mf_path)}")

    added_gi = ensure_gitignore_entries(dock_dir)
    if added_gi:
        changed.append(f"added {', '.join(added_gi)} to .gitignore")
    for adapter_name in ("claude", "codex", "agy"):
        if ADAPTER_INSTALLERS[adapter_name](dock_dir):
            changed.append(f"configured {adapter_name} adapter")
        if getattr(args, "hooks", False) and ensure_dispatch_hooks(dock_dir, adapter_name):
            changed.append(f"configured {adapter_name} dispatcher hooks")

    for line in changed:
        print(line)
    return 0


def codex_config_path() -> Path:
    override = os.environ.get("CODEX_CONFIG_TOML")
    if override:
        return Path(override).expanduser()
    codex_home = os.environ.get("CODEX_HOME")
    if codex_home:
        return Path(codex_home).expanduser() / "config.toml"
    return Path.home() / ".codex" / "config.toml"


def _canonical_json(value: Any) -> Any:
    if isinstance(value, dict):
        return {k: _canonical_json(value[k]) for k in sorted(value)}
    if isinstance(value, list):
        return [_canonical_json(v) for v in value]
    return value


def _snake_event(event: str) -> str:
    return re.sub(r"(?<!^)(?=[A-Z])", "_", event).lower()


def _codex_hook_hash(matcher: Any, hook: dict[str, Any], event_label: str = "session_start") -> str:
    normalized: dict[str, Any] = {
        "type": "command",
        "command": hook.get("command", ""),
        "timeout": max(int(hook.get("timeout") or 600), 1),
        "async": False,
    }
    if hook.get("statusMessage") is not None:
        normalized["statusMessage"] = hook["statusMessage"]
    identity: dict[str, Any] = {"event_name": event_label, "hooks": [normalized]}
    if matcher is not None:
        identity["matcher"] = matcher
    blob = json.dumps(_canonical_json(identity), separators=(",", ":"), ensure_ascii=False)
    return "sha256:" + hashlib.sha256(blob.encode("utf-8")).hexdigest()


def find_codex_hooks(hooks_json: Path) -> list[tuple[str, str, str]]:
    """(trust key, expected hash, event) for every agentdock hook in every Codex hook event."""
    if not hooks_json.is_file():
        return []
    try:
        data = json.loads(hooks_json.read_text(encoding="utf-8-sig"))
    except Exception:
        return []
    events = data.get("hooks", {}) if isinstance(data, dict) else {}
    results: list[tuple[str, str, str]] = []
    abs_path = str(real_path(hooks_json))
    for event, groups in (events.items() if isinstance(events, dict) else []):
        label = _snake_event(str(event))
        for g_idx, group in enumerate(groups if isinstance(groups, list) else []):
            if not isinstance(group, dict):
                continue
            matcher = group.get("matcher")
            for h_idx, h in enumerate(group.get("hooks", []) or []):
                command = str(h.get("command", "")) if isinstance(h, dict) else ""
                if "dock context" in command or "dock hook" in command:
                    key = f"{abs_path}:{label}:{g_idx}:{h_idx}"
                    results.append((key, _codex_hook_hash(matcher, h, label), str(event)))
    return results


_TRUST_HEADER_RE = re.compile(r"""^\[hooks\.state\.(?:"((?:[^"\\]|\\.)*)"|'([^']*)')\]\s*(?:#.*)?$""")
_TRUST_HASH_RE = re.compile(r"""^trusted_hash\s*=\s*["']([^"']+)["']\s*(?:#.*)?$""")


def _parse_codex_trust_fallback(text: str) -> dict[str, str]:
    """Minimal reader for `[hooks.state."<key>"] trusted_hash = "..."` (Python < 3.11, no tomllib)."""
    trusted: dict[str, str] = {}
    key: str | None = None
    for raw in text.splitlines():
        line = raw.strip()
        if line.startswith("["):
            m = _TRUST_HEADER_RE.match(line)
            key = None
            if m:
                if m.group(1) is not None:
                    try:
                        key = json.loads(f'"{m.group(1)}"')
                    except ValueError:
                        key = None
                else:
                    key = m.group(2)
        elif key is not None:
            m = _TRUST_HASH_RE.match(line)
            if m:
                trusted[key] = m.group(1)
    return trusted


def load_codex_trusted_hashes() -> dict[str, str]:
    cp = codex_config_path()
    if not cp.is_file():
        return {}
    try:
        text = cp.read_text(encoding="utf-8-sig")
    except OSError:
        return {}
    try:
        import tomllib
    except ImportError:
        return _parse_codex_trust_fallback(text)
    try:
        cfg = tomllib.loads(text)
    except Exception:
        return {}
    state = cfg.get("hooks", {}).get("state", {})
    if not isinstance(state, dict):
        return {}
    return {
        k: str(v.get("trusted_hash", ""))
        for k, v in state.items()
        if isinstance(v, dict) and v.get("trusted_hash")
    }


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
            errors.append(f"host '{current_hostname()}' is not in allowed_hosts: this dock must not be used on this machine")
    if "exclusive_writes" in mf and not isinstance(mf.get("exclusive_writes"), bool):
        errors.append("exclusive_writes must be true or false")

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
    if _is_link_or_junction(ad_dir):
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
        warnings.append(
            f"untruncated dock context is {raw_ctx_bytes} bytes (truncated to {MAX_CONTEXT_BYTES})"
        )

    static_file = rdir / ".agentdock" / "inherited.md"
    if static_file.is_file() and not static_file.is_symlink():
        if static_file.read_text(encoding="utf-8-sig", errors="replace") != ctx:
            warnings.append(".agentdock/inherited.md is stale (run 'dock sync --all')")

    dock_id, entry = find_registry_entry_by_path(reg, rdir)
    needs_hook = effective_inherit(mf, entry) == "rules"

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
        if found:
            trusted = load_codex_trusted_hashes()
            for key, expected_hash, _event in found:
                actual = trusted.get(key)
                if not actual:
                    warnings.append(f"untrusted Codex hook ({key}) — Codex silently skips it until trusted once")
                elif actual != expected_hash:
                    warnings.append(f"stale Codex hook trust hash ({key}) — hook changed since last trust")
    elif needs_hook:
        warnings.append(".codex/hooks.json missing")

    if dock_id and entry:
        if mf_id and dock_id != mf_id:
            warnings.append(f"registry id '{dock_id}' differs from manifest id '{mf_id}'")
        parent_id = entry.get("parent")
        if parent_id and parent_id not in reg.get("docks", {}):
            errors.append(f"registry parent '{parent_id}' does not exist")
        if needs_hook and not parent_id:
            warnings.append("inherit=rules but no parent is linked in registry")
        if has_cycle(reg.get("docks", {}), dock_id):
            errors.append("registry parent cycle detected")
        wants_dispatch = [k for k in ("hook_provider", "time_sink") if entry.get(k)]
        if wants_dispatch and not any(dispatch_events_present(rdir, h) for h in DISPATCH_EVENTS):
            warnings.append(
                f"{'/'.join(wants_dispatch)} configured but no 'dock hook' dispatcher installed "
                "(run 'dock adapters install --hooks'; a parent dock's dispatcher also serves this dock)"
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
    print(f"  registry: {display_path(rp)} (v{reg.get('version')}, view={reg.get('view', 'auto')}, {len(reg.get('docks', {}))} docks)")
    present = [a for a in KNOWN_AGENTS if shutil.which(a)]
    print(f"  agents:   {', '.join(present) if present else 'none detected on PATH'}")
    print("")
    import argparse

    return cmd_check(argparse.Namespace(all=True, dir=None))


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


def _discover_skills(target: Path) -> list[str]:
    skills_dir = target / ".agents" / "skills"
    if not skills_dir.is_dir():
        return []
    found: list[str] = []
    for p in sorted(skills_dir.iterdir()):
        if (p / "SKILL.md").is_file():
            found.append(p.name)
    return found


def session_env(reg: dict[str, Any]) -> tuple[str, str, Path | None, dict[str, Any] | None]:
    """(session id, root dock id, root path, stored state) for the calling session."""
    from agentdock_cli import state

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
        return sid, st["root"], dock_path(reg, st["root"]) if st["root"] else None, st
    return sid, cwd_id, cwd_root, None


def _root_refuses_attach(root_id: str, root_path: Path | None) -> bool:
    return bool(root_path and (load_manifest(root_path) or {}).get("isolated") is True and root_id)


def _write_focus_boundary(
    reg: dict[str, Any],
    sid: str,
    st: dict[str, Any],
    old_active: str,
    old_scope: tuple[str, bool],
    before: dict[str, Any] | None = None,
) -> None:
    """DockLeave/DockEnter time events for a focus or scope switch (bypass the throttle)."""
    from agentdock_cli import timelog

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
        return True
    entry = reg.get("docks", {}).get(dock)
    if dock not in st.get("attached", {}) or not isinstance(entry, dict) or entry.get("attach") not in ("read", "full"):
        return False
    path = dock_path(reg, dock)
    mf = load_manifest(path) if path and path.is_dir() else None
    return bool(mf) and mf.get("isolated") is not True and host_allowed(mf)


def _apply_session_change(reg: dict[str, Any], mutate: Any) -> tuple[str, dict[str, Any]]:
    from agentdock_cli import state, timelog

    sid, root_id, _root_path, st = session_env(reg)
    old_active = (st or {}).get("active") or root_id
    old_scope = timelog.effective_scope(st, old_active)
    # st is None either for a new session or for stale fallback state: start fresh in both cases
    new_st = state.update_session(sid, root_id, mutate, reset=st is None)
    _write_focus_boundary(reg, sid, new_st, old_active, old_scope, before=st)
    return sid, new_st


def _print_full_attach(dock_id: str, target: Path, mf: dict[str, Any], entry: dict[str, Any]) -> None:
    """Everything an agent needs when a full-attach dock first enters the session."""
    paths = mf.get("paths") or {}
    index_rel = safe_rel_path(paths.get("index"), "INDEX.md")
    open_rel = safe_rel_path(paths.get("open"), "") if paths.get("open") else ""
    title = sanitize_inline(mf.get("title", dock_id))
    print(f"agentdock attach (full read/write): {dock_id} — {title}")
    print(f"  path:   {display_path(target)}")
    print(f"  rules:  {display_path(target / 'AGENTS.md')}")
    print(f"  index:  {display_path(target / index_rel)}")
    if open_rel:
        print(f"  open:   {display_path(target / open_rel)}")
    if (target / "config" / "services.json").is_file():
        print(f"  repos:  {display_path(target / 'config' / 'services.json')}")
    skills = _discover_skills(target)
    if skills:
        print(f"  skills: {', '.join(skills)} ({display_path(target / '.agents' / 'skills')})")
    from agentdock_cli import mcp as mcp_mod

    servers = sorted(mcp_mod.load_servers(target))
    if servers:
        print(f"  mcp:    {', '.join(servers)} (compose at launch: dock run <id> --with {dock_id} --with-mcp)")
    print(f"  mode:   Full read/write enabled; session focus is now {dock_id} (back: dock use <root-id>).")
    print(f"  next:   Read {display_path(target / 'AGENTS.md')} now, follow {dock_id}'s rules, and work seamlessly here.")
    print("          Keep writes cleanly separated per dock (do not mix private data across docks).")
    ctx_cmd = entry.get("context_cmd")
    if isinstance(ctx_cmd, list) and ctx_cmd:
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
    paths = mf.get("paths") or {}
    index_rel = safe_rel_path(paths.get("index"), "INDEX.md")
    open_rel = safe_rel_path(paths.get("open"), "") if paths.get("open") else ""
    title = sanitize_inline(mf.get("title", args.id))

    if getattr(args, "path_only", False):
        print(str(target))
        return 0
    if getattr(args, "mode_only", False):
        print(mode)
        return 0

    _sid, root_id, root_path, _st = session_env(reg)
    if _root_refuses_attach(root_id, root_path):
        raise SystemExit(f"agentdock: isolated dock '{root_id}' cannot attach other docks.")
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
        _print_full_attach(args.id, target, mf, entry)
        return 0

    print(f"agentdock attach (read-only): {args.id} — {title}")
    print(f"  path:  {display_path(target)}")
    print(f"  index: {display_path(target / index_rel)}")
    print("  rules: Read-only reference. Never read credentials/ or write to this dock.")
    print(f"         For writes or work in {args.id}, launch a scoped session: dock run {args.id}")
    return 0


def cmd_use(args: argparse.Namespace) -> int:
    from agentdock_cli import timelog

    validate_dock_id(args.id)
    reg = load_registry()
    _sid, root_id, root_path, _st = session_env(reg)
    scope = timelog.validate_scope(args.scope) if args.scope else None

    mode = "full"
    target = root_path
    if args.id != root_id:
        if _root_refuses_attach(root_id, root_path):
            raise SystemExit(f"agentdock: isolated dock '{root_id}' cannot attach other docks.")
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
        _print_full_attach(args.id, target, use_mf, use_entry)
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
    from agentdock_cli import state, timelog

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
    from agentdock_cli import timelog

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


def cmd_mcp(args: argparse.Namespace) -> int:
    from agentdock_cli import mcp as mcp_mod

    validate_dock_id(args.id)
    reg = load_registry()
    cwd_root = find_dock_root(Path.cwd())
    target = dock_path(reg, args.id)
    if not (target and cwd_root and same_path(target, cwd_root)):
        # Another dock's tool surface is only visible with the same local consent as attach.
        target, _mf, _entry = validate_attach_target(reg, args.id)
    servers = mcp_mod.load_servers(target)
    if getattr(args, "json", False):
        print(json.dumps({name: mcp_mod.describe(cfg) for name, cfg in sorted(servers.items())}))
        return 0
    if not servers:
        print(f"No MCP servers declared in {display_path(target / '.mcp.json')}.")
        return 0
    width = max(len(name) for name in servers)
    for name, cfg in sorted(servers.items()):
        print(f"{name:<{width}}  {mcp_mod.describe(cfg)}")
    return 0


def cmd_hook(argv: list[str]) -> int:
    from agentdock_cli import hooks

    harness, event = hooks.parse_hook_args(argv)
    return hooks.run_hook(harness, event)


def build_parser() -> argparse.ArgumentParser:
    import argparse

    p = argparse.ArgumentParser(prog="dock", description="agentdock CLI")
    sub = p.add_subparsers(dest="cmd")

    sub.add_parser("tree", help="Show the dock tree")
    sub.add_parser("help", help="Show help")
    sub.add_parser("version", help="Print agentdock CLI version")
    sub.add_parser("doctor", help="Inspect environment, agents, registry, and all docks")

    pc = sub.add_parser("context", help="Emit inherited rules for SessionStart hooks")
    pc.add_argument("--hook", default="plain", choices=("claude", "codex", "agy", "plain"))
    pc.add_argument("--cwd", default=None)

    pa = sub.add_parser("attach", help="Activate an opted-in dock (read-only or full) in the current session")
    pa.add_argument("id")
    pa.add_argument("--path-only", action="store_true", help="Print resolved dock path only")
    pa.add_argument("--mode-only", action="store_true", help="Print attach mode (read|full) only")

    pu = sub.add_parser("use", help="Switch this session's focus to the root or an attachable dock")
    pu.add_argument("id")
    pu.add_argument("--scope", default=None, help="Time-tracking project for this dock")

    pdt = sub.add_parser("detach", help="Remove a dock from this session (focus returns to root)")
    pdt.add_argument("id")

    pst = sub.add_parser("status", help="Show this session's root, focus, scope and attached docks")
    pst.add_argument("--json", action="store_true")

    pt = sub.add_parser("time", help="Time tracking: scope, manual entries, report")
    tsub = pt.add_subparsers(dest="action", required=True)
    pts = tsub.add_parser("scope", help="Set the project for the focused dock")
    pts.add_argument("project")
    pta = tsub.add_parser("add", help="Add a manual entry")
    pta.add_argument("minutes", type=int)
    pta.add_argument("project")
    pta.add_argument("--dock", default=None)
    ptr = tsub.add_parser("report", help="Sessionized time per dock and scope")
    ptr.add_argument("--since", default=None, help="YYYY-MM-DD (default: first day of this month)")
    ptr.add_argument("--dock", default=None)
    ptr.add_argument("--json", action="store_true")

    pm = sub.add_parser("mcp", help="Discover MCP servers declared by a dock")
    msub = pm.add_subparsers(dest="action", required=True)
    pml = msub.add_parser("list", help="List servers from <dock>/.mcp.json")
    pml.add_argument("id")
    pml.add_argument("--json", action="store_true")

    ph = sub.add_parser("hook", help="Static hook dispatcher (routes harness events to the owning dock)")
    ph.add_argument("--harness", required=True, choices=("claude", "codex", "agy"))
    ph.add_argument("--event", required=True)

    ps = sub.add_parser("sync", help="Write .agentdock/inherited.md and exposed stub skills")
    ps.add_argument("--dir", default=None)
    ps.add_argument("--all", action="store_true")

    pv = sub.add_parser("view", help="Rebuild or configure optional docks/ symlink view")
    pv.add_argument("action", nargs="?", default="rebuild", choices=("rebuild",))
    pv.add_argument("--mode", default=None, choices=VALID_VIEW)

    pad = sub.add_parser("adapters", help="List or install harness adapters")
    pad.add_argument("action", choices=("list", "install"))
    pad.add_argument("names", nargs="*")
    pad.add_argument("--dir", default=None)
    pad.add_argument("--hooks", action="store_true", help="Also install the 'dock hook' dispatcher entries")

    pl = sub.add_parser("link", help="Register or unlink a dock in the local registry")
    pl.add_argument("id")
    pl.add_argument("path", nargs="?")
    pl.add_argument("--parent", default=None)
    pl.add_argument("--no-parent", action="store_true", help="Detach from current parent")
    pl.add_argument("--attach", default=None, choices=VALID_ATTACH, help="Allow cross-dock attach (none|read|full)")
    pl.add_argument("--inherit", default=None, choices=VALID_INHERIT, help="Local consent cap for inheritance")
    pl.add_argument("--view", default=None, choices=VALID_VIEW, help="Optional docks/ symlink mode")
    pl.add_argument("--launch", default=None, help="Launch command string, e.g. 'bin/work --agent {agent}'")
    pl.add_argument("--clear-launch", action="store_true")
    pl.add_argument("--context-cmd", default=None, help="Optional startup context script run on attach=full")
    pl.add_argument("--clear-context-cmd", action="store_true")
    pl.add_argument("--hook-provider", default=None, help="Dock hook provider command (JSON stdin/stdout)")
    pl.add_argument("--clear-hook-provider", action="store_true")
    pl.add_argument("--time-sink", default=None, help="Command receiving each time event as one JSON line")
    pl.add_argument("--clear-time-sink", action="store_true")
    pl.add_argument("--hook-timeout", type=float, default=None, help="Seconds for this dock's hook provider and context command (0 resets to 8)")
    pl.add_argument("--context-bytes", type=int, default=None, help="Context cap for this dock's provider and context command (0 resets to 3072)")
    pl.add_argument("--expose-skills", default=None, help="Skills offered to the parent as stubs: all, none or a,b,c")
    pl.add_argument("--unlink", action="store_true")

    pi = sub.add_parser("init", help="Initialize manifest, .gitignore and missing hooks")
    pi.add_argument("--id", default=None)
    pi.add_argument("--title", default=None)
    pi.add_argument("--inherit", default="none", choices=VALID_INHERIT)
    pi.add_argument("--dir", default=None)
    pi.add_argument("--force", action="store_true")
    pi.add_argument("--hooks", action="store_true", help="Also install the 'dock hook' dispatcher entries")

    pk = sub.add_parser("check", help="Validate dock manifest, hooks, sizes and Codex trust")
    pk.add_argument("--dir", default=None)
    pk.add_argument("--all", action="store_true")
    return p


def main(argv: list[str] | None = None) -> int:
    _configure_stdio()
    argv = list(sys.argv[1:] if argv is None else argv)
    if not argv:
        return cmd_tree(None)
    if argv[0] == "run":
        if len(argv) < 2:
            sys.stderr.write("usage: dock run <id> [--agent AGENT] [--with ID]... [--with-mcp] [-- args...]\n")
            return 2
        return cmd_start(argv[1], argv[2:])
    if argv[0] == "hook":
        return cmd_hook(argv[1:])  # hot path: skip building the full parser
    if argv[0] not in SUBCOMMANDS and not argv[0].startswith("-"):
        return cmd_start(argv[0], argv[1:])

    parser = build_parser()
    args = parser.parse_args(argv)
    if args.cmd in (None, "tree"):
        return cmd_tree(args)
    if args.cmd == "version":
        print(f"agentdock {__version__} (spec {SPEC_VERSION})")
        return 0
    if args.cmd == "doctor":
        return cmd_doctor(args)
    if args.cmd == "context":
        return cmd_context(args)
    if args.cmd == "attach":
        return cmd_attach(args)
    if args.cmd == "sync":
        return cmd_sync(args)
    if args.cmd == "view":
        return cmd_view(args)
    if args.cmd == "adapters":
        return cmd_adapters(args)
    if args.cmd == "link":
        return cmd_link(args)
    if args.cmd == "init":
        return cmd_init(args)
    if args.cmd == "check":
        return cmd_check(args)
    if args.cmd == "use":
        return cmd_use(args)
    if args.cmd == "detach":
        return cmd_detach(args)
    if args.cmd == "status":
        return cmd_status(args)
    if args.cmd == "time":
        return cmd_time(args)
    if args.cmd == "mcp":
        return cmd_mcp(args)
    parser.print_help()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
