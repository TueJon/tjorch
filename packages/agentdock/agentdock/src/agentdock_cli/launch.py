"""`dock run`: start an agent in a dock."""

from __future__ import annotations

import argparse
import json
import os
import shlex
import shutil
import subprocess
import sys
import uuid
from pathlib import Path
from typing import Any

from agentdock_cli import mcp, state
from agentdock_cli.core import (
    dock_path,
    dock_problem,
    is_inside,
    load_manifest,
    load_registry,
    real_path,
    validate_attach_target,
)

ADD_DIR_AGENTS = ("claude", "codex", "agy")
MCP_AGENTS = ("claude", "codex")


def add_run_arguments(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("id")
    parser.add_argument("--agent", default="claude", help="Agent to start (default: claude)")
    parser.add_argument(
        "--exec",
        dest="executable",
        default=None,
        metavar="PATH",
        help="Program to run for --agent, if it has another name or path",
    )
    parser.add_argument(
        "--cwd",
        default=None,
        metavar="PATH",
        help="Start in this directory instead, with the rules and tools of the dock",
    )
    parser.add_argument(
        "--with", dest="with_docks", action="append", default=[], metavar="ID", help="Attach another dock (repeatable)"
    )
    parser.add_argument(
        "--with-mcp", action="store_true", help="Add the MCP servers of attached docks (attach=full; claude, codex)"
    )
    parser.add_argument(
        "--unattended", action="store_true", help="Nobody is watching: record no time and tell hook providers so"
    )
    parser.add_argument("--dry-run", action="store_true", help="Check and print the command instead of running it")


def _fail(message: str) -> int:
    sys.stderr.write(f"agentdock: {message}\n")
    return 2


def _session_id(dock_id: str) -> str:
    """One id per launched session; a nested launch into another dock gets its own."""
    sid = state.clean_sid(os.environ.get("AGENTDOCK_SESSION_ID", ""))
    prior = state.load_session(sid) if sid else None
    return uuid.uuid4().hex if not sid or (prior and prior.get("root") != dock_id) else sid


def _set_env(env: dict[str, str], name: str, value: str) -> None:
    """Set a variable, or drop one inherited from an outer session."""
    if value:
        env[name] = value
    else:
        env.pop(name, None)


def cmd_run(argv: list[str]) -> int:
    """`argv` is everything after `run`; what follows `--` belongs to the agent."""
    sep = argv.index("--") if "--" in argv else len(argv)
    own_args, extra = argv[:sep], argv[sep + 1 :]
    parser = argparse.ArgumentParser(
        prog="dock run",
        usage="dock run <id> [options] [-- agent arguments...]",
        description="Start an agent, or the dock's own launch command, in a dock.",
        allow_abbrev=False,
    )
    add_run_arguments(parser)
    args = parser.parse_args(own_args)
    dock_id = args.id

    reg = load_registry()
    problem = dock_problem(reg, dock_id)
    if problem:
        return _fail(problem)
    entry = reg["docks"][dock_id]
    target = real_path(entry["path"])

    attached: dict[str, str] = {}
    full: list[tuple[str, Path]] = []
    if args.with_docks and (load_manifest(target) or {}).get("isolated") is True:
        return _fail(f"isolated dock '{dock_id}' cannot attach other docks.")
    for other in args.with_docks:
        other_path, _mf, other_entry = validate_attach_target(reg, other)
        if other == dock_id or other in attached:
            continue
        attached[other] = other_entry["attach"]
        if other_entry["attach"] == "full":
            full.append((other, other_path))

    start_in = target
    if args.cwd is not None:
        start_in = real_path(args.cwd)
        if not start_in.is_dir():
            return _fail(f"--cwd is not a directory: {start_in}")
        owner = next((i for i in reg["docks"] if (p := dock_path(reg, i)) and is_inside(start_in, p)), dock_id)
        if owner != dock_id and owner not in attached:
            return _fail(f"--cwd lies in dock '{owner}', which this session does not have (add --with {owner}).")

    sid = _session_id(dock_id)
    servers, server_roots = mcp.compose(full) if args.with_mcp else ({}, {})
    mcp_file = state.state_dir() / "mcp" / f"{sid}.json"
    if args.with_mcp and not servers:
        sys.stderr.write("agentdock: --with-mcp found no MCP servers in attach=full --with docks.\n")

    launch = entry.get("launch")
    if isinstance(launch, list) and launch:
        # The dock's own launcher starts the agent; it learns about attachments from the environment.
        if args.executable:
            return _fail(f"--exec has no effect: dock '{dock_id}' is started by its own launch command ({launch[0]}).")
        argv = [str(part).replace("{agent}", args.agent) for part in launch]
    else:
        argv = [args.executable or args.agent]
        if args.agent in ADD_DIR_AGENTS:
            for _id, path in full:
                argv += ["--add-dir", str(path)]
        if servers:
            if args.agent not in MCP_AGENTS:
                return _fail(
                    f"--with-mcp is not supported for agent '{args.agent}' (supported: {', '.join(MCP_AGENTS)})."
                )
            argv += (
                ["--mcp-config", str(mcp_file)]
                if args.agent == "claude"
                else mcp.codex_overrides(servers, server_roots)
            )
    argv += extra

    env = os.environ.copy()
    env["AGENTDOCK_SESSION_ID"] = sid
    env["PWD"] = str(start_in)
    _set_env(env, "AGENTDOCK_ATTACH", ",".join(attached))
    _set_env(env, "AGENTDOCK_ADD_DIRS", os.pathsep.join(str(path) for _id, path in full))
    _set_env(env, "AGENTDOCK_MCP_CONFIG", str(mcp_file) if servers else "")
    if args.unattended:
        env["AGENTDOCK_UNATTENDED"] = env["AGENTDOCK_TIME_DISABLED"] = "1"

    if args.dry_run:
        shown = ["AGENTDOCK_SESSION_ID", "AGENTDOCK_ATTACH"] + (["AGENTDOCK_UNATTENDED"] if args.unattended else [])
        prefix = "".join(f"{name}={shlex.quote(env[name])} " for name in shown if name in env)
        print(f"cd {shlex.quote(str(start_in))} && {prefix}exec {' '.join(shlex.quote(a) for a in argv)}")
        if servers:
            print(f"# mcp-config {mcp_file}: {json.dumps({'mcpServers': servers})}")
        return 0

    local = target / argv[0]
    is_path = os.sep in argv[0] or "/" in argv[0]
    resolved = str(local) if is_path and local.is_file() else shutil.which(argv[0])
    if not resolved:
        sys.stderr.write(f"agentdock: executable not found: {argv[0]}\n")
        return 127
    argv[0] = resolved

    if servers:
        state.atomic_write_private(mcp_file, json.dumps({"mcpServers": servers}, indent=2) + "\n")

    def _begin(st: dict[str, Any]) -> None:
        st["root"] = dock_id
        st["attached"].update(attached)
        if st.get("active") != dock_id and st.get("active") not in st["attached"]:
            st["active"] = dock_id

    try:
        state.update_session(sid, dock_id, _begin)
    except OSError as exc:
        sys.stderr.write(f"agentdock: session state not written: {exc}\n")
    if os.name == "nt":
        return subprocess.run(argv, cwd=str(start_in), env=env, shell=False, check=False).returncode
    os.chdir(start_in)
    os.execvpe(argv[0], argv, env)
    return 0
