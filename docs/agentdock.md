# TJorch and agentdock

[agentdock](https://github.com/TueJon/agentdock) keeps the instructions, skills, hooks and tools of
several workspaces ("docks") apart and lets one session attach others. Every TJorch task starts in a dock.
agentdock works without TJorch, and TJorch knows nothing about docks beyond what this page lists.

## What ships

`packages/agentdock/agentdock/` is an unchanged copy of the release v0.6.0 (MIT licence). There is nothing to
install but Python 3.9 or newer. A `dock` that is installed beside it uses the same registry, and agents find
the copy as `dock` on their PATH. To update: replace the directory, change `AGENTDOCK_VERSION`, run the tests.

TJorch reads the registry (`$AGENTDOCK_REGISTRY`, or `~/.config/agentdock/registry.json`) and each dock's
`agentdock.json` itself, because it looks at them all the time; `dock tree --json` prints the same for other programs. They are those of the machine with the agents, of the user
TJorch runs as there. It writes neither. Only where there is no
dock at all, the first start makes one with `dock init` and `dock link`.

## How it works

Everything goes through agentdock's own command:

| TJorch needs | It calls |
|---|---|
| Can this dock be used here? | `dock run <id> [--with <id>]… [--with-mcp] --dry-run`: exit code, and stderr as the reason |
| A headless turn | `dock run <id> [--with <id>]… [--with-mcp] --agent claude --unattended -- -p … --resume <id>` |
| A terminal | the same without `--unattended`, with the arguments for a person |
| An agent in a git worktree | the same with `--cwd <worktree>` |
| An agent under another name or path | the same with `--exec <program>`; `--agent` then says what kind it is |

- `dock run` replaces itself with the agent, so TJorch still supervises the agent's own process.
- `AGENTDOCK_SESSION_ID` is `tjorch-<session>`: one agentdock session per agent session, for turns and
  terminals alike. With `--unattended` agentdock records no working time and tells the hook providers of the dock that
  nobody is there to answer.
- `--with` attaches docks, with their MCP servers. agentdock can do that for `claude` and `codex`; for other
  agents the brief says where the attached docks lie.
- A dock another space attaches needs `attach` set to `read` or `full` (`dock link <id> <path> --attach full`).
- Codex uses the hooks and settings in a dock's `.codex/` only once that directory is trusted. In a turn it says so in the
  output (`Untrusted project-local configuration is disabled`, seen with 0.180.0) and goes on without them. Open the dock
  once with Codex, as the user the agent runs as, and confirm.
- The checkouts a task writes are TJorch's business and are named by their full path.
- `AGENTDOCK_REGISTRY` is passed on to every agent. For other variables of agentdock, such as
  `AGENTDOCK_STATE_DIR`, add `passEnv = ["AGENTDOCK_*"]` to `config.toml`.
