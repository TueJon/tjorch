"""Harness adapters: the config entries that make an agent load a dock, and Codex hook trust."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import sys
from pathlib import Path
from typing import Any

from agentdock_cli.core import (
    display_path,
    real_path,
    safe_write_path,
    write_lf,
)

DISPATCH_EVENTS = {
    "claude": ("UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop"),
    "codex": ("UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop"),
    "agy": ("PreInvocation", "PreToolUse", "PostToolUse", "Stop"),
}
ADAPTER_DESCRIPTIONS = {
    "claude": "SessionStart hook in .claude/settings.json (plain stdout)",
    "codex": "SessionStart hook in .codex/hooks.json (JSON + commandWindows)",
    "agy": "SessionStart hook in .agents/hooks.json (injectSteps JSON)",
    "opencode": "Static include .agentdock/inherited.md in opencode.json (via dock sync)",
    "cursor": "Always-apply rule in .cursor/rules/agentdock.mdc (via dock sync)",
    "windsurf": "Rule file in .windsurf/rules/agentdock.md (via dock sync)",
    "aider": "Read entry .agentdock/inherited.md in .aider.conf.yml (via dock sync)",
}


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
    path = safe_write_path(dock_dir, Path(".claude/settings.json"))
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
    path = safe_write_path(dock_dir, Path(".codex/hooks.json"))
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
    path = safe_write_path(dock_dir, Path(".agents/hooks.json"))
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
    path = safe_write_path(dock_dir, Path(rel))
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
    path = safe_write_path(dock_dir, Path("opencode.json"))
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
    path = safe_write_path(dock_dir, Path(".cursor/rules/agentdock.mdc"))
    if path.is_file():
        return False
    path.parent.mkdir(parents=True, exist_ok=True)
    write_lf(
        path,
        "---\ndescription: Load agentdock inherited workspace conventions\nalwaysApply: true\n---\n\n"
        "If `.agentdock/inherited.md` exists in this workspace, read and follow it (lower priority than `AGENTS.md`).\n",
    )
    return True


def ensure_windsurf_adapter(dock_dir: Path) -> bool:
    path = safe_write_path(dock_dir, Path(".windsurf/rules/agentdock.md"))
    if path.is_file():
        return False
    path.parent.mkdir(parents=True, exist_ok=True)
    write_lf(
        path,
        "# agentdock inherited conventions\n\n"
        "If `.agentdock/inherited.md` exists in this workspace, read and follow it (lower priority than `AGENTS.md`).\n",
    )
    return True


def ensure_aider_adapter(dock_dir: Path) -> bool | str:
    path = safe_write_path(dock_dir, Path(".aider.conf.yml"))
    existing = path.read_text(encoding="utf-8-sig") if path.is_file() else ""
    if ".agentdock/inherited.md" in existing:
        return False
    if re.search(r"(?m)^read\s*:", existing):
        return "not changed: add .agentdock/inherited.md to the 'read:' list in .aider.conf.yml yourself"
    gap = "" if not existing or existing.endswith("\n") else "\n"
    write_lf(path, existing + gap + "read:\n  - AGENTS.md\n  - .agentdock/inherited.md\n")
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
    for event, groups in events.items() if isinstance(events, dict) else []:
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
        k: str(v.get("trusted_hash", "")) for k, v in state.items() if isinstance(v, dict) and v.get("trusted_hash")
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
            note = changed if isinstance(changed, str) else "installed" if changed else "already configured"
            print(f"{name}: {note}")
            if getattr(args, "hooks", False) and name in DISPATCH_EVENTS:
                added = ensure_dispatch_hooks(dock_dir, name)
                print(
                    f"{name}: dispatcher hooks {'installed (' + ', '.join(added) + ')' if added else 'already configured'}"
                )
        return 0
    return 0
