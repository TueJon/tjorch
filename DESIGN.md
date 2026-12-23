# tjorch — design

tjorch runs coding agents on tasks. One server process, one SQLite file, any agent CLI.

## Principles

1. **Task-based, simple agent runs.** A task has a goal. An agent runs a turn on it. Every turn
   ends with exactly one explicit *ending*. Nothing else decides what happens next.
2. **No guessing.** The core never infers progress from prose and never retries work whose side
   effects it cannot know. A failure is recorded and handed to a person, with three exceptions
   that are provably not the task's fault (see "When a turn does not end cleanly").
3. **Waiting costs no agent.** A task that waits hangs on a condition the server checks. The agent
   wakes when the condition is true or its deadline passes, with the evidence in its brief.
4. **One way to do each thing.** One store, one dispatcher, one runner, one API used by the CLI,
   the UI, apps and agents alike.
5. **Small core, extension by plugin.** The core has no company, host or chat-app knowledge.
   Plugins import `@tjorch/plugin-api` only, so the core can change freely.
6. **Zero-setup start.** `tjorch serve` in a fresh install, with one agent CLI on the PATH, works.

## Records

| Record | What it holds |
|---|---|
| Task | goal, workspace (provider and name), agent, parent, state, urgent, the agent's notes (`notes`), result, budget in turns and tokens |
| Turn | one run of the agent: sequence number, session, fresh or resumed, exit, failure, ending, usage, process id and start time |
| Wait | why a task waits: kind, reason, deadline, the check or task it hangs on, the last evidence, the decision and its answer. At most one open per task |
| Message | a note from a person: id, state (queued, delivered, cancelled), the turn that got it |
| Session | the agent CLI's own conversation: adapter, native id, directory, owner (agent or person), last use, context size |
| Event | increasing id, task, turn, actor, kind, payload. The audit log and the feed of clients and plugins |
| Receipt | actor, request key, fingerprint of the request, stored answer. Makes every write repeatable |
| Automation | schedule, goal, probe, purpose, scope, question budget; its runs with outcome and cost |

States: `queued → running → (queued | waiting | done)`, `waiting → queued`, `done → queued` (reopen).
All changes go through `Engine` commands, each one transaction, each leaving events.

## How a turn ends

The agent ends its turn by running the `tjorch` CLI. Its environment carries `TJORCH_URL`,
`TJORCH_TASK`, `TJORCH_TURN` and `TJORCH_TOKEN`, a secret valid for this turn only.

| Command | Meaning | Next state |
|---|---|---|
| `tjorch turn done "<result>"` | finished | done |
| `tjorch turn ask "<question>" …` | a person decides | waiting (decision) |
| `tjorch turn wait "<reason>" --check … \| --until … \| --for-task … \| --for-children` | the server checks a condition | waiting |
| `tjorch turn stuck "<reason>"` | a person owns the next move | waiting (human) |
| `tjorch turn fresh "<notes>"` | a new start with an empty context | queued |

`tjorch turn checkpoint "<notes>"` is not an ending. It saves the agent's notes and the turn goes
on. An agent that only wants to say "I am continuing" has no reason to end its turn.

`ask`, `wait` and `stuck` are refused unless this turn has saved its notes, with a checkpoint or
with `--notes` in the same command. The next turn often starts an hour later without this one's
memory; what is not written down then is lost.

The first ending of a turn stands: repeating it is harmless, changing it is refused. It takes
effect when the agent process has exited cleanly. A `done` or `handback` is set aside when a message
arrived during the turn that the agent never saw: the task gets another turn with the message.

### When a turn does not end cleanly

| What happened | Result |
|---|---|
| clean exit, no ending, first time | one reminder turn that only asks for the next action |
| clean exit, no ending, again | waiting (human) |
| quota used up, and the agent CLI named the reset time | waits until then, continues by itself |
| the server stopped or crashed during the turn | continues by itself |
| the agent was killed from outside (a signal tjorch did not send) | continues by itself |
| anything else: error exit, timeout, a stop a person asked for | waiting (human), with the diagnostic and what the agent had chosen |

"Continues by itself" happens once: a second such failure before a clean turn goes to a person. It
needs a session the agent CLI can resume, because a fresh agent would repeat work it knows nothing
about; the continued turn always resumes that session. A ending recorded by a turn that did
not end cleanly does not take effect; the next brief names it and asks the agent to choose again.

Agent processes and terminals left behind by a crashed server are found by process id and start
time and ended at startup, before their turns are recovered. The API is reachable before that
cleanup; turns and terminals start only after it.

## Waits

| Kind | Ends when |
|---|---|
| `decision` | a person answers |
| `time` | the time has come |
| `task`, `children` | the other tasks are done, or the deadline passes |
| `check` | the check is true, or the deadline passes |
| `human` | a person sends a message or resumes the task |
| `takeover` | the person hands the session back |

A **check** is a condition a plugin provides, named `<plugin>:<name>`, with arguments: CI finished,
a pull request merged, a deploy live. The server polls each distinct check and arguments once per
interval, however many tasks hang on it, and at once when the plugin signals a change. What the
check reports is stored as evidence on the wait. A check wait needs a deadline. At the deadline the
brief says that the check has not become true and to look again; it never says it succeeded. A
result applies only to the waits the poll was started for.

Every wait says in one sentence what it hangs on (`wait.sentence`), since when (`createdAt`), and
`GET /waits` lists, per condition, which tasks hang on it. A wait in the past, on a check nobody
provides, on children that do not exist, or one that would close a circle is refused when the agent
asks for it, with the reason.

## Decisions

A question is structured data on the wait: question, what was done, what the answer starts, a risk
level with text, options of which exactly one is recommended (or none for free text), an optional
rule the asker proposes, an optional group key, and a revision.

One command answers one or many. Each item names the decision and the revision the person saw and
gets its own result: `answered`, `already_answered`, or `changed` (revised, or withdrawn by a
take-over, since it was shown; nothing is applied). Answer and wake are one transaction. A plain
message never answers a decision, and neither does `resume`. Answered decisions stay readable with
their question.

The core stores `rule` and `group` and does nothing else with them: a rule is for a person or a
plugin to act on, a group tells clients which questions belong together.

## Messages

A message has an id and a delivery state. It is queued, and the turn that starts next takes all
queued messages into its brief in the same transaction that opens the turn. Until then it can be
cancelled. If that turn does not end cleanly, its messages are queued again. A message wakes a task
that waits for a person, and nothing else; cancelling the message that woke it, before any turn
ran, puts the task back.

## Sessions and the brief

A turn starts **fresh** unless the task's session can be continued: same adapter, a native id, the
last turn ended less than 30 minutes ago, and the session's context is known and below 60,000
tokens (both limits are configuration). `next` always starts fresh. A hand-back and a failure that
continues by itself always resume.

The brief is rendered from stored state only. A fresh agent gets the goal, the saved notes, what an
automation's task may do alone, and the core instructions (below 2 KB; details come from
`tjorch turn --help` and from refusals). A resumed agent has all that in its context and gets only
the delta: why it runs, with the evidence (the answer, the check's report, the hand-back note, how
the last turn failed), new messages, and one line on how to end. A wake reason counts as delivered
only when a turn that got it ended cleanly.

## Budgets, urgency, limits

A task has a budget in turns and one in tokens (input plus output, cached input included). Both
cover the task and every task created from it. A task started by a person or an automation gets the
configured defaults (50 turns, no token limit). A used-up budget is found when a turn is about to
start: the task goes to a person instead. Only a person sending that task back to work refills the
budget. A budget never completes a task and never rejects a result that is already there.

Queued tasks start urgent first, then first in, first out, within three limits counted from the
turns the process is actually running: `maxParallel`, a limit per agent account, and a limit per
workspace (default 1, by the lease's lock key). A taken-over session occupies its workspace. A task
that cannot start (unknown agent, missing workspace) goes to a person and never blocks the queue.

## Workspaces

tjorch asks a workspace provider where a task runs:

```ts
interface WorkspaceProvider {
  id: string;
  list(actor): Promise<WorkspaceInfo[]>;
  acquire(ref, task): Promise<Lease>;        // cwd and lock key; may create a worktree
  command(lease, request): Promise<Argv>;    // headless turn and terminal both go through here
  release(lease): Promise<void>;
}
```

`command` gets the agent, its arguments and the mode, not a finished command line, so a provider
can add its environment or wrap the agent once, and a terminal runs under the same rules as a turn.
The lease is acquired before a task's first turn and released when the task is done.

`directory` is built in: a workspace is a directory, and with the task option `worktree` each task
gets its own git worktree on the branch `tjorch/task-<id>`, removed (never forced) when the task is
done. `@tjorch/plugin-agentdock` provides docks as workspaces.

## Agents and adapters

An agent is configuration: an adapter, a program, arguments, an account. The runner starts it
without a shell in its own process group, with the brief on stdin. The adapter builds the command
line and reads the output into entries (`text`, `tool`, `patch`, `error`, `usage`), stored per turn
as JSON lines and streamed to watchers.

| | Claude Code | Codex | generic |
|---|---|---|---|
| headless | `claude -p --output-format stream-json --verbose …` | `codex exec --json … -` | the configured arguments |
| resume | `… --resume <id>` | `codex exec resume --json … <id> -` | none; every turn is fresh |
| session id | `system/init`, stored at once | `thread.started`, stored at once | none |
| usage | the `result` of the invocation | the thread's running total; the difference to the last total is stored | unknown |
| context size | input plus output of the last request | upper bound: the turn's input plus output | unknown |
| terminal | `claude --resume <id>` | `codex resume --no-daemon <id>` | none |

Usage that was not reported is stored as unknown, not as zero.

## Take-over and terminal

A person can take the agent's session: after the running turn (default) or now, which stops it.
From then on the task waits with kind `takeover` and no turn starts, whatever happens to
connections or to the CLI in the terminal. Only `handback` with a note ends it; the note goes into
the next brief and the next turn resumes the same session.

The terminal is a PTY that belongs to the server. It starts when the first client connects after a
take-over, keeps running without clients, and replays its screen (the last 256 KB) to a client that
connects. One client controls it; others watch until they ask for control. A hand-back ends the
CLI and everything in its process group before the agent may continue, so a session never has two
writers. A repeated hand-back request returns its first answer and touches nothing.

## Automations

An automation is a schedule (five-field cron, in an IANA time zone or server time) that creates
ordinary tasks. Each scheduled minute is served at most once, also across restarts; a run is
skipped while the task of the previous run is not done.

It may name a **probe**: a program run first, without a shell, in the workspace. Exit 0: quiet, no
agent. Exit 10: a finding; what the probe printed becomes part of the task's goal. Anything else: a
failed run, recorded once and reported (`automation.error`, and `error` on the automation) after
two in a row.

An automation states its purpose, the scope its tasks may handle without asking (it goes into
their brief) and how many questions a month it may ask one by one. Beyond that budget its questions
still open as decisions; they share a group key per day so they reach the person as one. Urgent
tasks are never grouped. Nothing is ever answered or hidden. The run history shows each run's
outcome and its cost in turns and tokens.

## API, clients, plugins

- **API v1** (`/api/v1`, described in `@tjorch/client`): tasks, messages, decisions, waits,
  sessions with take-over, hand-back and the terminal WebSocket, workspaces, automations, one event
  log with a cursor (list or server-sent events), and the output of a turn (list or stream). Every
  write carries an `Idempotency-Key`: the same key again returns the first answer and changes
  nothing, and the same key for another request is refused.
- **No login system.** The server binds to `127.0.0.1` and checks the `Host` header. Every request
  needs the operator token (`operator-token` in the data directory, mode 600). Whoever has it is
  the operator; the `X-Tjorch-Actor` header only records a name. Operators who expose tjorch put
  their own authentication in front. A turn token can save a checkpoint, create a child task and
  end its own turn, nothing else.
- **Plugins** (`@tjorch/plugin-api`, version 2) get every committed event in order from their own
  cursor (at-least-once), the task commands, `once(key, …)` to make their effects repeatable,
  `checks.register` and `workspaces.register`.

## Packages

```
packages/
  client/            types of every record and route, and a small HTTP client; no dependencies
  plugin-api/        the plugin contract (types only)
  core/              engine, SQLite store, brief, adapters, runner, dispatcher, checks, automations
  server/            HTTP API, terminal, plugin loader, the small reference UI, serve()
  cli/               the `tjorch` binary
  plugin-agentdock/  agentdock docks as workspaces
```

## Decisions taken where the specification was silent or contradicted itself

1. **agentdock is not wrapped.** The architecture names `dock run <id> --agent …` and
   `dock inspect <id> --json`; agentdock 0.4 has neither. agentdock acts through the hooks of the
   agent CLI in the dock's checkout, so the provider starts the agent itself in that directory and
   sets `AGENTDOCK_SESSION_ID` (and `AGENTDOCK_TIME_DISABLED` for headless turns). Docks are read
   from `dock tree`; that parser is the one thing to replace when a structured listing exists.
2. **Claude's trust question is not answered by tjorch.** Settling it would mean writing into
   Claude's own settings file. It appears once in the terminal, where the person taking over is.
3. **Adapters live in the core**, as the specification of the slice says, not in a private plugin
   as the architecture lists them. They know two public CLIs and nothing about any host.
4. **A used-up budget stops the next turn, not a result.** "The person decides" is applied where a
   decision is still open: before more is spent. A `done` that arrives over budget is accepted.
5. **A message wakes only a task that waits for a person.** A task waiting on a check keeps
   waiting; the message is in its next brief, and `resume` delivers it now.
6. **A take-over wins over the ending of the turn it interrupts or follows.** The ending
   stays on the turn; after the hand-back the agent chooses again.
7. **A check that is true is reported as true**, also when the result arrives after the deadline
   but before the deadline was acted on.
8. **Identity is not checked.** There is one secret and one level of trust; who holds a taken-over
   session is recorded, not enforced. A pending take-over cannot be replaced by another name.
9. **A person may take over while another task works in the same workspace.** The workspace limit
   keeps unattended agents apart; a person sees what they are doing.
10. **The schema starts over.** Databases of tjorch 0.1 and of development builds are refused by
    version number; converting them is not part of this version.
11. **Probe failures and task-creation failures of an automation are one outcome, `error`**, and
    the two-in-a-row rule applies to both.
12. **Question budgets and grouping use UTC days and months.**

## Explicitly not in the core

Chat apps and push, usage dashboards, time tracking, provider account rotation and fallback chains,
AI pre-checks of decisions, decision policies and standing grants, pull request workflows, a
dependency graph beside waits, Git as a second task store. Each can be a plugin on the API above.
