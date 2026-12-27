# TJorch — design

TJorch runs coding agents on tasks. One server process, one SQLite file, any agent CLI.

## Principles

1. **Every turn ends with exactly one explicit ending.** Nothing else decides what happens next.
2. **No guessing.** TJorch never infers progress from prose and never repeats work whose effects it cannot
   know. A failure is recorded and handed to a person, except where it is provably not the task's fault.
3. **Waiting costs no agent.** A waiting task hangs on a condition the server looks at. Every wait ends.
4. **Only a person decides.** Neither an agent nor the server answers a question. What an agent may do without
   asking is a text it reads; the server enforces limits (budgets, spaces, tokens), not judgement.
5. **One way to do each thing.** One store, one dispatcher, one runner, one API for the CLI, the UI, apps
   and agents.
6. **Small core, extension by plugin.** The core knows no company, no host and no chat app.
7. **Zero-setup start.** `tjorch serve` in a fresh install, with one agent CLI on the PATH, works.

## Records

| Record | What it holds |
|---|---|
| Space | where tasks live: members, entry dock, docks its tasks may reach, default agent and model, language |
| Task | goal, space, docks, writes, agent and model, parent, person it works for, state, notes, result, budget |
| Turn | one run of the agent: session, account, exit, failure, ending, tokens |
| Session | the agent CLI's own conversation: its id, context size, last use, who holds it |
| Wait | why a task waits: kind, reason, deadline, the task or check it hangs on, the last evidence. At most one open per task |
| Decision | a question to a person, its evidence and premise, and the answer |
| Message | a note to a task: queued, delivered to a turn, or cancelled |
| Automation | what starts it, goal, probe, purpose, scope; its runs and findings |
| Instructions | the text of the installation or of a space, every version |
| Reference, attachment | what a task is about outside of TJorch; files it was given |
| Runner | a machine that starts agents: its name, its public key unless it is built into the server, the number of its latest record, what it last said of itself, and when it was paired, revoked or replaced |
| Worktree | what the runner says of each: task, checkout, path, branch, the commit it began from, whether it is there and what keeps it |
| Event | increasing id, task, turn, actor, kind, payload: the audit log and the feed of clients and plugins |
| Person, login, invitation | who may use the server, and the browsers they are logged in with |
| Plugin | which version an operator allowed, and the digest of its files |
| Receipt | request key and first answer of a write, kept for a month, so that a repeat changes nothing |

A task is `queued`, `running`, `waiting`, `done` or `closed` (ended without a result: closed by a person, or
its question was rejected). Every change is a command of the `Engine`: one transaction that leaves events.
Actors are `{kind, id}`, and the kind (`person`, `service`, `agent`, `tjorch`) is what the server
verified, so nothing done by a program can look like the work of a person.

## How a turn ends

The agent runs the `tjorch` CLI. Its environment carries a token that is valid for this turn only and lets it
end its turn, save notes, create child tasks, and add references and attachments to its own task. The runner makes the
token and answers at an address of its own, on its machine only; the API for people does not know it.

| Ending | Meaning | The task then |
|---|---|---|
| `done "<what is different now>"` | finished | is done |
| `ask "<question>" …` | a person decides | waits for the decision |
| `wait "<reason>" …` | the server looks at a condition | waits for it |
| `stuck "<reason>"` | the agent cannot continue | waits for a person |
| `fresh "<notes>"` | a new start with an empty context | is queued |

**Notes** are what the agent leaves for whoever continues; a **checkpoint** saves them during the turn and
ends nothing; **fresh** is the ending that keeps nothing but them. `ask`, `wait` and `stuck` are refused in a
turn that has saved no notes, because the next turn often starts an hour later without this one's memory.

The first ending stands: repeating it is harmless, changing it is refused. It takes effect after a clean turn.
Usually the agent's process exits by itself. Once Claude or Codex has reported successful completion and the
ending is saved, the runner gives the process ten seconds to exit and then stops its process group and anything
it started. A signal from this cleanup counts as a clean exit if the turn is still complete. The runner still
saves the output and waits for the processes to be gone before the turn can count as ended.

A `done` or `stuck` is set aside when a message arrived that the agent never saw, a `wait` or `ask` when a person
sent it: the task gets another turn with the message. The CLI's completion report alone cannot choose an ending.

| What happened instead | Result |
|---|---|
| clean exit without an ending | one reminder turn; after that a person |
| quota used up; login or bill refused; the provider down for longer | the account is held, not the task: it continues at once on another account, or on the same one when that is free again, however often |
| passing trouble at the provider | continues after 1, 5 and 15 minutes |
| killed from outside, or the server crashed | continues at once; one time |
| the server was stopped on purpose | continues at the next start, however often |
| nothing but errors for 30 minutes | as passing trouble at the provider |
| error exit, 30 minutes of silence or 24 hours of running time before completion with a saved ending, stopped by a person | a person, with the reason and what the agent had chosen |

**Silence and running time** count only while the server looks on: if the machine slept, or its clock was set, the time in
between is nobody's. After a sleep an agent has as much time left as before it: enough to notice that its connection is
gone and to begin again, and the limit still ends one that does not.

**What an agent prints** is read as fast as it can be stored; an agent that prints faster has to wait. Of one turn 32 MB are kept.
After that the output says so, only its last entries are added at the end, with how many are missing, and the agent
goes on. All it prints counts as a sign of life, kept or not.

The limits count since the last clean turn. To continue by itself a task needs a session the CLI can resume,
because a fresh agent would repeat work it knows nothing about. Only an account that is held is no reason to wait for
a person: the next agent is told that the turn before was cut off, and looks at what is there. An ending of a turn
that failed or was interrupted does not take effect; the next brief names it. Why a turn failed is told in one sentence, also where the CLI wraps it in
JSON; what it printed is kept beside it (`raw`) and shown on request.

**The server decides, the runner runs.** The runner is the part that starts agents. It runs in the server's process, or by
itself on another machine (`tjorch runner`), from where it opens one WebSocket to the server. The two talk only by messages and
the code is the same either way ([docs/design/runner.md](docs/design/runner.md) has the protocol, and what follows from each
thing that can go wrong). The server opens the turn, gives it a random name and
sends the order, once. The runner writes down that it has the order, then that it begins, and only then starts the
agent; a name it has written down it never starts again. It keeps the latest state of every run, of every account and of
its machine under a running number, and sends what the server has not acknowledged. The end of a turn is on its disk before it is
sent. After every connect both compare what is open, and only then does anything new start. No timer of the server ends
a turn: it is over when the runner says so, or when a person declares it lost.

A runner on another machine has a key that never leaves it. A person at the server gives out a code that works once and for ten
minutes, and a person at the machine agrees to what that server may start there; from then on the runner signs a new word of the
server at every connection. What may run on a machine is written in its own settings, and the runner checks each order against
them. That limits which programs run there, as whom and where, and no more: the server writes the briefs, so whoever has the
server can have done what the user of those agents may do.

The server can move to another machine: `tjorch server export` writes all of it into one file and sets the original aside, so that
two never go on from the same state. The runner stays where the agents are, with its records, and is the same one for the server at
its new place, whether it is built in or not.

A space is on one machine, with its docks, agents and accounts, until a person takes it to another. A new one begins on the machine that an operator
has chosen for that. The queue is one for all: what waits for a machine that is full or away is passed over. A machine that is
away is normal and no fault of a task. Everything a person does counts at once, the answer says that the agent hears of it when the
machine is back, and only what must be looked at over there is refused (`away`). After ten minutes the machine is missed: one line and one
event for all its tasks. One with a battery is missed only when a turn has been open on it for a day. Below 20 percent of it no turn
starts there, nor with too little room on its disk, and on mains power the machine is kept from falling asleep while an agent works.

What an agent wants done goes through the runner as well, under an id: over a new connection it is sent again, and done
once. If the server does not answer for 30 seconds, how the turn ends and its notes are written down at the runner and count
later; everything else fails, and can be repeated without being done twice. If the server then refuses such an ending, the task gets
one more turn whose brief says what was chosen and why it cannot be.

Each process has the name of its run in its environment, with the id of its runner. A turn is over only when no process
carries its name any more, whatever became of the parents. A runner that starts first ends what the last one left. If
the processes cannot be listed, it starts nothing until they can. If they do not die, those turns stay open and their
checkouts locked, with the reason on the task, and it keeps trying; other tasks go on. What clears its own
environment and leaves its process group escapes this.

**One broken record stops nothing else.** Whatever comes due, a message, an answer, a wait, a start, is done for each
task apart from the others; where it fails, that task goes to a person with the reason. A stored value that cannot be
read (after a mistake in an earlier version, or an edit by hand) is emptied when the server starts or as soon as it is
in the way. The event `record.mended` keeps what stood there, and the task goes to a person once with all of it. That also holds for
what a migration finds in a database from before. A pause that cannot be read stays a pause that anyone may lift: somebody had a reason.

**The database may not answer.** Another program writes to it, or the disk is full. No task goes to a person for that.
As the server stands still while it waits for another program, it waits for a quarter of a second each time. A
request is refused then (`busy`), has changed nothing and can be repeated with its key; the client does that by itself
for some seconds. What nobody would ask for again is tried until it is stored: the end of a turn, of a terminal or of
a probe, a login, how far a plugin has come.

**A task with unfinished children** is done only if the agent says why they go on without it. Whoever closes one, or
rejects its question, is asked once whether all that was created from it is closed too.

## Waits

| Kind | Ends when |
|---|---|
| `decision` | a person has answered |
| `time` | the time has come |
| `task`, `children` | the tasks are finished, or one of them is stuck with a person |
| `check` | the check is true |
| `person` | a person sends a message or resumes the task |
| `takeover` | the person hands the session back |

A message of a person ends any of them except `decision` and `takeover`, or it could lie unread for a day; the
brief says that what was waited for has not come. `--no-wake` makes it a note, which is read with the next turn.
Agents write to each other with `tjorch turn tell`, within a tree or a space. That is read with the next turn as well,
and ends a wait only if the task waits for the very one that writes; otherwise pairs of tasks would wake each other.

Every wait has a deadline (24 hours, or a week where a person has to act, unless given). When it passes, the
agent is woken and told that nothing has come true, with the last evidence. Where only a person can go on, the
agent is not started: the person is reminded, and the deadline moves on.

A **check** is a condition a plugin provides (`<plugin>:<name>` with arguments), or the built-in `git:commit`:
whether a branch is at a commit, which the runner of the space looks at. The server looks once per interval, however many tasks hang on the same
condition, and at once when the plugin signals a change. What it sees is stored as evidence. A failing check
counts as "not yet". The plugin says which spaces may ask what; the look is shared, but the answer reaches only
those, which is decided anew with every answer. Arguments that can never be right are refused when the agent asks.

A wait for a stuck task ends early only for something the waiter was not told at the start of the turn that chose to
wait, so an agent can decide to wait on. What came first is told by the order of the records, not by the clock, which
can be set back. Waits in the past, in a circle, or on something that does not exist are refused
when the agent asks for them.

## Decisions

A question is read by somebody who changes between many topics and does not know this one. It has a `title`,
the question itself, ending with a question mark (90 characters); a `background`, what this is about and why it
comes now (280); two or more options with one recommended, or none for free text, each with a label and its
`effect`, what happens then (120); `details` for everything else, shown only on request; and evidence: checks,
a comparison, a diff, attachments. Hashes, paths, long ids and commands in title, background and effects are
refused with the reason and a pointer to the details. The same holds for the title of a task that an agent or
a program creates (90), and for the first line of a result (140), which says what is different now. The limits
are in one place (`texts.ts`) and configurable (`[texts]`). What they cannot check, whether a text says
something, is asked of the agent in its brief, together with the language of the space.

A question is addressed to the person the task works for, and each one is asked by itself, at once. An
answer names the revision that was shown, so it never lands on a question that has changed.

- **Held.** An answer takes effect after a few seconds (`holdSeconds`, 8 unless configured; a client may
  choose up to 300). Until then nothing has started and it can be taken back, a batch in one call.
- **Premise.** A question can name a check that must still be true when the answer takes effect. If it is not,
  nothing is sent and the question comes back with what was found.
- **Rejected.** "Do not do this" closes the task. That is not `done`, and whoever waits for it is told.
- **Put off.** The person can snooze a question until a time, a task or a check, with a reason.
- **Asked again.** If the task, or another one of its automation, has had an answer to the same question before, the
  question shows it.
- **No answer in time.** The question goes back to the agent, and nothing has been decided.
- **Only the addressee decides.** Nobody else can answer, put off or change a question, not even another
  person. The addressee, or the operator when they are away, hands it over; that is recorded. A program that
  passes an answer on acts as the person it has verified.
- **One answer at a time.** Taking an answer back begins a new revision. What a second window sends late, an
  answer or a take-back, is about the old one and changes nothing.

A plain message never answers a question; whoever sends one is told that the task goes on waiting for the answer.
What programs write is no go-ahead: it is read in the next turn.

## Sessions and the brief

A turn continues the task's session if agent, account and model are the same (or the account shares its sessions
with the one before), the last turn ended less than 30 minutes ago, and the context is known to be below 60,000
tokens. Otherwise it starts fresh. After a hand-back and when a task continues by itself, the session is always
resumed, unless its account is held and another one takes over.

The brief is made from stored state only. A fresh agent gets the goal, the saved notes, the docks it has, the
instructions of the installation and of the space, the scope of its automation, and the protocol: how a turn
ends (1.6 KB; the rest comes from `tjorch turn --help` and from refusals). A resumed agent has all that and gets
only what is new: the answer, the evidence, messages, how the last turn failed. What a turn was told counts as
delivered only when it ended cleanly.

### Instructions

What TJorch itself tells an agent can be read in one place (`GET /instructions`): the protocol, which is part of
TJorch, the text of the installation, which its operator writes, the text of the space, which its members
write, and the brief they make, with sizes in bytes. A text is saved on the revision it is based on, every
version is kept, and going back saves an old one again. Agents cannot change them. A session that is resumed
keeps what it was told when it began; a restart of the task gives it the new text. An empty installation adds
nothing: the brief of a new task is then about 1.8 KB plus its goal.

## Spaces and docks

A **dock** is a directory with instructions, skills, hooks and tools, as
[agentdock](https://github.com/TueJon/agentdock) defines it. A **space** is where tasks, questions and
automations live. It names its members, the **entry dock** in which every task starts, the docks its tasks
may reach (`always` attached, or `on_request` by a task that names them), the default agent and model, and
the language its people read. Everybody has a space of their own from the first login.

- Only members see a space, in every list, search, event stream and terminal, and at every address. To others
  it does not exist. Programs (services) see all.
- A dock outside of the list is refused, when a task is created and again before each turn. Only the operator
  can give a space any dock; others can only give what a space of theirs reaches already.
- A child task stays in the space of its parent. Only a person moves a task. It starts with an empty context
  in the entry dock of the new space; its notes go along, its children stay. If that space is on another machine, what the task has not pushed
  stays behind, and its brief says so. Whoever sees only one of the two spaces does
  not see the other task, and cannot close it along with its parent. An agent that waits for a task in another space
  learns that it is over or needs a person, and nothing of what it is about or came to. Budgets, and the sums shown
  beside them, count it all the same.
- What is known about a thing outside of TJorch is kept for each space, so linking the same pull request neither shows nor
  changes what another space knows. A program that says what became of it says so in all of them.

**This is a rule of the server and no file permission.** All agents of one OS user can read what that user can,
other docks included. Where that matters, give agents a user of their own
([docs/separate-user.md](docs/separate-user.md)), or run a second server.

agentdock is the only way a task gets its context. A pinned copy ships in `packages/agentdock`, unchanged, and
agents are started through its `dock run`, turns and terminals alike. It is a Python program without
dependencies, so TJorch needs `python3`, 3.9 or newer: without it the server does not start, says so, and has
created nothing. The docks are those of the machine with the agents, of the user TJorch runs as there, so a `dock`
installed beside it sees the same ones. Which dock the first space begins in: the one `dock` in the configuration
names, or the only one there is; with several the server asks for that setting, and with none it makes one in its
data directory. The interface `Docks` in the core exists for tests and is no setting.

## Writes

**Writes** name the git checkouts a task changes. Only these are locked: from the first turn until the task is
finished, also while it waits, so that nobody builds on work that is not committed. A task that waits for others
lets those in and comes first again afterwards, but never beside a turn that runs or is being prepared, or a
person at the terminal of a session. Who starts gets a checkout before anything is prepared and gives it back
if nothing comes of it. `tjorch locks` shows who keeps which checkout since when, and who waits for it.

Which checkout a directory is in, and whether that is git, is asked before a task or an automation is stored, so a
wrong directory is refused at once. Only a plugin cannot wait for the answer: what it creates is stored as given, looked
at before it starts, and goes to a person if the directory is wrong. From then on that stands in the task, and nobody looks
at the disk to compare two tasks.

With `worktree` a task gets a git worktree instead, starting where its parent's worktree stands, from the default
branch or from a named base. Before it is made, `origin` is fetched, for 20 seconds at most; if that
fails, the task starts from what is there and its brief says so. A space can make worktrees the default for its
tasks, and `--in-place` is the exception then.

- **Whose a worktree is** stands in the records of the runner that made it and is never guessed from a name. It begins
  on a new branch, `tjorch/task-<id>` or, if there is one already, `tjorch/task-<id>-2`: an old branch of that name
  may be the work of an installation before this one. Beside each branch it makes, TJorch writes its mark into the
  configuration of the repository (`branch.<name>.tjorch`), and it deletes no branch without it. An agent that runs as
  another OS user than the one before cannot go on in it; the task goes to a person, who reads how.
- **What is checked out there is the agent's business.** It may make a branch of its own or stand on none in the
  middle of a rebase; the worktree stays the task's, and a task that is reopened goes on where it was.
- **The agent starts in it**, at the place its dock has in the repository, with everything the dock gives it.
- **When the task ends** the worktree goes, and a branch TJorch made for it once all of it is in the default branch.
  Commits on no branch get one first. A branch that was squashed is not recognised by git and stays. The runner does
  that by itself once it knows that the task is over, but never while an agent may still work there.
- **Nothing goes that is nowhere else.** A worktree stays with files that are not committed, with commits in a
  submodule that are at no remote, and with files git ignores, such as a report or a key somebody typed.
  Of those only what tools make again (`node_modules`, `dist`, caches; the list is in
  [docs/operation.md](docs/operation.md)), links, and copies of what is in the shared checkout go with it: otherwise
  every worktree would stay for ever. `tjorch worktrees` says of each one what kept it when the runner last looked, which it
  does once an hour.

## What starts, and when

Urgent tasks first, then whoever has waited longest, within `maxParallel` and the limits of the account.
Budget, checkouts and account are looked at before a task takes a place. A task that could be next and does
not start says why. One that cannot start goes to a person and blocks no other. Once a task has waited for
an hour and only running turns are in its way, its checkouts are kept for it, so that others do not take
them in turns.

**A look at the queue is one calculation** over all queued tasks: budgets, checkouts and accounts are read once, and
the tasks are gone through in memory. 10,000 tasks that cannot start take some hundredths of a second. If a look takes
long, the next one waits at least as long, so that half of the time stays for everything else.

**A turn begins in one step.** Preparing it takes time: a dock is opened, `origin` fetched. Meanwhile the
task may be moved, stopped or given to another agent, all may be paused, the account held, the server
stopped. So everything that was known when the preparation began is checked again in the transaction that begins the
turn, against the task's revision. If anything has changed, nothing has happened: the task is still in the queue, and
the next look starts it from what holds then. That is never a failure and never a question to anybody.

An **account** is a login at a provider: how many turns at once, the environment that selects it, and a
`reserve` of its quota that agents leave to people. The adapters read how much is used of each window, five
hours or a week, and a turn starts only if every window allows it.

An agent can name **several accounts**. A task stays on the account of its session while that may start turns: going
on in a warm session is worth more than an even use. Otherwise it gets the account whose fullest window is used the
least, then the one with fewer running turns, then the one that has waited longest. An account of which nothing is
known counts as the least used of the known ones, so it takes turns with that one: it neither gets everything nor
nothing. That all accounts fill up evenly is no harm to the agents, but would be to the person, for whom `reserve`
keeps a share of each. A plugin can choose instead, or refuse with a reason and a time.

A turn that finds the **quota used up** is no failure of the task and no question to anybody. The account is held until
the quota starts anew, or for half an hour if nobody knows when, and the task is queued again: another account takes
it at once, with an empty context and the brief of a new agent that also names what happened, or in the same session if
the accounts share theirs (`sharedSessions`). If all accounts are used up, the task says so, with the earliest time, and
starts by itself then. A session that has to go on, after a hand-back or a turn that was cut off, waits for a place on
its account rather than begin anew, but not for its quota.

An account that **does not work** is held the same way: its login was revoked, a bill was refused, or its provider has
failed three times in a row (turns side by side count as one). That needs a person, but once and not on every task: one
event (`account.held`), one entry before the tasks that need somebody, and all its tasks stay in the queue. One turn an
hour tries it, and the first answer of the provider opens it. `tjorch release <account>` ("try again") opens it at
once. The same command lifts a used-up quota after somebody has bought more, and forgets what was said of it.

Prepaid **credits** are never spent unless `credits` says down to which number. A turn that goes on with them all the
same is ended, and its task moves on. Credits without an end are a bill: they are never used beyond a quota, and an
account that has nothing else is not chosen beside others. What is unknown of an idle account is asked of its program,
if the provider documents a way that costs nothing (`codex app-server`), every ten minutes at most, one at a time.

A **budget** in turns and tokens covers a task and all tasks created from it. When it is spent, also in the
middle of a turn, that is one question on the task that owns the budget, however many tasks hang on it. Only a
person refills it. A result that is already there is never refused.

**Usage** is added up when somebody asks: turns and tokens by day, project, space, task, automation, agent or model.
An index that holds every number needed answers this for 500,000 turns in a third of a second, and for a month
in a tenth of that. Totals kept beside the turns would be a second truth to keep right.

## Running it

- **Health.** `GET /health` needs no login and says whether the tasks were looked through without an error in the last
  minute, and whether the disk has room for turns and takes what is written. That is what stops when something is wrong,
  while everything else goes on answering. Whether it answers at all is another question, for whoever would restart it: `GET /alive`.
- **What runs short is told before it is gone**, once when it begins: storage, disk and memory, each at 80 percent. It
  is a record and an event like everything else, so the web UI, the CLI, push and plugins all have it, and a restart
  does not tell it again. `GET /metrics` has the numbers for monitoring outside, with a token that opens nothing else.
- **What is stored has a limit**, for database, attachments and copies together. At 95 percent new files are refused, and
  nothing else: what an agent has done has to be stored, and rows are small beside files. Nothing is deleted to make room.
- **A nearly full disk** lets no turn start, and running ones go on: SQLite survives a full disk, the work of an agent
  often does not. The server's disk counts for the turns of all machines, that of a machine with agents for its own.
- **Stop.** `tjorch stop --when-idle` lets no turn start and gives the running ones time. It is kept in memory only,
  unlike a pause: after the stop everything begins as usual.
- **Copies.** The database is one file, and its schema only changes forward. So it is copied once a day, in a process
  of its own, and always before the schema changes; if that copy cannot be made, nothing is changed. Copies are compressed
  and read back once. Beside the daily ones there is one for each of four weeks, for what is noticed late.
- **What tasks leave behind**, output, attachments and events, is kept unless the configuration says for how long, counted
  from the end of the task. The records of tasks, questions and results always stay.
- **Memory** is limited by the operating system: a container or a service file for all, a systemd scope around an agent
  for one turn. When it runs out, the kernel ends something an agent has started before the server, which looks after
  all the others. If it does end the server, a script that outlives it leaves a note, and the next start says what to
  change. The server itself needs little, because files never are in memory as a whole: they go through it in pieces, to
  the disk and from it.

[docs/operation.md](docs/operation.md) has the commands.

## Agents and adapters

An agent is configuration: an adapter, a program, arguments, a model, an account, and the OS `user` it runs as.
It is started with the brief on stdin and a listed part of the server's environment. With a `user` that is not
the server's, everything about it goes through `sudo`, and nothing starts before TJorch has seen that this
user cannot read its files ([docs/separate-user.md](docs/separate-user.md)).

| | Claude Code | Codex | OpenCode | ACP | generic |
|---|---|---|---|---|---|
| headless | `claude -p --output-format stream-json …` | `codex exec --json … -` | `opencode run --standalone --format json …` | a conversation: JSON-RPC over stdin and stdout | the configured arguments |
| resume | `… --resume <id>` | `codex exec resume --json … <id> -` | `… --session <id>` | `session/resume` or `session/load`, if the agent has it | none |
| tokens | the results, and the requests of a turn that was cut off | the difference of the thread's running total | the sum of the requests | unknown | unknown |
| context, quota | the last request; the rate limit events | Codex's session file | the last request; only that a quota is used up | `usage_update`; unknown | unknown |
| terminal | `claude --resume <id>` | `codex resume --no-daemon <id>` | `opencode --standalone --session <id>` | if the configuration says how | none |

Tokens are stored per turn, never as a running total of a session, so they can be added up. Those that were not
reported are unknown, not zero: a turn without them is counted as such in every sum.

Most agents get one text and end by themselves. One that speaks the **Agent Client Protocol** is talked to: its
parser also writes, and says when the conversation is over. Then the runner closes stdin and ends an agent that
stays. What such an agent asks permission for is refused unless its configuration says `permissions = "allow"`.

A **catalogue** knows some agents: their configuration, how a person logs in, how to ask whether somebody has, how
to list models. TJorch asks the program and never touches a login. Whether an agent is usable is said, not
enforced: the program may know better a minute later ([docs/agents.md](docs/agents.md)).

## Take-over and terminal

A person takes the session after the running turn or now. From then on the task waits with the kind
`takeover`, whatever happens to connections or to the CLI. Only a hand-back with a note ends it.

The terminal is a PTY of the runner on whose machine the session lies, and a run like a turn. It starts when the
first client connects, keeps running without clients, and replays its last 256 KB to whoever connects. Only the
person who holds the session can type, from one client at a time; others watch. The hand-back orders its end, and
no turn of the task starts before the runner has said that the CLI and everything it started are gone. So a session
never has two writers.

The server can stop and start while a terminal is open: the CLI goes on, and the session stays taken over. If the runner
stops, the CLI ends with it; whoever connects next gets a new one in the same session.

## Automations

What creates ordinary tasks. Its `trigger` says what starts it by itself; every one can also be started by hand.

| Trigger | Starts |
|---|---|
| `manual` | only by hand |
| `schedule` | at the times of a five-field cron expression, in a time zone |
| `event` | for an event from a plugin (`<plugin>:<name>`), or through a webhook address of its own |

A webhook is opened by its own secret only, as a bearer token or as an HMAC signature of the body. The secret is
shown once, and a new one ends the old. An event has a key, and the same key starts nothing twice; its payload
(at most 16 KB) goes into the brief as data, marked as sent from outside. Events run one after the other and
none is left out.

On a schedule each minute is served once, also across restarts and when clocks change: which runs are due is
stored together with how far the clock has been read. A run missed while the server was down, or the runner its
probe needs, is made up for within `catchUpMinutes` and recorded as missed after that, so that nobody takes
silence for "all is well". One that was cut off happens once more. Without a probe a run is left out while the
task of the one before is unfinished; three left out in a row are reported like a failure, with what that task
waits for.

A **probe** is a program that runs first, on the machine of the automation's space, and prints one JSON line per
finding, `{key, title, body}`. TJorch keeps the memory: one task per key; nothing new while that task is at work
and for `remindAfterHours` after it; over when a complete look no longer shows it. With `settleMinutes` a
finding counts only once it has lasted, and is over only once it has been missing as long. One run creates at
most ten tasks, first for what has needed one the longest. Exit codes other than 0 are failed runs, reported
after two in a row. A probe runs like an agent: as the user of its automation's agent, with the same environment
and nothing else of the server's, marked, and over only when all it started is gone. After five minutes, or 2 MB
of output, it is ended. Without a `user` that is the one TJorch runs as, which can read the operator token beside
the server; so only an operator sets, changes, copies or moves one, or gives it to another agent.

An automation states its purpose and its scope: what its tasks may do without asking. That is a text for
their brief; the server compares nothing with it. How many questions its tasks have asked this month is
counted and shown, and limits nothing. A copy starts switched off. Deleting keeps runs, tasks and questions
readable.

## API, people, plugins

- **API v1** (`/api/v1`, described in `@tjorch/client`). Lists come in pages with a cursor; they and the search
  leave out what is finished or somebody else's unless asked. Writes carry an
  `Idempotency-Key`: the same key returns the first answer, and is refused for another request. One schema for each
  write gives the client its types, the server its check and [docs/api.md](docs/api.md) its text; what it does not know is refused.
- **Streams** (events, output, terminals) are of one kind. Each asks before everything it sends, and with every ping, whether
  its reader may still see it; it keeps a few MB for a slow reader and then lets go, because the reader can go on where it
  was. A log is read only as fast as it is taken. A cursor beyond the last event is refused (`cursor_ahead`): after a restore,
  silence would look like peace.
- **Who is asking** is found out, never read from what the caller claims: the operator token, or the one way to
  log in that `login` names: the built-in password, or a plugin, which verifies every request or sends the browser
  to a login service and says who came back. Cookie, sessions and signing out are the server's in either case.
  If the plugin is missing, nobody but the operator gets in ([docs/login.md](docs/login.md)). A command line on another machine is
  let in by a code that somebody types in a browser where they are logged in, and is a login of theirs like any other. A person is an
  operator or a member; operators see to people and plugins. Passwords, links and tokens are never in a receipt or
  an event, and are stored as hashes. A plugin acts as a service, or `as(person)` for somebody it has
  verified. The server answers only to its own address and the configured `publicUrls`, and takes writes only from
  pages of these.
- **Plugins** get every event in order from a cursor of their own, at least once; `once(key, …)` makes an
  effect happen once. A plugin may give a task to another agent, and restart one whose turn failed: a fallback is a
  plugin of a few lines, not a rule of the core. An event a plugin cannot handle is set aside after five tries and
  reported. They provide checks, events for automations, agents, a login, the choice of accounts, pages for people
  and webhooks.
- **What a plugin brings in names its spaces**: a check, an event for automations, what has become of a reference. Only the
  plugin knows who may see it, and one that forgets to say so is refused instead of telling everybody.
- **Pages of plugins** lie below `/plugins/<id>/`, behind the same questions as the API: which host, which site, who is it.
  A plugin never hears of a request that fails one of them. Only a path it has named as a webhook takes a POST from anybody, and there the
  plugin verifies. A page runs no scripts, because it lies beside the web UI and would act with the login of its reader.
- **A plugin is a folder with a manifest** and runs inside the server. So it runs only after an operator added it,
  from a copy whose digest is compared at every start; a dock can only offer one. Whatever it throws, also in work it left
  behind, switches it off with a reason and takes back what it had added; the server knows by the asynchronous
  context whose code it was. What cannot be blamed on a plugin ends the server ([docs/plugins.md](docs/plugins.md)).

What an agent may not do is enforced by tokens at the API. An agent that runs as the server's own user, on its
machine, can read the operator token and get around that; one with a `user` of its own cannot.

## Packages

```
packages/
  client/            types of every record and route, and a small HTTP client; no dependencies
  plugin-api/        the plugin contract (types only)
  core/              engine, store, brief, dispatcher, checks, automations; starts no program and reads no repository
  runner/            the runner with its records, adapters, catalogue of agents, processes, output, worktrees,
                     terminals: what the core orders and asks for by the messages of core/src/protocol.ts
  server/            HTTP API, people and login, terminal, plugins, the small reference UI or another one, serve()
  cli/               the `tjorch` binary
  agentdock/         a pinned copy of agentdock, and how docks are found and agents started in them
contrib/             the server in a container: an image without agents, and Docker Compose around it
examples/
  first-plugin/      the smallest one, with its test
  company-plugin/    one that uses every part of the contract; docs/plugins.md is written along it
  oidc-login/        a login at any OpenID Connect provider, as a plugin
```

## Decisions that could have gone the other way

- **Locks last until the task is finished, not only while a turn runs.** That costs parallel work in one
  checkout. Worktrees give it back.
- **A person's message costs a turn at once.** It could be read whenever the task goes on, but then a correction
  would lie there for a day behind a check. Whoever only wants to leave a note says so.
- **A take-over withdraws an open question and wins over the ending of the turn it follows.** After the
  hand-back the agent chooses again, knowing the note.
- **Trust questions of the agent CLIs are not answered by TJorch.** That would mean writing into their
  settings. They appear once, in the terminal, in front of a person.
- **What is not understood is refused, not ignored.** An option a command does not take or a setting nobody
  knows was meant to say something.
- **A wrong setting stops the start.** A server that runs with a guessed setting is worse than one that says
  what is wrong with it.
- **A broken plugin does not stop the start, a wrong setting does.** The settings are one person's text, right
  there to be corrected; a plugin is somebody else's program, and tasks can go on without it. Only the login is
  never replaced by another way in.
- **A plugin is copied when it is added.** Running it from its folder would let whoever can write there, an agent
  for example, change what runs inside the server.
- **References have no meaning.** That a pull request was merged is something a plugin knows; the core only
  lists tasks by it. Its `state` is a word of where it comes from; checks, review and draft stand beside it, because every
  client would otherwise take them out of a sentence. Nothing in the core depends on them.
- **What a plugin keeps is not in the daily copies.** The copies are made by SQLite of one database at one moment; files a
  plugin is writing to cannot be copied like that. So `plugin-data/` is left to the backup program, and plugins
  are told to be able to live without it.
- **No standing permissions.** Answers given in advance to classes of actions need the agent to name its action
  in a fixed form, and the server to judge whether it fits. A text says the same with less, and the agent reads
  it before it asks.
- **Questions are not collected.** Each one arrives when it is asked, on every device, once. A plugin can wait or
  bundle; the core does not.
- **Push is part of the server, not a plugin.** A device belongs to a login and ends with it, and only the server knows
  logins. It follows the events with a cursor of its own, like a plugin, and nothing else in the server depends on it.
  It says that something waits and what it is called. The only reminder is the one a person asks for by putting a question
  off; there are no summaries and no other channels.
- **A notification has no buttons for the answers.** Some phones let them be pressed without unlocking, so whoever is near
  could answer, and the person would answer without what the question is based on.

## Not in the core

Chat apps, dashboards, time tracking, moving work to another provider, a second opinion on decisions,
pull request workflows, a dependency graph beside waits. Each can be a plugin or a client.
