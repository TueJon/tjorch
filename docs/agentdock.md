# TJorch and agentdock

[agentdock](https://github.com/TueJon/agentdock) keeps the instructions, skills, hooks and tools of
several workspaces ("docks") apart and lets one session attach others. Every TJorch task starts in a dock.
agentdock works without TJorch, and TJorch knows nothing about docks beyond what this page lists.

## What ships

`packages/agentdock/agentdock/` is an unchanged copy of the release v0.4.0 (MIT licence). There is nothing to
install but Python 3.9 or newer. A `dock` that is installed beside it uses the same registry, and agents find
the copy as `dock` on their PATH. To update: replace the directory, change `AGENTDOCK_VERSION`, run the tests.

TJorch reads the registry (`$AGENTDOCK_REGISTRY`, or `~/.config/agentdock/registry.json`) and each dock's
`agentdock.json`, because no command prints them for programs yet. They are those of the machine with the agents, of the user
TJorch runs as there. It writes neither. Only where there is no
dock at all, the first start makes one with `dock init` and `dock link`.

## How it works today

Everything goes through agentdock's own command:

| TJorch needs | It calls |
|---|---|
| Can this dock be used here? | `dock run <id> [--with <id>]… [--with-mcp] --dry-run`: exit code, and stderr as the reason |
| A headless turn | `dock run <id> [--with <id>]… [--with-mcp] --agent claude -- -p … --resume <id>` |
| A terminal | the same with the arguments for a person |
| An agent in a git worktree | the same through a few lines of Python that go to the worktree right before `dock run` becomes the agent |

- `dock run` replaces itself with the agent, so TJorch still supervises the agent's own process.
- `AGENTDOCK_SESSION_ID` is `tjorch-<session>`: one agentdock session per agent session, for turns and
  terminals alike. Headless turns also get `AGENTDOCK_TIME_DISABLED=1`.
- `--with` attaches docks, with their MCP servers. agentdock can do that for `claude` and `codex`; for other
  agents the brief says where the attached docks lie.
- A dock another space attaches needs `attach` set to `read` or `full` (`dock link <id> <path> --attach full`).
- Codex uses the hooks and settings in a dock's `.codex/` only once that directory is trusted. In a turn it says so in the
  output (`Untrusted project-local configuration is disabled`, seen with 0.180.0) and goes on without them. Open the dock
  once with Codex, as the user the agent runs as, and confirm.
- The checkouts a task writes are TJorch's business and are named by their full path.
- `AGENTDOCK_REGISTRY` is passed on to every agent. For other variables of agentdock, such as
  `AGENTDOCK_STATE_DIR`, add `passEnv = ["AGENTDOCK_*"]` to `config.toml`.

## What agentdock should add

In the order of how much each would remove from TJorch or make possible:

1. **`dock tree --json`**, or `dock inspect [<id>] --json`: per dock `id`, `title`, `path`, `parent`,
   `attach`, `inherit`, `launch`, and `usable` with a `reason` (missing checkout, other host). `dock tree`
   prints for people: a path with a space cannot be told from what follows it. Until then TJorch reads
   agentdock's files itself, and `--dry-run` stands in for a check.
2. **`dock run --unattended`**: a profile for sessions nobody watches. It should keep inherited rules,
   attachments and MCP servers, record no time, and tell hook providers that there is no person
   (`"attended": false` in their input), so that they neither ask questions nor print reminders into the
   context of every turn. `AGENTDOCK_DISABLE=1` is too much, because it drops the inherited rules too.
3. **`dock run --cwd <path>`**: the dock's rules and tools, but another directory to start in. A task with a git
   worktree works there; `dock run` always changes into the dock itself, which is the checkout other people work in. Until
   then TJorch puts itself between the last two calls of `dock run` (`START_IN` in `packages/agentdock/src/index.ts`). The
   dock's hooks and rules are found through the session's state and not through the directory, so they apply there as well.
4. **`dock run --exec <path>`** next to `--agent <kind>`: today the name of the agent is both the program
   and what decides about `--add-dir` and MCP composition. An agent installed under another name or path is
   started without its attached docks, and nothing says so.
5. **An error when an attachment cannot take effect**, instead of a note on stderr and a normal start: for
   `--with-mcp` with an agent it is not supported for, and for `--with` where a custom `launch` ignores
   `$AGENTDOCK_ATTACH`.
6. **`dock run` in `dock --help`**. The command is described in SPEC.md and works, but the help does not
   list it.
