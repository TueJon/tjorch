# tjorch — design

tjorch runs coding agents on tasks. One server process, one SQLite file, any agent CLI.

## Principles

1. **Task-based, simple agent runs.** A task has a goal. An agent runs a turn on it. Every turn
   ends with exactly one explicit *disposition*. Nothing else decides what happens next.
2. **No workarounds for small cases.** A failure is recorded and handed to the human. The core
   never guesses, never infers progress from prose, and never retries side-effecting work on its own.
3. **One way to do each thing.** One store, one dispatcher, one runner, one set of commands used by
   the CLI, the UI, plugins and agents alike.
4. **Small core, extension by plugin.** The core has no company, host, provider or chat-app
   knowledge. Plugins import `@tjorch/plugin-api` only, so the core can change freely.
5. **Zero-setup start.** `tjorch serve` in a fresh install, with one agent CLI on the PATH, works.

## Task model

| Record | Fields |
|---|---|
| Task | id, title, goal, workspace, agent, agentOptions, parentId, state, handover, result, createdBy, timestamps, revision |
| Turn | id, taskId, seq, agent, startedAt, endedAt, exit (ok / failed / stopped / interrupted), disposition, diagnostic, reminder |
| Wait | id, taskId, kind (decision / time / task / children / human), reason, wakeAt, forTask, question, options, answer — at most one open per task |
| Event | increasing id, taskId, turnId, actor, kind, payload — audit log and plugin feed |
| Receipt | actor, requestId, result — makes task creation idempotent |
| Automation | id, title, schedule, goal, agent, workspace, enabled, lastSlot |

States: `queued → running → (queued | waiting | done)`, `waiting → queued`, `done → queued` (reopen).
All changes go through `Engine` commands, each one transaction, each leaving events.

## Dispositions — the only way a turn ends

The agent ends its turn by running the `tjorch` CLI. Its environment carries `TJORCH_URL`,
`TJORCH_TASK`, `TJORCH_TURN` and `TJORCH_TOKEN`, a secret valid for this turn only.

| Command | Meaning | Next state |
|---|---|---|
| `tjorch turn next "<handover>"` | more work, run another turn | queued |
| `tjorch turn ask "<question>" [--option …]` | need a decision from the human | waiting (decision) |
| `tjorch turn wait "<reason>" --until <time> \| --for-task <id> \| --for-children` | park until time or other work | waiting |
| `tjorch turn handback "<reason>"` | the human owns the next move | waiting (human) |
| `tjorch turn done "<result>"` | finished | done |

**Start hook.** The core builds the turn brief from stored state only: goal, handover, the answer to
the last decision, human messages since the previous brief, how the previous turn ended, and the
protocol above. A task never depends on what the agent remembers.

**Stop hook.** When the agent's process group is gone, the core decides once:

| Process exit | Disposition | Result |
|---|---|---|
| clean | chosen | apply it |
| clean | none, first time | one reminder turn that only asks for the next action |
| clean | none, again | waiting (human) |
| failed, timed out, stopped, server restarted | any | waiting (human), with the diagnostic and what the agent had chosen |

The first disposition of a turn stands: repeating it is harmless, changing it is refused. A turn
budget per task (default 50) hands back to the human when used up and is refilled when the human
sends the task back to work. It never completes a task.

Only one agent runs in a workspace at a time. Agent processes left behind by a crashed server are
killed at startup before their turns are recovered.

## Hierarchy and waits

A task may have a parent; a task created from inside a turn becomes a child of that turn's task.
`wait --for-children` and `wait --for-task` resolve when the other tasks are `done` — a child that
needs the human already shows up for the human. Waits are checked the moment a turn ends and on
every dispatcher tick. A wait on a task that itself waits for the waiter is refused. There are no
other relationship mechanisms: no dependency graph, no text conventions, no inherited settings.

## Agents — one generic adapter

An agent is configuration, not code:

```toml
[agents.claude]
command = "claude"
args = ["-p", "--dangerously-skip-permissions"]
timeoutMinutes = 120
```

The runner starts the program in the task's workspace, without a shell, in its own process group.
The brief goes to stdin, or replaces `{prompt}` in an argument. Output is appended to the turn log.
Because dispositions go through the `tjorch` CLI, **no output is parsed** — any CLI that can run a
shell command can be an agent. Every turn starts fresh from the brief; resuming an agent's own
session is deliberately not part of the first version.

## Automations

An automation is a schedule that creates ordinary tasks: a five-field cron expression (server local
time), a goal, an agent and a workspace. Each scheduled minute creates at most one task, also
across restarts; minutes the server was down are skipped. The task then runs like any other.

## Server, CLI, UI

- `tjorch serve` — HTTP API, dispatcher (first in first out, `maxParallel`), automations, plugins.
- `tjorch task …`, `tjorch automation …` — thin API client for humans and scripts.
- Web UI (static files, no build step) — task list with "needs you" first, task detail with turn log, answer,
  message, stop, resume, new task, automations.
- **No login system.** The server binds to `127.0.0.1` and checks the `Host` header. Every request
  needs the operator token, a random secret created in the data directory (`operator-token`, mode
  600) that the CLI reads by itself. Operators who expose tjorch put their own authentication in
  front. An agent's turn token can only create child tasks of its
  own task and end its own turn; its CLI never sends the operator token. Only one server may run per
  data directory.

## Plugin API

A plugin is an ES module whose default export is `{ name, apiVersion: 1, register(api) }`, listed
under `plugins` in `config.toml`. It depends on `@tjorch/plugin-api` only.

- `api.onEvent(handler)` — every committed event, in order, from the plugin's own durable cursor;
  at-least-once, so a failed handler sees the event again.
- `api.tasks` — the same commands the CLI uses (`create`, `message`, `answer`, `resume`, `stop`,
  `reopen`, `get`, `list`, `wait`), acting as `plugin:<name>`.
- `api.config` — the plugin's `[plugin.<name>]` table. `api.log`.

That covers notifications, chat bridges, exporters and producers of tasks (webhooks, forge events).
Code adapters, HTTP routes, launch hooks and UI panels are added when a real plugin needs them.
The plugin API has its own version; the server refuses a plugin built for another one.

## Packages

```
packages/
  core/        task model, state machine, SQLite store, dispatcher, runner, cron
  server/      HTTP API, web UI, plugin loader, the serve() entry point
  cli/         the `tjorch` binary
  plugin-api/  the plugin contract (types only)
```

## Explicitly not in the core

Chat apps, usage and billing dashboards, time tracking, provider account rotation and fallback
chains, model reservations and inherited pins, AI pre-checks of decisions, decision policies, PR
review workflows, terminal attach, offline UI, Git as a second task store, spaces. Each can be a
plugin on the API above.
