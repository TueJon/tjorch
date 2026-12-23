"""Console entry point with a dependency-free fast path for the hook dispatcher.

`dock hook` runs on the critical path of every prompt and tool call, so the cases that
need no routing exit here before the CLI module (and its imports) is loaded.
"""
from __future__ import annotations

import os
import sys

# Raw stdin consumed by the fast path, handed to the dispatcher if it has to run after all.
PRELOADED_STDIN: bytes | None = None


def _option(args: list[str], name: str) -> str:
    for i, arg in enumerate(args):
        if arg == name and i + 1 < len(args):
            return args[i + 1]
        if arg.startswith(name + "="):
            return arg[len(name) + 1 :]
    return ""


def _flag(name: str) -> bool:
    return os.environ.get(name, "").strip().lower() in ("1", "true", "yes", "on")


def _hook_fast_path(args: list[str]) -> int | None:
    """Exit code for a no-op hook call, or None when the full dispatcher must run."""
    global PRELOADED_STDIN
    harness = _option(args, "--harness")
    if harness not in ("claude", "codex", "agy"):
        return None  # let the CLI report the usage error
    noop = False
    try:
        depth = int(os.environ.get("AGENTDOCK_HOOK_DEPTH", "0") or 0)
    except ValueError:
        depth = 0
    if _flag("AGENTDOCK_DISABLE") or depth >= 1:
        noop = True
    elif harness == "agy" and _option(args, "--event") == "PreInvocation":
        # agy fires PreInvocation before every model call; only the first one is a prompt.
        import json

        try:
            PRELOADED_STDIN = b"" if sys.stdin is None or sys.stdin.isatty() else sys.stdin.buffer.read()
            payload = json.loads(PRELOADED_STDIN.decode("utf-8-sig", errors="replace"))
            noop = not isinstance(payload, dict) or int(payload.get("invocationNum") or 0) > 0
        except Exception:
            noop = True
    if not noop:
        return None
    if harness in ("codex", "agy"):  # these parse hook stdout as JSON
        sys.stdout.write("{}\n")
    return 0


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if args and args[0] == "hook" and _option(args, "--event"):
        rc = _hook_fast_path(args[1:])
        if rc is not None:
            return rc
    from agentdock_cli.cli import main as cli_main

    return cli_main(args)


if __name__ == "__main__":
    raise SystemExit(main())
