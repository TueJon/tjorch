"""Static root hook dispatcher: `dock hook --harness claude|codex|agy --event <Event>`.

One static hook entry per harness event lives in the root dock. The dispatcher decides at
run time which dock an event belongs to (target path first, else the session's active
dock), records the base time event, and calls that dock's locally consented hook provider.
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from pathlib import Path
from typing import Any

from agentdock_cli import entry, state, timelog
from agentdock_cli.cli import (
    DEFAULT_HOOK_TIMEOUT,
    MAX_CONTEXT_BYTES,
    MAX_CONTEXT_BYTES_CEILING,
    MAX_HOOK_TIMEOUT,
    entry_limit,
    env_flag,
    find_dock_root,
    find_registry_entry_by_path,
    host_allowed,
    load_manifest,
    load_registry,
    norm_key,
    real_path,
    resolve_argv,
    sanitize_inline,
    truncate_bytes,
)

HARNESSES = ("claude", "codex", "agy")
CANONICAL_EVENTS = ("SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop")
EVENT_ALIASES = {"PreInvocation": "UserPromptSubmit"}
PROVIDER_TIMEOUT = DEFAULT_HOOK_TIMEOUT
WRITE_TOOL_RE = re.compile(r"(write|edit|patch|create|replace|delete|rename|move)", re.IGNORECASE)
MAX_REASON_CHARS = 1000
DECISION_RANK = {"allow": 0, "ask": 1, "deny": 2}
PATH_KEYS = {
    "filepath",
    "path",
    "notebookpath",
    "absolutepath",
    "targetfile",
    "directorypath",
    "directory",
    "dirpath",
    "searchpath",
    "searchdirectory",
    "cwd",
    "workdir",
}
PATCH_FILE_RE = re.compile(r"^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$", re.MULTILINE)


def hook_depth() -> int:
    try:
        return int(os.environ.get("AGENTDOCK_HOOK_DEPTH", "0") or 0)
    except ValueError:
        return 0


def _emit_empty(harness: str) -> int:
    # Codex and agy parse hook stdout as JSON; Claude Code treats empty stdout as "no opinion".
    if harness in ("codex", "agy"):
        sys.stdout.write("{}\n")
    return 0


def _read_payload() -> dict[str, Any] | None:
    """Harness payload from stdin; None when it is missing or not a JSON object."""
    try:
        raw = entry.PRELOADED_STDIN
        if raw is None:
            if sys.stdin is None or sys.stdin.isatty():
                return None
            raw = sys.stdin.buffer.read()
        data = json.loads(raw.decode("utf-8-sig", errors="replace"))
    except Exception:
        return None
    return data if isinstance(data, dict) else None


def native_session_id(payload: dict[str, Any]) -> str:
    for key in ("session_id", "conversationId", "sessionId", "conversation_id"):
        sid = state.clean_sid(payload.get(key))
        if sid:
            return sid
    return ""


def _payload_cwd(payload: dict[str, Any]) -> Path:
    cwd = payload.get("cwd")
    if not isinstance(cwd, str) or not cwd:
        workspaces = payload.get("workspacePaths")
        cwd = workspaces[0] if isinstance(workspaces, list) and workspaces and isinstance(workspaces[0], str) else ""
    return Path(cwd) if cwd else Path.cwd()


def _tool_info(payload: dict[str, Any]) -> tuple[str, Any]:
    call = payload.get("toolCall")
    if isinstance(call, dict):
        return sanitize_inline(call.get("name", ""), 80), call.get("args")
    return sanitize_inline(payload.get("tool_name", ""), 80), payload.get("tool_input")


def extract_targets(tool_name: str, tool_input: Any, base: Path) -> list[Path]:
    """Filesystem targets named by a tool call: path arguments, and file headers of patch tools.

    Patch headers are only read for patch tools, so file content or a shell command that
    merely contains patch-like text never becomes a routing target or a recorded path.
    """
    found: list[str] = []
    is_patch_tool = "patch" in tool_name.lower()
    if isinstance(tool_input, dict):
        for key, value in tool_input.items():
            if not isinstance(value, str) or not value:
                continue
            if is_patch_tool and "*** Begin Patch" in value:
                found.extend(m.strip() for m in PATCH_FILE_RE.findall(value))
            elif str(key).lower().replace("_", "") in PATH_KEYS and len(value) < 4096 and "\n" not in value:
                found.append(value)
    elif is_patch_tool and isinstance(tool_input, str) and "*** Begin Patch" in tool_input:
        found.extend(m.strip() for m in PATCH_FILE_RE.findall(tool_input))
    targets: list[Path] = []
    for raw in found[:64]:
        try:
            p = Path(raw).expanduser()
            targets.append(real_path(p if p.is_absolute() else base / p))
        except (OSError, RuntimeError, ValueError):
            continue
    return targets


def _inside(target: Path, root: Path) -> bool:
    t, r = norm_key(target), norm_key(root)
    return t == r or t.startswith(r.rstrip(os.sep) + os.sep)


class Topology:
    """Registered docks plus this session's root, focus and valid attachments."""

    def __init__(self, reg: dict[str, Any], root_id: str, root_path: Path, st: dict[str, Any] | None) -> None:
        self.root_id = root_id
        self.root_path = root_path
        self.docks: dict[str, tuple[Path, dict[str, Any]]] = {}
        for dock_id, entry in reg.get("docks", {}).items():
            if isinstance(entry, dict) and entry.get("path"):
                self.docks[dock_id] = (real_path(entry["path"]), entry)
        root_mf = load_manifest(root_path) or {}
        self.attached: set[str] = set()
        if root_mf.get("isolated") is not True:
            for dock_id in ((st or {}).get("attached") or {}):
                item = self.docks.get(dock_id)
                if not item or dock_id == root_id or item[1].get("attach") not in ("read", "full"):
                    continue
                mf = load_manifest(item[0])
                if mf and mf.get("isolated") is not True and host_allowed(mf):
                    self.attached.add(dock_id)
        active = (st or {}).get("active") or root_id
        self.active = active if active in self.attached else root_id

    def route(self, target: Path) -> str | None:
        """Dock owning `target`. Root and unattached/isolated docks never route to a child."""
        if _inside(target, self.root_path):
            return self.root_id
        for dock_id, (path, _entry) in self.docks.items():
            if dock_id != self.root_id and _inside(target, path):
                return dock_id if dock_id in self.attached else self.root_id
        return None

    def owner(self, target: Path) -> str | None:
        """Registered dock whose checkout contains `target`, attached or not."""
        for dock_id, (path, _entry) in self.docks.items():
            if _inside(target, path):
                return dock_id
        return None

    def exclusive(self, dock_id: str) -> bool:
        item = self.docks.get(dock_id)
        return bool(item) and (load_manifest(item[0]) or {}).get("exclusive_writes") is True

    def write_violation(self, targets: list[Path]) -> str:
        """Reason when a write crosses the boundary of a dock that declares `exclusive_writes`."""
        for target in targets:
            owner = self.owner(target)
            if owner is None or owner == self.active:
                continue
            if self.exclusive(self.active):
                return f"Focus is on '{self.active}', which keeps writes to itself: writing into dock '{owner}' is refused. Switch focus first (dock use {owner})."
            if self.exclusive(owner):
                return f"Dock '{owner}' only accepts writes while it has focus (current focus: '{self.active}'). Run: dock use {owner}"
        return ""


def _run_provider(
    argv: Any, dock_root: Path, request: dict[str, Any], env: dict[str, str], entry: dict[str, Any] | None = None
) -> tuple[str, str, str]:
    """Returns (decision, reason, context). Any failure fails open as ('allow', '', '')."""
    cmd = resolve_argv(dock_root, argv) if isinstance(argv, list) and argv else None
    if not cmd or not dock_root.is_dir():
        return "allow", "", ""
    default_timeout = entry_limit(entry, "hook_timeout", PROVIDER_TIMEOUT, MAX_HOOK_TIMEOUT)
    cap = int(entry_limit(entry, "context_bytes", MAX_CONTEXT_BYTES, MAX_CONTEXT_BYTES_CEILING))
    try:
        timeout = float(os.environ.get("AGENTDOCK_HOOK_TIMEOUT", "") or default_timeout)
    except ValueError:
        timeout = default_timeout
    try:
        res = subprocess.run(
            cmd,
            input=json.dumps(request, ensure_ascii=False) + "\n",
            cwd=str(dock_root),
            env=env,
            text=True,
            encoding="utf-8",
            errors="replace",
            capture_output=True,
            timeout=timeout,
            check=False,
        )
        if res.returncode != 0:
            return "allow", "", ""
        data = json.loads(res.stdout) if (res.stdout or "").strip() else {}
    except Exception:
        return "allow", "", ""
    if not isinstance(data, dict):
        return "allow", "", ""
    decision = data.get("decision") if data.get("decision") in DECISION_RANK else "allow"
    reason = data.get("reason") if isinstance(data.get("reason"), str) else ""
    context = data.get("context") if isinstance(data.get("context"), str) else ""
    return decision, reason.strip()[:MAX_REASON_CHARS], truncate_bytes(context.strip(), cap).strip()


def _dispatch(harness: str, native_event: str, event: str, payload: dict[str, Any]) -> tuple[str, str, str]:
    native = native_session_id(payload)
    reg = load_registry()

    sid, st = "", None
    for cand in state.explicit_candidates(native):
        st = state.load_session(cand)
        if st:
            sid = cand
            break
    root_path: Path | None = None
    root_id = ""
    if st and st.get("root") in reg.get("docks", {}):
        entry = reg["docks"][st["root"]]
        if isinstance(entry, dict) and entry.get("path") and real_path(entry["path"]).is_dir():
            root_id, root_path = st["root"], real_path(entry["path"])
    if root_path is None:
        root_path = find_dock_root(Path.cwd()) or find_dock_root(_payload_cwd(payload))
        if root_path is None:
            return "allow", "", ""
        # Only a registered checkout is a dock here: a manifest id alone (second clone,
        # worktree, foreign directory) must never borrow a registered dock's consent.
        reg_id, _ = find_registry_entry_by_path(reg, root_path)
        root_id = reg_id or ""
        if st and st.get("root") != root_id:
            st = None
    if not root_id:
        return "allow", "", ""
    if st is None:
        sid = state.resolve_session_id(root_path, native)
        st = state.load_session(sid)
        if st and st.get("root") != root_id:
            st = None

    if not host_allowed(load_manifest(root_path)):
        return "allow", "", ""  # a dock on a host it does not allow gets no provider, sink or routing

    topo = Topology(reg, root_id, root_path, st)

    # Prompt, Stop and SessionStart belong to the focused dock only; tool events follow their paths.
    routed: dict[str, list[Path]] = {}
    tool_name = ""
    if event in ("PreToolUse", "PostToolUse"):
        tool_name, tool_input = _tool_info(payload)
        all_targets = extract_targets(tool_name, tool_input, _payload_cwd(payload))
        if event == "PreToolUse" and WRITE_TOOL_RE.search(tool_name):
            violation = topo.write_violation(all_targets)
            if violation:
                return "deny", violation, ""
        for target in all_targets:
            routed.setdefault(topo.route(target) or topo.active, []).append(target)
    if not routed:
        routed[topo.active] = []

    decision, reasons, contexts = "allow", [], []
    cap = MAX_CONTEXT_BYTES
    for dock_id, targets in routed.items():
        dock_root, entry = topo.docks[dock_id]
        rel_paths = [p for p in (timelog.normalize_event_path(dock_root, t) for t in targets) if p]
        scope, explicit = timelog.effective_scope(st, dock_id)

        activity = {"UserPromptSubmit": "human", "PostToolUse": "agent", "Stop": "agent"}.get(event)
        if activity:
            timelog.record_event(
                dock=dock_id,
                dock_root=dock_root,
                root_dock=root_id,
                session_id=sid,
                activity=activity,
                source=f"hook:{harness}:{native_event}",
                scope=scope,
                scope_explicit=explicit,
                path=rel_paths[0] if rel_paths else "",
                force=(event == "Stop"),
                sink=entry.get("time_sink"),
            )

        provider = entry.get("hook_provider")
        if not provider:
            continue
        env = os.environ.copy()
        env.update(
            AGENTDOCK_HOOK_DEPTH=str(hook_depth() + 1),
            AGENTDOCK_TIME_HANDLED="1",
            AGENTDOCK_SESSION_ID=sid,
            AGENTDOCK_DOCK=dock_id,
            AGENTDOCK_ROOT_DOCK=root_id,
        )
        request = {
            "version": 1,
            "harness": harness,
            "event": event,
            "native_event": native_event,
            "dock": dock_id,
            "root_dock": root_id,
            "active": topo.active,
            "session_id": sid,
            "scope": scope,
            "tool": tool_name,
            "paths": rel_paths,
            "payload": payload,
        }
        cap = max(cap, int(entry_limit(entry, "context_bytes", MAX_CONTEXT_BYTES, MAX_CONTEXT_BYTES_CEILING)))
        d, reason, context = _run_provider(provider, dock_root, request, env, entry)
        if DECISION_RANK[d] > DECISION_RANK[decision]:
            decision, reasons = d, []
        if reason and d == decision and d != "allow":
            reasons.append(reason)
        if context:
            contexts.append(context)

    return decision, " | ".join(reasons), truncate_bytes("\n".join(contexts), cap).strip()


def translate(harness: str, event: str, decision: str, reason: str, context: str) -> dict[str, Any] | str | None:
    """Map a provider result onto the harness's native hook output.

    Returns a dict (JSON), a str (plain stdout) or None (no output). A provider `allow`
    is "no objection": it never auto-approves a tool call on the provider's behalf.
    """
    blocked = decision in ("deny", "ask")
    reason = reason or "Blocked by the dock's hook provider."
    if harness == "agy":
        if event == "PreToolUse":
            return {"decision": decision, "reason": reason} if blocked else {}
        if event in ("UserPromptSubmit", "SessionStart"):
            if decision == "deny" and event == "UserPromptSubmit":
                return {"injectSteps": [{"errorMessage": {"userMessage": reason}}], "terminationBehavior": "terminate"}
            if context:
                return {"injectSteps": [{"systemMessage": {"systemMessage": context}}]}
            return {}
        if event == "Stop" and decision == "deny":
            return {"decision": "continue", "reason": reason}
        return {}

    # Claude Code and Codex share the hookSpecificOutput JSON shape.
    out: dict[str, Any] = {}
    if event == "PreToolUse":
        if blocked:
            # Codex has no interactive "ask" for hooks: degrade to the safe side.
            native = "deny" if harness == "codex" else decision
            if harness == "codex" and decision == "ask":
                reason = "Needs confirmation: " + reason
            out["hookSpecificOutput"] = {
                "hookEventName": "PreToolUse",
                "permissionDecision": native,
                "permissionDecisionReason": reason,
            }
        elif context and harness == "claude":
            out["hookSpecificOutput"] = {"hookEventName": "PreToolUse", "additionalContext": context}
    elif decision == "deny" and event in ("UserPromptSubmit", "PostToolUse", "Stop"):
        out = {"decision": "block", "reason": reason}
    elif context and event in ("UserPromptSubmit", "SessionStart", "PostToolUse"):
        if harness == "claude" and event != "PostToolUse":
            return context
        out["hookSpecificOutput"] = {"hookEventName": event, "additionalContext": context}
    if out:
        return out
    return {} if harness == "codex" else None


def parse_hook_args(argv: list[str]) -> tuple[str, str]:
    harness, event = entry._option(argv, "--harness"), entry._option(argv, "--event")
    if harness not in HARNESSES or not re.fullmatch(r"[A-Za-z]{1,40}", event or ""):
        raise SystemExit(f"usage: dock hook --harness {'|'.join(HARNESSES)} --event <Event>")
    return harness, event


def run_hook(harness: str, native_event: str) -> int:
    if env_flag("AGENTDOCK_DISABLE") or hook_depth() >= 1:
        return _emit_empty(harness)
    payload = _read_payload()
    if payload is None:
        return _emit_empty(harness)  # nothing trustworthy to route
    if harness == "agy" and native_event == "PreInvocation":
        try:
            if int(payload.get("invocationNum") or 0) > 0:
                return _emit_empty(harness)
        except (TypeError, ValueError):
            return _emit_empty(harness)
    event = EVENT_ALIASES.get(native_event, native_event)
    if event not in CANONICAL_EVENTS:
        return _emit_empty(harness)
    try:
        decision, reason, context = _dispatch(harness, native_event, event, payload)
    except (Exception, SystemExit):
        return _emit_empty(harness)  # a broken registry or dock must never block the agent
    out = translate(harness, event, decision, reason, context)
    if isinstance(out, str):
        sys.stdout.write(out if out.endswith("\n") else out + "\n")
    elif out is not None:
        sys.stdout.write(json.dumps(out, ensure_ascii=False) + "\n")
    return 0
