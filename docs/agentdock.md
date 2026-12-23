# tjorch and agentdock

[agentdock](https://github.com/TueJon/agentdock) keeps the instructions, skills, hooks and tools of
several workspaces ("docks") apart and lets one session attach others. With
`@tjorch/plugin-agentdock` a tjorch task takes its context from a dock. Neither project needs the
other, and tjorch knows nothing about docks beyond what this page lists.

## How it works today

Everything goes through agentdock's own command:

| tjorch needs | The plugin calls |
|---|---|
| Can this dock be used here? | `dock run <id> [--with <id>]… [--with-mcp] --dry-run`: exit code, and stderr as the reason |
| A headless turn | `dock run <id> [--with <id>]… [--with-mcp] --agent claude -- -p … --resume <id>` |
| A terminal | the same with the arguments for a person |

- `dock run` replaces itself with the agent, so tjorch still supervises the agent's own process.
- `AGENTDOCK_SESSION_ID` is `tjorch-<session>`: one agentdock session per agent session, for turns and
  terminals alike. Headless turns also get `AGENTDOCK_TIME_DISABLED=1`.
- `--with` attaches docks. Their MCP servers are composed unless the context option `mcp` is `false`.
- The checkouts a task writes are tjorch's business and are named by their full path.
- Agents get a listed part of the server's environment. If agentdock's own variables are needed
  (`AGENTDOCK_REGISTRY`, `AGENTDOCK_STATE_DIR`), add `passEnv = ["AGENTDOCK_*"]` to `config.toml`.

## What agentdock should add

In the order of how much each would remove from the plugin or make possible:

1. **`dock tree --json`**, or `dock inspect [<id>] --json`: per dock `id`, `title`, `path`, `parent`,
   `attach`, `inherit`, `launch`, and `usable` with a `reason` (missing checkout, other host). `dock tree`
   prints for people: a path with a space cannot be told from what follows it. Until then the docks
   offered in lists are named in the plugin's configuration, `.` cannot stand for the dock's own
   checkout, and `--dry-run` stands in for a check.
2. **`dock run --unattended`**: a profile for sessions nobody watches. It should keep inherited rules,
   attachments and MCP servers, record no time, and tell hook providers that there is no person
   (`"attended": false` in their input), so that they neither ask questions nor print reminders into the
   context of every turn. `AGENTDOCK_DISABLE=1` is too much, because it drops the inherited rules too.
3. **`dock run --exec <path>`** next to `--agent <kind>`: today the name of the agent is both the program
   and what decides about `--add-dir` and MCP composition. An agent installed under another name or path is
   started without its attached docks, and nothing says so; the plugin refuses that combination.
4. **An error when an attachment cannot take effect**, instead of a note on stderr and a normal start: for
   `--with-mcp` with an agent it is not supported for, and for `--with` where a custom `launch` ignores
   `$AGENTDOCK_ATTACH`.
5. **`dock run` in `dock --help`**. The command is described in SPEC.md and works, but the help does not
   list it.
