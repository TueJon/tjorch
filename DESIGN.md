# tjorch — design

tjorch runs coding agents on tasks. One server process, one SQLite file, any agent CLI.

## Principles

1. **Task-based, simple agent runs.** A task has a goal. An agent runs a turn on it. Every turn
   ends with exactly one explicit *disposition*. Nothing else decides what happens next.
2. **No workarounds for small cases.** A failure is recorded and handed to the human. The core
   never guesses, infers progress from prose, or retries side-effecting work on its own.
3. **One way to do each thing.** One store, one dispatcher, one runner, one command API used by
   the CLI, the UI, plugins and agents alike.
4. **Small core, extension by plugin.** The core has no company, host, provider or chat-app
   knowledge. Plugins only import `@tjorch/plugin-api`, so the core can be upgraded freely.
5. **Zero-setup start.** `npx tjorch` in an empty directory, with one agent CLI installed, works.

## Task model

| Record | Fields |
|---|---|
| Task | id, title, goal, workspace, agent, agentOptions, parentId, state, handover, result, createdBy, timestamps, revision |
| Turn | id, taskId, seq, agent, options, sessionRef, startedAt, endedAt, exit (ok/failed/stopped/interrupted), disposition, diagnostic |
| Wait | id, taskId, kind (decision/time/task/children/human), reason, wakeAt, question, options, answer — at most one active per task |
| Event | monotonic id, taskId, turnId, actor, kind, payload — the audit log, the transcript index and the plugin feed |
| Receipt | actor, requestId, fingerprint, result — makes every command idempotent |
| Automation | id, title, schedule (cron), goal template, agent, workspace, enabled, lastOccurrence |

States: `queued → running → (queued | waiting | done)`, `waiting → queued`, `done → queued` (reopen).

## Dispositions — the only way a turn ends

The agent ends its turn by calling the `tjorch` CLI (it gets `TJORCH_URL`, `TJORCH_TASK`,
`TJORCH_TURN` and a turn-scoped token in its environment):

| Command | Meaning | Next state |
|---|---|---|
| `tjorch next "<handover>"` | more work, run another turn | queued |
| `tjorch ask "<question>" [--option …]` | need a decision from the human | waiting (decision) |
| `tjorch wait --until <time> \| --for-task <id> \| --for-children "<reason>"` | park until time or other work | waiting |
| `tjorch handback "<reason>"` | human owns the next move | waiting (human) |
| `tjorch done "<result>"` | finished | done |

**Start hook:** the core builds the turn brief (goal, handover, new human messages, answered
decision, the disposition protocol) — the task never depends on the agent's own session memory.

**Stop hook:** when the agent process exits, the core checks for a disposition from that turn.
If there is one, it is applied. If there is none, the agent gets exactly one follow-up turn that
says "you ended without a disposition, choose one"; if that also ends without one, the task goes to
`waiting (human)` with the turn's diagnostic. Failed spawn, timeout, stop and server restart all
land in the same place: `waiting (human)`, turn outcome recorded. Adapters for agents with native
stop hooks (Claude Code) may install `tjorch hook stop`, which blocks the stop until a disposition
exists, so the follow-up turn is rarely needed.

A turn budget per task (default 50 turns) hands back to the human when exhausted. It never
completes a task.

## Hierarchy and waits

A task may have a parent. `wait --for-children` and `wait --for-task` are native waits resolved by
the core when the other task reaches `done` or `waiting (human/decision)`. There are no other
relationship mechanisms (no dependency graph, no text conventions, no inherited settings).

## Agents — one generic adapter

An agent is configuration, not code:

```toml
[agents.claude]
command = "claude"
args    = ["-p", "{prompt}", "--output-format", "stream-json"]
resume  = ["--resume", "{session}"]
session = { from = "json", path = "session_id" }   # optional: how to find the resume reference
```

The generic adapter spawns the command in the task workspace, streams stdout/stderr into the turn
log and optionally extracts a session reference. Because dispositions go through the `tjorch`
CLI, **no output parsing is required** — any CLI that can run a shell command can be an agent.
Presets for Claude Code and Codex ship as config. A plugin can register a code adapter when a
CLI needs more (structured events, token usage).

## Automations

An automation is a schedule that creates ordinary tasks: cron expression + goal template + agent +
workspace. Each occurrence creates one task with an idempotency key (`automation:<id>:<slot>`).
It uses the same dispatcher and runner as every other task. Nothing else.

## Server, CLI, UI

- `tjorch serve` — HTTP + SSE API, dispatcher (FIFO, `maxParallel`), serves the UI.
- `tjorch` CLI — thin API client: `task new|list|show|message|answer|resume|stop|reopen`,
  the disposition commands above, `automation …`.
- UI — task list (filter "needs you"), task detail with turn log, answer/message/stop/resume,
  new task, automations.
- **No built-in login.** The server binds to `127.0.0.1` by default. Operators put their own
  auth in front (reverse proxy, VPN, SSO) or load an auth plugin; binding to another interface
  without an auth plugin requires an explicit `--insecure-no-auth` flag.

## Plugin API

A plugin is an npm package exporting `register(api)`:

- `api.agents.register(adapter)` — code adapters
- `api.on(event, handler)` — committed events with durable cursor (notifications, exporters)
- `api.hooks.turnStart(fn)` / `api.hooks.turnStop(fn)` — add env/dirs to a launch, observe an outcome
- `api.commands` — the same task commands the CLI uses, scoped to the plugin's actor
- `api.http.route(prefix, handler)` and `api.http.auth(fn)` — own routes, identity resolution
- `api.ui.panel(...)` — later, only once a second implementation needs it

The plugin API is versioned on its own (semver). The core checks `apiVersion` at load.

## Packages

```
packages/
  core/        task model, state machine, store (SQLite), dispatcher, runner, generic adapter
  server/      HTTP/SSE API, plugin loader, automation scheduler, static UI
  cli/         the `tjorch` binary (serve + client commands)
  plugin-api/  types + register contract (no runtime deps)
  ui/          web app
```

## Explicitly not in the core

Telegram or any chat app, usage/billing dashboards, time tracking, provider account rotation and
fallback chains, model reservations and inherited pins, AI pre-checks of decisions, decision
policies, PR review workflows, terminal attach, offline UI, Git as a second task store, spaces.
Each can be a plugin on the API above.
