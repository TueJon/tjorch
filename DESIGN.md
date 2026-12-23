# tjorch — design

tjorch runs coding agents on tasks. One server process, one SQLite file, any agent CLI.

## Principles

1. **Every turn ends with exactly one explicit ending.** Nothing else decides what happens next.
2. **No guessing.** tjorch never infers progress from prose and never repeats work whose effects it cannot
   know. A failure is recorded and handed to a person, except where it is provably not the task's fault.
3. **Waiting costs no agent.** A waiting task hangs on a condition the server looks at. Every wait ends.
4. **Only a person decides.** An agent cannot answer a question, and a rule answers only what a person has
   allowed in advance.
5. **One way to do each thing.** One store, one dispatcher, one runner, one API for the CLI, the UI, apps
   and agents.
6. **Small core, extension by plugin.** The core knows no company, no host and no chat app.
7. **Zero-setup start.** `tjorch serve` in a fresh install, with one agent CLI on the PATH, works.

## Records

| Record | What it holds |
|---|---|
| Task | goal, context, writes, agent and model, parent, person it works for, state, notes, result, budget |
| Turn | one run of the agent: session, account, exit, failure, ending, tokens |
| Session | the agent CLI's own conversation: its id, context size, last use, who holds it |
| Wait | why a task waits: kind, reason, deadline, the task or check it hangs on, the last evidence. At most one open per task |
| Decision | a question to a person, its evidence and premise, and the answer |
| Rule | a standing permission, with every use |
| Message | a note to a task: queued, delivered to a turn, or cancelled |
| Automation | schedule, goal, probe, purpose, scope, question budget; its runs and findings |
| Reference, attachment | what a task is about outside of tjorch; files it was given |
| Event | increasing id, task, turn, actor, kind, payload: the audit log and the feed of clients and plugins |
| Person, login, invitation | who may use the server, and the browsers they are logged in with |
| Plugin | which version an operator allowed, and the digest of its files |
| Receipt | request key and first answer of a write, kept for a month, so that a repeat changes nothing |

A task is `queued`, `running`, `waiting`, `done` or `closed` (ended without a result: closed by a person, or
its question was rejected). Every change is a command of the `Engine`: one transaction that leaves events.
Actors are `{kind, id}`, and the kind (`person`, `service`, `agent`, `rule`, `tjorch`) is what the server
verified, so nothing done by a program can look like the work of a person.

## How a turn ends

The agent runs the `tjorch` CLI. Its environment carries a token that is valid for this turn only and lets it
end its turn, save notes, create child tasks, and add references and attachments to its own task.

| Ending | Meaning | The task then |
|---|---|---|
| `done "<result>"` | finished | is done |
| `ask "<question>" …` | a person decides | waits for the decision |
| `wait "<reason>" …` | the server looks at a condition | waits for it |
| `stuck "<reason>"` | the agent cannot continue | waits for a person |
| `fresh "<notes>"` | a new start with an empty context | is queued |

**Notes** are what the agent leaves for whoever continues; a **checkpoint** saves them during the turn and
ends nothing; **fresh** is the ending that keeps nothing but them. `ask`, `wait` and `stuck` are refused in a
turn that has saved no notes, because the next turn often starts an hour later without this one's memory.

The first ending stands: repeating it is harmless, changing it is refused. It takes effect when the agent's
process has exited cleanly. A `done` or `stuck` is set aside when a message arrived that the agent never saw:
the task gets another turn with the message.

| What happened instead | Result |
|---|---|
| clean exit without an ending | one reminder turn; after that a person |
| quota used up, reset time known | continues then; three times |
| trouble at the provider | continues after 1, 5 and 15 minutes |
| killed from outside, or the server crashed | continues at once; one time |
| the server was stopped on purpose | continues at the next start, however often |
| error exit, 30 minutes of silence, 24 hours of running time, stopped by a person | a person, with the reason and what the agent had chosen |

The limits count since the last clean turn. To continue by itself a task needs a session the CLI can resume,
because a fresh agent would repeat work it knows nothing about. An ending of a turn that did not end cleanly
does not take effect; the next brief names it.

Each process gets a random marker in its environment, stored before the start. A turn is settled only when no
process carries its marker any more, whatever became of the parents. A starting server first ends what the
last one left and recovers the turns of which nothing is left. If the processes cannot be listed or do not
die, those turns stay open and their checkouts locked, with the reason on the task, and the server keeps
trying; other tasks go on. What clears its own environment and leaves its process group escapes this.

## Waits

| Kind | Ends when |
|---|---|
| `decision` | a person, or a rule, has answered |
| `time` | the time has come |
| `task`, `children` | the tasks are finished, or one of them is stuck with a person |
| `check` | the check is true |
| `person` | a person sends a message or resumes the task |
| `takeover` | the person hands the session back |

Every wait has a deadline (24 hours, or a week where a person has to act, unless given). When it passes, the
agent is woken and told that nothing has come true, with the last evidence. Where only a person can go on, the
agent is not started: the person is reminded, and the deadline moves on.

A **check** is a condition a plugin provides (`<plugin>:<name>` with arguments), or the built-in `git:commit`:
whether a branch is at a commit. The server looks once per interval, however many tasks hang on the same
condition, and at once when the plugin signals a change. What it sees is stored as evidence. A failing check
counts as "not yet".

A wait for a stuck task ends early only for something the waiter did not know when it began to wait, so an
agent can decide to wait on. Waits in the past, in a circle, or on something that does not exist are refused
when the agent asks for them.

## Decisions

A question is data: question, what was done, what the answer starts, a risk with a text, two or more options
with one recommended (or none for free text), and evidence: checks, a comparison, a diff, attachments. It is
addressed to the person the task works for. An answer names the revision that was shown, so it never lands on
a question that has changed.

- **Held.** An answer takes effect after a few seconds (`holdSeconds`, 8 unless configured; a client may
  choose up to 300). Until then nothing has started and it can be taken back, a batch in one call.
- **Premise.** A question can name a check that must still be true when the answer takes effect. If it is not,
  nothing is sent and the question comes back with what was found.
- **Rejected.** "Do not do this" closes the task. That is not `done`, and whoever waits for it is told.
- **Put off.** The person can snooze a question until a time, a task or a check, with a reason.
- **No answer in time.** The question goes back to the agent, and nothing has been decided.

- **Only the addressee decides.** Nobody else can answer, put off or change a question, not even another
  person. The addressee, or the operator when they are away, hands it over; that is recorded. A program that
  passes an answer on acts as the person it has verified.
- **One answer at a time.** Taking an answer back begins a new revision. What a second window sends late, an
  answer or a take-back, is about the old one and changes nothing.

A plain message never answers a question. Where a task waits for a person without a question, a message or
`resume` of a person ends that; what programs write is read in the next turn.

### Rules

An agent can say what its recommended option does: a class, targets, and facts. A **rule** a person gave
answers such a question in its own name when class, all targets and all conditions fit; what is not stated
does not fit. It can be limited to an automation, a project or a task, to a date and a number of uses, and it
answers only questions to the person who gave it. Every use is counted and listed. The facts are the agent's
word: what has to be certain belongs into the premise, which the server checks itself.

A rule is asked twice: when the question comes, and when the answer takes effect, because the check of a
premise can take a while. If it was revoked, changed or has run out in between, the person is asked and the
use is given back. A rule made from an answer needs one that has taken effect. It allows what was asked and no
more: the same targets (an asterisk written by the agent is an asterisk), facts and premise. The person sees
all of it before it applies, and widens it if they want to.

## Sessions and the brief

A turn continues the task's session if agent, account and model are the same, the last turn ended less than 30
minutes ago, and the context is known to be below 60,000 tokens. Otherwise it starts fresh. After a hand-back
and when a task continues by itself, the session is always resumed.

The brief is made from stored state only. A fresh agent gets the goal, the saved notes and the instructions
(below 2 KB; the rest comes from `tjorch turn --help` and from refusals). A resumed agent has all that and gets
only what is new: the answer, the evidence, messages, how the last turn failed. What a turn was told counts as
delivered only when it ended cleanly.

## Context and writes

A **context** says where the agent gets its instructions and tools from; many tasks can share one. **Writes**
name the git checkouts a task changes. Only these are locked: from the first turn until the task is finished,
also while it waits, so that nobody builds on work that is not committed. A task that waits for others lets
those in and comes first again afterwards, but never beside a turn that runs or is being prepared, or a
person at the terminal of a session. Who starts gets a checkout before anything is prepared and gives it back
if nothing comes of it. With `worktree` a task gets a git worktree on the branch
`tjorch/task-<id>` instead, starting from its parent's branch, the default branch or a named base; a worktree
with uncommitted work is never removed.

A context provider lists contexts, says where one lies, and builds the command line:

```ts
interface ContextProvider {
  id: string;
  list(person: string): Promise<ContextInfo[]>;
  open(context: ContextRef): Promise<{ directory: string | null }>;
  command(cwd: string | null, request: CommandRequest): Promise<Argv>;
}
```

`command` gets the agent, its arguments and the mode, so that a turn and a terminal run under the same rules.
`directory` is built in; `@tjorch/plugin-agentdock` starts agents through `dock run`.

## What starts, and when

Urgent tasks first, then whoever has waited longest, within `maxParallel` and the limits of the account. Budget,
checkouts and account are looked at before a task takes a place. A task that could be next and does not start
says why. One that cannot start goes to a person and blocks no other. Once a task has waited for an hour and only
running turns are in its way, its checkouts are kept for it, so that others do not take them in turns.

An **account** is a login at a provider: how many turns at once, the environment that selects it, and a
`reserve` of its quota that agents leave to people. The adapters read how much is used of each window, five
hours or a week, and a turn starts only if every window allows it. A plugin can choose
the account for each turn, or refuse with a reason and a time.

A **budget** in turns and tokens covers a task and all tasks created from it. When it is spent, also in the
middle of a turn, that is one question on the task that owns the budget, however many tasks hang on it. Only a
person refills it. A result that is already there is never refused.

## Agents and adapters

An agent is configuration: an adapter, a program, arguments, a model, an account, and the OS `user` it runs as.
It is started with the brief on stdin and a listed part of the server's environment. With a `user` that is not
the server's, everything about it goes through `sudo`, and nothing starts before tjorch has seen that this
user cannot read its files ([docs/separate-user.md](docs/separate-user.md)).

| | Claude Code | Codex | OpenCode | ACP | generic |
|---|---|---|---|---|---|
| headless | `claude -p --output-format stream-json …` | `codex exec --json … -` | `opencode run --standalone --format json …` | a conversation: JSON-RPC over stdin and stdout | the configured arguments |
| resume | `… --resume <id>` | `codex exec resume --json … <id> -` | `… --session <id>` | `session/resume` or `session/load`, if the agent has it | none |
| tokens | the result, or the requests of a turn that was cut off | the difference of the thread's running total | the sum of the requests | if the agent says them | unknown |
| context, quota | the last request; the rate limit events | Codex's session file | the last request; only that a quota is used up | `usage_update`; unknown | unknown |
| terminal | `claude --resume <id>` | `codex resume --no-daemon <id>` | `opencode --standalone --session <id>` | if the configuration says how | none |

Tokens that were not reported are stored as unknown, not as zero.

Most agents get one text and end by themselves. One that speaks the **Agent Client Protocol** is talked to: its
parser also writes, and says when the conversation is over. Then the runner closes stdin and ends an agent that
stays. What such an agent asks permission for is refused unless its configuration says `permissions = "allow"`.

A **catalogue** knows some agents: their configuration, how a person logs in, how to ask whether somebody has, how
to list models. tjorch asks the program and never touches a login. Whether an agent is usable is said, not
enforced: the program may know better a minute later ([docs/agents.md](docs/agents.md)).

## Take-over and terminal

A person takes the session after the running turn or now. From then on the task waits with the kind
`takeover`, whatever happens to connections or to the CLI. Only a hand-back with a note ends it.

The terminal is a PTY of the server. It starts when the first client connects, keeps running without clients,
and replays its last 256 KB to whoever connects. Only the person who holds the session can type, from one
client at a time; others watch. The hand-back ends the CLI and everything it started before the agent may
continue, so a session never has two writers.

## Automations

A schedule (five-field cron, in a time zone) that creates ordinary tasks. Each minute is served once, also
across restarts and when clocks change: which runs are due is stored together with how far the clock has been
read. A run missed while the server was down is made up for within `catchUpMinutes` and recorded as missed
after that, so that nobody takes silence for "all is well". One that was cut off happens once more.

A **probe** is a program that runs first and prints one JSON line per finding, `{key, title, body}`. tjorch
keeps the memory: one task per key; nothing new while that task is at work and for `remindAfterHours` after
it; over when a complete look no longer shows it. With `settleMinutes` a finding counts only once it has
lasted, and is over only once it has been missing as long. One run creates at most ten tasks, first for what
has needed one the longest. Exit codes other
than 0 are failed runs, reported after two in a row.

An automation states its purpose, what its tasks may do without asking (this goes into their brief), and how
many questions a month it may ask one by one. Further questions share a group per day. Nothing is answered or
hidden.

## API, people, plugins

- **API v1** (`/api/v1`, described in `@tjorch/client`). Lists come in pages with a cursor; they and the search
  leave out what is finished or somebody else's unless asked. Writes carry an
  `Idempotency-Key`: the same key returns the first answer, and is refused for another request. Events and
  output are lists or streams that go on where they broke off.
- **Who is asking** is found out, never read from what the caller claims: the operator token, or the one way to
  log in that `login` names: the built-in password, or a plugin, which verifies every request or sends the browser
  to a login service and says who came back. Cookie, sessions and signing out are the server's in either case.
  If the plugin is missing, nobody but the operator gets in ([docs/login.md](docs/login.md)). A person is an
  operator or a member; operators see to people and plugins. Passwords, links and tokens are never in a receipt or
  an event, and are stored as hashes. A plugin acts as a service, or `as(person)` for somebody it has
  verified. The server answers only to its own address and the configured `publicUrls`, and takes writes only from
  pages of these.
- **Plugins** get every event in order from a cursor of their own, at least once; `once(key, …)` makes an
  effect happen once. An event a plugin cannot handle is set aside after five tries and reported. They provide
  checks, contexts, agents, a login and the choice of accounts.
- **A plugin is a folder with a manifest** and runs inside the server. So it runs only after an operator added it,
  from a copy whose digest is compared at every start; a context can only offer one. Whatever goes wrong with it
  switches it off with a reason and takes back what it had added ([docs/plugins.md](docs/plugins.md)).

What an agent may not do is enforced by tokens at the API. An agent that runs as the server's own user can read
the operator token and get around that; one with a `user` of its own cannot.

## Packages

```
packages/
  client/            types of every record and route, and a small HTTP client; no dependencies
  plugin-api/        the plugin contract (types only)
  core/              engine, store, brief, adapters, catalogue of agents, runner, dispatcher, checks, automations
  server/            HTTP API, people and login, terminal, plugins, the small reference UI, serve()
  cli/               the `tjorch` binary
  plugin-agentdock/  contexts from agentdock docks
examples/
  oidc-login/        a login at any OpenID Connect provider, as a plugin
```

## Decisions that could have gone the other way

- **Locks last until the task is finished, not only while a turn runs.** That costs parallel work in one
  checkout. Worktrees give it back.
- **A message wakes only a task that waits for a person.** Any other goes on waiting and reads it in its next
  turn; `resume` wakes it now.
- **A take-over withdraws an open question and wins over the ending of the turn it follows.** After the
  hand-back the agent chooses again, knowing the note.
- **Trust questions of the agent CLIs are not answered by tjorch.** That would mean writing into their
  settings. They appear once, in the terminal, in front of a person.
- **What is not understood is refused, not ignored.** An option a command does not take, a condition given twice,
  a field no rule has: with permissions, what is dropped in silence allows more than was meant.
- **A wrong setting stops the start.** A server that runs with a guessed setting is worse than one that says
  what is wrong with it.
- **A broken plugin does not stop the start, a wrong setting does.** The settings are one person's text, right
  there to be corrected; a plugin is somebody else's program, and tasks can go on without it. Only the login is
  never replaced by another way in.
- **A plugin is copied when it is added.** Running it from its folder would let whoever can write there, an agent
  for example, change what runs inside the server.
- **References have no meaning.** That a pull request was merged is something a plugin knows; the core only
  groups tasks by it.
- **Question budgets count in UTC days and months.**

## Not in the core

Chat apps and push, dashboards, time tracking, moving work to another provider, a second opinion on decisions,
pull request workflows, a dependency graph beside waits. Each can be a plugin or a client.
