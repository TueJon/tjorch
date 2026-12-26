"""Lightweight dock MCP discovery and launch-time composition (no proxy, no daemon)."""

from __future__ import annotations

import argparse
import json
import os
import re
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from agentdock_cli.core import (
    display_path,
    dock_path,
    find_dock_root,
    load_registry,
    same_path,
    sanitize_inline,
    validate_attach_target,
    validate_dock_id,
)

SERVER_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")
MAX_MCP_BYTES = 262144


def load_servers(dock_root: Path) -> dict[str, dict[str, Any]]:
    """Declared servers from `<dock>/.mcp.json` (`mcpServers` object). Invalid entries are dropped."""
    path = dock_root / ".mcp.json"
    try:
        if not path.is_file() or path.is_symlink() or path.stat().st_size > MAX_MCP_BYTES:
            return {}
        data = json.loads(path.read_text(encoding="utf-8-sig"))
    except Exception:
        return {}
    servers = data.get("mcpServers") if isinstance(data, dict) else None
    if not isinstance(servers, dict):
        return {}
    return {
        name: cfg
        for name, cfg in servers.items()
        if isinstance(name, str) and SERVER_NAME_RE.fullmatch(name) and isinstance(cfg, dict)
    }


def describe(cfg: dict[str, Any]) -> str:
    """One-line summary without env values, arguments or URL credentials."""
    url = cfg.get("url")
    if isinstance(url, str) and url:
        parts = urlsplit(url)
        host = parts.hostname or "?"
        return f"{sanitize_inline(str(cfg.get('type') or 'http'), 16)}  {parts.scheme or 'http'}://{host}"
    command = cfg.get("command")
    if isinstance(command, str) and command:
        return f"stdio  {sanitize_inline(command, 120)}"
    return "unknown"


def _rewrite_path(value: str, dock_root: Path, force: bool = False) -> str:
    """Resolve a dock-relative path argument; flags, URLs, variables and bare words stay as is."""
    if not value or value.startswith(("-", "$", "~")) or "://" in value:
        return value
    p = Path(value)
    if p.is_absolute():
        return value
    explicit = value in (".", "..") or value.startswith(("./", "../", ".\\", "..\\"))
    looks_like_path = "/" in value or "\\" in value or bool(p.suffix)
    if force or explicit or (looks_like_path and (dock_root / p).exists()):
        return os.path.normpath(str(dock_root / p))
    return value


def _rewrite_arg(value: str, dock_root: Path) -> str:
    if value.startswith("--") and "=" in value:  # --config=./file.json
        flag, _, rest = value.partition("=")
        if rest.startswith(("./", "../", ".\\", "..\\")):
            return f"{flag}={_rewrite_path(rest, dock_root)}"
        return value
    return _rewrite_path(value, dock_root)


def rewrite_server(cfg: dict[str, Any], dock_root: Path) -> dict[str, Any]:
    """Copy of a server config with relative command/args/cwd resolved against its dock."""
    out = json.loads(json.dumps(cfg))
    command = out.get("command")
    if isinstance(command, str) and ("/" in command or "\\" in command):
        out["command"] = _rewrite_path(command, dock_root, force=True)
    args = out.get("args")
    if isinstance(args, list):
        out["args"] = [_rewrite_arg(a, dock_root) if isinstance(a, str) else a for a in args]
    if "command" in out:
        cwd = out.get("cwd")
        if isinstance(cwd, str) and cwd and not Path(cwd).is_absolute():
            out["cwd"] = os.path.normpath(str(dock_root / cwd))
    return out


def compose(with_docks: list[tuple[str, Path]]) -> tuple[dict[str, dict[str, Any]], dict[str, str]]:
    """(merged `<dock>-<server>` map with paths rewritten per dock, server -> dock root)."""
    merged: dict[str, dict[str, Any]] = {}
    roots: dict[str, str] = {}
    for dock_id, dock_root in with_docks:
        for name, cfg in sorted(load_servers(dock_root).items()):
            merged[f"{dock_id}-{name}"] = rewrite_server(cfg, dock_root)
            roots[f"{dock_id}-{name}"] = str(dock_root)
    return merged, roots


def _toml_value(value: Any) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return repr(value)
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, list):
        return "[" + ", ".join(_toml_value(v) for v in value) + "]"
    if isinstance(value, dict):
        return (
            "{" + ", ".join(f"{json.dumps(str(k))} = {_toml_value(v)}" for k, v in value.items() if v is not None) + "}"
        )
    return '""'


def codex_overrides(servers: dict[str, dict[str, Any]], roots: dict[str, str]) -> list[str]:
    """`-c mcp_servers.<name>=<inline table>` arguments for Codex (stdio servers start in their dock)."""
    argv: list[str] = []
    for name, cfg in servers.items():
        table = {k: v for k, v in cfg.items() if k != "type" and v is not None}
        if "command" in table and "cwd" not in table and roots.get(name):
            table["cwd"] = roots[name]
        argv += ["-c", f"mcp_servers.{name}={_toml_value(table)}"]
    return argv


def cmd_mcp(args: argparse.Namespace) -> int:
    validate_dock_id(args.id)
    reg = load_registry()
    cwd_root = find_dock_root(Path.cwd())
    target = dock_path(reg, args.id)
    if not (target and cwd_root and same_path(target, cwd_root)):
        # Another dock's tool surface is only visible with the same local consent as attach.
        target, _mf, _entry = validate_attach_target(reg, args.id)
    servers = load_servers(target)
    if getattr(args, "json", False):
        print(json.dumps({name: describe(cfg) for name, cfg in sorted(servers.items())}))
        return 0
    if not servers:
        print(f"No MCP servers declared in {display_path(target / '.mcp.json')}.")
        return 0
    width = max(len(name) for name in servers)
    for name, cfg in sorted(servers.items()):
        print(f"{name:<{width}}  {describe(cfg)}")
    return 0
