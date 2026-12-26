"""Console entry point.

`dock hook` runs on every prompt and tool call, so calls that need no routing exit here,
before any other module is loaded.
"""

from __future__ import annotations

import os
import sys

HARNESSES = ("claude", "codex", "agy")
JSON_HARNESSES = ("codex", "agy")  # these parse hook stdout as JSON, so "no opinion" is {}

# Stdin already consumed here, handed to the dispatcher if it has to run after all.
PRELOADED_STDIN: bytes | None = None


def option(args: list[str], name: str) -> str:
    for i, arg in enumerate(args):
        if arg == name and i + 1 < len(args):
            return args[i + 1]
        if arg.startswith(name + "="):
            return arg[len(name) + 1 :]
    return ""


def env_flag(name: str) -> bool:
    return os.environ.get(name, "").strip().lower() in ("1", "true", "yes", "on")


def hook_depth() -> int:
    try:
        return int(os.environ.get("AGENTDOCK_HOOK_DEPTH", "0") or 0)
    except ValueError:
        return 0


def _is_noop(harness: str, event: str) -> bool:
    global PRELOADED_STDIN
    if env_flag("AGENTDOCK_DISABLE") or hook_depth() >= 1:
        return True
    if harness != "agy" or event != "PreInvocation":
        return False
    # agy fires PreInvocation before every model call; only the first one is a prompt.
    import json

    try:
        PRELOADED_STDIN = b"" if sys.stdin is None or sys.stdin.isatty() else sys.stdin.buffer.read()
        payload = json.loads(PRELOADED_STDIN.decode("utf-8-sig", errors="replace"))
        return not isinstance(payload, dict) or int(payload.get("invocationNum") or 0) > 0
    except Exception:
        return True


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if args[:1] == ["hook"]:
        harness, event = option(args, "--harness"), option(args, "--event")
        if harness in HARNESSES and event and _is_noop(harness, event):
            if harness in JSON_HARNESSES:
                sys.stdout.write("{}\n")
            return 0
    from agentdock_cli.cli import main as cli_main

    return cli_main(args)
