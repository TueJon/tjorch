"""Argument parsing and command dispatch. Command modules load only when their command runs."""

from __future__ import annotations

import argparse
import importlib
import sys

from agentdock_cli import SPEC_VERSION, __version__
from agentdock_cli.core import SUBCOMMANDS, VALID_ATTACH, VALID_INHERIT, VALID_VIEW
from agentdock_cli.entry import HARNESSES

VERSION_TEXT = f"agentdock {__version__} (spec {SPEC_VERSION})"
EPILOG = "`dock <id>` is short for `dock run <id>`. Without arguments, dock shows the tree."


def _utf8_output() -> None:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="dock", description="Portable workspaces for AI coding agents.", epilog=EPILOG)
    p.add_argument("--version", action="version", version=VERSION_TEXT)
    sub = p.add_subparsers(dest="cmd", metavar="<command>")

    def command(name: str, target: str, summary: str) -> argparse.ArgumentParser:
        parser = sub.add_parser(name, help=summary, description=summary)
        parser.set_defaults(target=target)
        return parser

    # --- set docks up
    c = command("init", "manage:cmd_init", "Make a directory a dock (manifest, instructions, ignores, hooks)")
    c.add_argument("--id", default=None)
    c.add_argument("--title", default=None)
    c.add_argument(
        "--inherit", default=None, choices=VALID_INHERIT, help="Ask for the parent's INHERIT.md (default: none)"
    )
    c.add_argument("--dir", default=None)
    c.add_argument("--force", action="store_true", help="Update an existing manifest; unnamed fields are kept")
    c.add_argument("--hooks", action="store_true", help="Also install the 'dock hook' dispatcher entries")

    c = command("link", "manage:cmd_link", "Register a dock on this machine, or change what it may do here")
    c.add_argument("id")
    c.add_argument("path", nargs="?")
    c.add_argument("--parent", default=None)
    c.add_argument("--no-parent", action="store_true", help="Detach from current parent")
    c.add_argument("--attach", default=None, choices=VALID_ATTACH, help="Allow sessions of other docks to attach it")
    c.add_argument("--inherit", default=None, choices=VALID_INHERIT, help="Agree that it receives its parent's rules")
    c.add_argument("--view", default=None, choices=VALID_VIEW, help="Optional docks/ symlink mode")
    c.add_argument("--launch", default=None, help="Launch command string, e.g. 'bin/work --agent {agent}'")
    c.add_argument("--clear-launch", action="store_true")
    c.add_argument("--context-cmd", default=None, help="Command whose output is shown on attach=full")
    c.add_argument("--clear-context-cmd", action="store_true")
    c.add_argument("--hook-provider", default=None, help="Dock hook provider command (JSON stdin/stdout)")
    c.add_argument("--clear-hook-provider", action="store_true")
    c.add_argument("--time-sink", default=None, help="Command receiving each time event as one JSON line")
    c.add_argument("--clear-time-sink", action="store_true")
    c.add_argument(
        "--hook-timeout", type=float, default=None, help="Seconds for provider and context command (0 resets to 8)"
    )
    c.add_argument(
        "--context-bytes",
        type=int,
        default=None,
        help="Context cap for provider and context command (0 resets to 3072)",
    )
    c.add_argument("--expose-skills", default=None, help="Skills offered to the parent as stubs: all, none or a,b,c")
    c.add_argument("--unlink", action="store_true", help="Remove the dock from the registry; its files stay")

    c = command("tree", "manage:cmd_tree", "Show the registered docks")
    c.add_argument("--json", action="store_true", help="Machine-readable, with a reason for each unusable dock")

    c = command("sync", "context:cmd_sync", "Write inherited rules for hookless agents and refresh stub skills")
    c.add_argument("--dir", default=None)
    c.add_argument("--all", action="store_true")

    c = command("adapters", "adapters:cmd_adapters", "List or install harness adapters")
    c.add_argument("action", choices=("list", "install"))
    c.add_argument("names", nargs="*")
    c.add_argument("--dir", default=None)
    c.add_argument("--hooks", action="store_true", help="Also install the 'dock hook' dispatcher entries")

    c = command("view", "manage:cmd_view", "Rebuild or turn off the docks/ symlink view")
    c.add_argument("action", nargs="?", default="rebuild", choices=("rebuild",))
    c.add_argument("--mode", default=None, choices=VALID_VIEW)

    # --- work in them
    command("run", "", "Start an agent in a dock")  # parses its own options, see main()

    c = command("use", "session:cmd_use", "Move this session's focus to another dock")
    c.add_argument("id")
    c.add_argument("--scope", default=None, help="Time-tracking project for this dock")

    c = command("attach", "session:cmd_attach", "Attach a dock to this session (read-only or full, as agreed)")
    c.add_argument("id")
    c.add_argument("--path-only", action="store_true", help="Print resolved dock path only")
    c.add_argument("--mode-only", action="store_true", help="Print attach mode (read|full) only")

    c = command("detach", "session:cmd_detach", "Remove a dock from this session (focus returns to the root)")
    c.add_argument("id")

    c = command("status", "session:cmd_status", "Show this session's root, focus, scope and attached docks")
    c.add_argument("--json", action="store_true")

    c = command("time", "session:cmd_time", "Time tracking: scope, manual entries, report")
    actions = c.add_subparsers(dest="action", required=True)
    a = actions.add_parser("scope", help="Set the project for the focused dock")
    a.add_argument("project")
    a = actions.add_parser("add", help="Add a manual entry")
    a.add_argument("minutes", type=int)
    a.add_argument("project")
    a.add_argument("--dock", default=None)
    a = actions.add_parser("report", help="Sessionized time per dock and scope")
    a.add_argument("--since", default=None, help="YYYY-MM-DD (default: first day of this month)")
    a.add_argument("--dock", default=None)
    a.add_argument("--json", action="store_true")

    c = command("mcp", "mcp:cmd_mcp", "List the MCP servers a dock declares")
    actions = c.add_subparsers(dest="action", required=True)
    a = actions.add_parser("list", help="List servers from <dock>/.mcp.json")
    a.add_argument("id")
    a.add_argument("--json", action="store_true")

    # --- look after them
    c = command("check", "check:cmd_check", "Validate manifests, hooks, sizes and Codex trust")
    c.add_argument("--dir", default=None)
    c.add_argument("--all", action="store_true")
    command("doctor", "check:cmd_doctor", "Inspect environment, agents, registry and all docks")
    command("version", "", "Print the version")
    command("help", "", "Show this help")

    # --- called by harness hooks
    c = command("context", "context:cmd_context", "For hooks: print the start block and inherited rules")
    c.add_argument("--hook", default="plain", choices=(*HARNESSES, "plain"))
    c.add_argument("--cwd", default=None)

    c = command("hook", "", "For hooks: route one harness event to the dock that owns it")
    c.add_argument("--harness", required=True, choices=HARNESSES)
    c.add_argument("--event", required=True)
    return p


def main(argv: list[str] | None = None) -> int:
    _utf8_output()
    argv = list(sys.argv[1:] if argv is None else argv) or ["tree"]
    if argv[0] not in SUBCOMMANDS and not argv[0].startswith("-"):
        argv.insert(0, "run")
    if argv[0] == "run":
        from agentdock_cli.launch import cmd_run

        return cmd_run(argv[1:])
    if argv[0] == "hook" and "-h" not in argv and "--help" not in argv:
        from agentdock_cli.hooks import cmd_hook

        return cmd_hook(argv[1:])

    parser = build_parser()
    args = parser.parse_args(argv)
    if args.cmd == "version":
        print(VERSION_TEXT)
        return 0
    if not getattr(args, "target", ""):
        parser.print_help()
        return 0
    module, _, function = args.target.partition(":")
    return getattr(importlib.import_module(f"agentdock_cli.{module}"), function)(args)
