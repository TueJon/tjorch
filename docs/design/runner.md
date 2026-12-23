# TJorch on two machines

A design; nothing of it is built. It is checked against the code of `d3242e8`.

The interface, the API and the database run on a server that people reach from everywhere. The agents run on another
machine, at the office or at home, where the repositories and the logins are. This document says how the two work together,
what happens when one of them is gone, and in which steps it is built.

## The idea

- **The server decides, the runner does.** The server keeps tasks, turns, questions, spaces, people, automations, plugins
  and usage. A new part, the **runner**, does everything that touches the machine with the agents. It decides nothing about
  tasks, and the server starts no program for one.
- **One connection, opened from inside.** The runner opens one WebSocket over TLS to the server. The machine has no open
  port and needs no tunnel. Nothing is polled.
- **Orders are derived, facts are kept.** The server stores no list of orders. After every connect it compares what its
  database says with what the runner has, and acts on the difference. The runner stores what has happened in a small
  database of its own, and keeps it until the server has stored it.
- **Only the runner's word ends a turn, or a person's.** Silence never does. An agent goes on working when the connection is
  gone, and a second one beside it would be two writers.
- **One way.** On a single machine the same runner runs inside `tjorch serve`. The same messages go through memory instead
  of a socket.

What this does not give: **without the server nothing new starts.** If it is gone for a day, the agents finish their turns,
nothing of that is lost, and then the machine stands idle. Whoever wants the machine to go on by itself wants a full TJorch
there.

## 1. What assumes one machine today

`core` and `server` start programs in seven modules, and look at files of the agents' machine in several more.

| Today | Where it goes | What crosses the line |
|---|---|---|
| Turn process, its output, silence, time limit (`runner.ts`, `process.ts`) | runner | the order to start with the brief; the state of the run |
| Finding and ending leftovers by marker (`Dispatcher.start`, `Engine.recover`) | runner, at its own start | the state "interrupted" |
| Choice of what starts: queue, budgets, locks, account (`dispatcher.ts`, `locks.ts`) | server | nothing |
| Counting running turns, today in the memory of the dispatcher | server, from open turns in the database | the runner's `maxParallel` |
| Reading `writes` when a task is created (`normalizeWrites`, `isCheckout`) | runner; the server stores the answer | the directory as given; back: the checkout, and whether it is git |
| `PerCheckout.isPlain` looks at the disk for each lock | server, from the stored answer | nothing |
| Worktrees: git commands and the table `worktrees` (`checkouts.ts`) | runner, table included | prepare and release; back: path, branch, what keeps it |
| Docks: `list`, `find`, `open`, `command` | runner | id, title, path, whether it can be attached |
| The first dock (`first-dock.ts`) | runner | its id; the first space is made when the first runner is there |
| Agents and accounts in `config.toml`, their programs and environment | runner | names, adapter, model, name of the OS user, limits; never `env` or arguments |
| Login checks, lists of models, questions about quotas (`agents.ts`, `inquiries.ts`) | runner | logged in or not, model names, quotas, credits |
| Holding an account, choosing one (`accounts.ts`, `holds.ts`) | server | the name of the account in the order |
| Ending a turn that spends credits nobody allowed (`overspends`) | runner: it has to hold without a connection | nothing |
| Raw output (`<dataDir>/turns`), Codex session files | runner | entries, only while somebody looks at them |
| Terminals (`node-pty`, replay buffer) | the PTY goes to the runner; who may type stays | screen and keys, only while somebody is connected |
| Probes of automations | the program runs at the runner; schedule and memory stay | program and payload; back: the findings |
| Check `git:commit` | runner | directory, ref; back: the commit |
| Checks of plugins | server. One that reads local files sees those of the server | nothing |
| Attachments | server | the file, when the agent fetches it |
| Evidence file and `--diff` of a question | read by the agent's CLI, as today | what the agent chose to show |
| The agent's `tjorch turn …`, and `tjorch task new` in a turn | to the runner on the same machine, which passes it on | the call, never the token |
| Second OS user, `checkUser`, `sudo` (`user.ts`) | runner | nothing |
| Free disk space (`gate.ts`) | both look at their own disk | "no turn starts here", with the reason |
| Copies of the database | server. The runner's is not copied; see "disk lost" | nothing |
| Cleaning up (`keepFilesDays`) | each side its own files; at the runner counted from the end of the turn | nothing |
| Plugins that docks offer (`Plugins.offered`) | goes: the docks are on another machine, and must not bring code to the server | nothing |
| Agents that plugins add (`agents.register`), `env` in `AccountChoice` | goes: which programs run is said on the machine where they run | nothing |

**Where writes are read.** A write is stored as it was given, with `checkout: null` until a runner has looked. When a person
or a program creates a task through the API and the runner is connected, the server asks it first, so a wrong directory is
refused at once, as today. If the runner is offline, or a plugin creates the task inside of `once`, which cannot wait, the
task is stored, and looked at before it can start. For a child task the runner looks before it passes the call on.

**A start in three steps.** *Prepare*: the runner opens the docks and makes the worktree, and says where the agent will
stand. *Claim*: the server begins the turn in one transaction if nothing has changed, as today. *Start*: the server renders
the brief with the paths it was told, and sends the order. Only the third step has an effect that cannot be repeated.

## 2. The protocol

WebSocket at `/api/v1/runner`, JSON in text frames. The types live in `packages/runner/src/protocol.ts`; both sides check
every frame, and one that is not understood ends the connection with the reason. In memory the same messages go through JSON
as well, so nothing can be shared by mistake.

```ts
// The greeting. `challenge`, `refused` and the first fields of `hello` never change, so that any two versions can say what is wrong.
type Challenge = { type: "challenge"; protocol: number; build: string; nonce: string };
type Hello = { type: "hello"; protocol: number; build: string; runner: string; signature: string;
               boot: string;   // new with every start of the process
               rev: number };  // the number of its latest record
type Welcome = { type: "welcome"; have: number;   // up to here the server has everything
               open: string[];                    // runs that are open in its database
               stop: Stop[]; texts: TextLimits };
type Refused = { type: "refused"; why: "protocol" | "unknown" | "revoked" | "behind" | "taken"; text: string };

// What has happened. Sent in the order of `rev`, acknowledged after the commit.
type FromRunner =
  | { type: "record"; rev: number; ageMs: number; record: Run | Tree | Account | Machine }
  | { type: "current" }                                          // everything up to now has been sent
  | { type: "call"; id: string; run: string; name: CallName; body: unknown }
  | Answer | Chunk;

type ToRunner =
  | { type: "ack"; rev: number }
  | { type: "start"; run: string; task: TaskRef; cwd: string; agent: string; account: string; model: string | null;
      resume: string | null; brief: string; tokensLeft: number | null; purpose: "turn" }
  | { type: "start"; run: string; purpose: "terminal" | "probe"; /* … */ }
  | Stop                                                         // { type: "stop"; run; why; failure? }
  | { type: "release"; task: TaskRef }                           // the task is over: take its worktrees back
  | { type: "ask"; id: string; name: "look" | "prepare" | "models" | "agents" | "commit"; body: unknown }
  | Answer | Chunk
  | { type: "open"; stream: string; what: "output" | "terminal"; run: string; after?: number }
  | { type: "more"; stream: string; bytes: number }              // room for so much more
  | { type: "close"; stream: string }
  | { type: "input"; run: string; data: string } | { type: "resize"; run: string; cols: number; rows: number };

type Answer = { type: "answer"; id: string; ok?: unknown; error?: { code: string; message: string } };
type Chunk = { type: "chunk"; stream: string; data: string; last?: { error?: string } };

/** Everything about one process the server ordered. A turn, a terminal and a probe are the same kind of thing. */
interface Run {
  kind: "run"; run: string; purpose: "turn" | "terminal" | "probe";
  phase: "accepted" | "begun" | "ended" | "unknown";
  nativeId: string | null; usage: Usage | null; contextTokens: number | null;
  silentForMs: number | null;
  /** Why it is not over although the program has exited. */
  left: string | null;
  notes: string | null;
  ending: { call: string; body: EndTurn } | null;
  outcome: TurnOutcome | null;     // with `endedAgoMs`; `findings` for a probe
}
```

`Tree` is one worktree (task, checkout, path, branch, what keeps it). `Account` is what was last said about one: login,
quotas, credits. `Machine` is the rest: agents, docks, `maxParallel`, disk, and whether it is stopping.

**The run's name** is the random marker that `claim` already stores before anything is started, not the number of the turn.
After a restore the server gives the same number to another turn; it never gives the same marker. Tasks get a random `key`
for the same reason; `TaskRef` is `{id, key}`, and the number only makes names people can read.

**Records, not a log.** The runner has one counter. Whenever something about a run, a worktree, an account or the machine
changes, the *whole* record is stored under the next number. The server stores a record and its number in one transaction
and acknowledges it. After a break the runner sends every record above `have`, each once, as it is now. A day of progress is
then one record, not ten thousand messages, so nothing piles up while the server is gone. Progress is stored at most once a
second; accepted, begun, chosen and ended at once, and they are on disk before anything follows from them.

**Orders** need no numbers. Within a connection they arrive in order or not at all. With the connection they are void: the
runner ignores what an old socket still delivers.

**Requests** (`ask`, `call`) have an id and a time limit, and whoever asked goes on without an answer. All of `ask` can be
repeated without harm. A `call` is done once for its id: the server keeps the receipt, as it does for `Idempotency-Key`
today.

**Streams.** Output and terminals wait for `more`: 256 KB are under way per stream at most, in pieces of 64 KB, and at most
32 streams are open. A piece is sent only while less than 1 MB waits in the socket, so that a record waits behind 1 MB at
most. Files an agent attaches or fetches go the same way. A frame has at most 4 MB, the findings of a probe 2 MB; a brief
above that does not start, with the reason. The server gives `more` as its own reader takes it, so the limit for slow
readers in `stream.ts` holds end to end. The output of a turn is read from the runner's file, from any entry on, as today.
When a terminal's stream opens, it begins with the replay.

**Keys that are typed** belong to the connection they were typed in. Without one the terminal says so and takes none. What
somebody typed ten minutes ago must not arrive now.

**Alive.** The server pings every 20 seconds and closes after one that was not answered. A runner that has heard nothing for
45 seconds closes and connects again, after 1, 2, 4 … 30 seconds with some chance in it. That only decides what is shown as
offline. The machine has to reach the server directly at its HTTPS port; a proxy that is forced on it is not supported at
first.

**Versions.** `protocol` is one number, and both sides must have the same. It changes with the protocol, not with every
release. Two versions side by side would be a layer of compatibility in the most delicate place, and nothing is lost without
it: see "Updating" below.

## 3. What can go wrong

The rules that always hold, and what holds them:

| Rule | How it is held |
|---|---|
| A turn starts at most once | The run's name is a primary key in the runner's database, committed before the process is spawned. The server sends `start` once, in the connection in which it claimed the turn, and never again. |
| One writer per checkout | The server's lock stays until the runner says that no process with the marker is left. The runner itself refuses a second run in a checkout or a session in which one lives; whatever the server believes, it looks at the real processes. |
| No end is lost | An end is on the runner's disk before it is sent, and stays 30 days after the server has it. |
| An end counts once | The server closes a run once, in the transaction that stores the record's number. |
| Nothing is concluded from silence | No timer on the server ends a turn. |
| No decision compares the clocks of two machines | Ages cross the line, not times. The server subtracts them from its own clock. |
| Every wait ends | After 10 minutes people see that the runner is gone, once, not on each task. A person can declare its turns lost. |

**When the server connects them again**, always in this order: the runner sends its records and then `current`. The server
looks at each turn that is open in its database. If the runner knows it, the record has said how it stands. If not, the
runner ends whatever carries the marker, and answers `unknown`. Runs the server does not have open are stopped. Only when
all of this is through does anything new start on that runner.

What `unknown` means depends on one thing. If the runner has not been paired anew since the claim, the order never arrived:
**nothing has happened, and the task goes back to the queue** (`unstarted`, which exists today). It then starts from what
holds now, not from the old order, because somebody may have changed the task. If the runner was paired anew, the turn may
have run, and counts as interrupted.

| What happens | What follows |
|---|---|
| Connection gone for seconds | The agents notice nothing. Calls of agents wait up to 30 seconds and go through. |
| For hours | The agents go on. Silence, time limit, credits and the tokens left at the start are watched by the runner. A chosen end is kept there (section 4). New turns do not start. |
| For days | All turns have ended, with at most 32 MB of output each. Then nothing grows any more. On return the ends are applied in order, dated by their age. |
| Runner restarts or is killed | It ends what carries the markers of its open runs and stores them as interrupted, then it connects. They continue once, or as often as needed if it was stopped on purpose; the rule of today. Agents do not outlive their runner: their output would have no reader. |
| Killed between "accepted" and "begun" | "Begun" is stored right before the spawn. So a run that is only accepted has not started, and the task is queued again. |
| Server restarts or is updated | The agents go on, which is new. Nothing is recovered, only compared. |
| Both restart | The two cases above, one after the other; neither needs the other to be there. |
| Server restored from a copy | `have` is lower than before, so all later records come again: ends, notes and chosen ends of turns the copy knows as open are applied as if nothing had been. Runs the copy has never heard of are stopped, not taken over. If the copy knows their task, that goes to a person, with what the run came to: the machine is further than the server. Answers people gave after the copy are gone, as today. |
| Restored from a copy older than 30 days | Turns the runner has forgotten go to a person. |
| Runner's disk lost | The key was on it, so it cannot connect; a machine has to be paired as its replacement. Its database is empty, so sessions and worktrees are gone too. Open turns go to a person; other tasks go on with empty context and their notes; the next brief says that the machine was replaced and that what was not pushed is gone. |
| Runner's disk set back (snapshot), or two machines with one key | Whoever comes second or was set back has a lower `rev` than the server has seen: refused as `behind`. If both are connected at the same time, the second is refused as `taken` as long as the first answers a ping. Nothing is stopped there; its log and `tjorch runner status` say that it has to be paired anew. A clone that connects before the other has written anything is not recognised at once; from the first record on one of the two is refused. The built-in runner pairs itself anew: the lock on the data directory proves that there is no other. |
| An order comes twice | The second finds the primary key and gets the record as an answer. |
| A person declares the turns of a runner lost | They end as `lost`, and the tasks go to that person. The dialog says that the agents may still be running, and may still push. If the runner comes back, its runs are stopped before anything starts; what they came to is kept as an event and has no effect. |
| Clocks differ, or are set | Ages of a record are measured by the runner's own clock, and never put an end before the start of its turn. More than a minute of difference is shown at the machine. |
| The server cannot store a record | If the database is busy or full, there is no acknowledgement, and it tries again: one place instead of nine today. If the record itself is the problem, the task goes to a person and the record counts as received, or it would block all behind it. |
| The runner's disk is full | It accepts nothing it cannot write down. The end of a running turn is tried until it is stored. |

**When may the server declare a turn dead?** Never by itself. It may when the runner says so, when a paired replacement has
looked for the marker, or when a person says so.

## 4. What an agent's command does without the server

The CLI finds a listener of the runner on `127.0.0.1`, with the routes of today (`/api/v1/turn/…`), so the client stays as
it is. The runner makes the token of the turn, knows it and checks it; it never leaves the machine, and the server no longer
answers agents at its public address. On a single machine it is the same listener, beside the port for people.

| Command | Server reachable | Not reachable, or no answer within 30 seconds |
|---|---|---|
| `done`, `ask`, `wait`, `stuck`, `fresh`, `checkpoint` | checked and stored by the server, as today | the runner checks what it can alone (shape, lengths, notes), stores it, and says "recorded here; the server gets it as soon as it can be reached. End your turn now." |
| `tjorch task new`, `tell`, `link`, `attach`, `fetch` | as today | fails: "the server cannot be reached. Go on with what does not need it, or end the turn." |

The line is this: what may be accepted unseen is what has no answer but "recorded". A child task has a number the agent
wants to wait for; that cannot be made up.

- **Refused later.** The server may refuse a kept end: a circle of waits, an unfinished child, a check nobody provides. Then
  the turn ended without a valid one, for which there is a rule: one more turn, which only chooses anew. Its brief says what
  was chosen and why it was refused.
- **Late, not wrong.** `wait --until` a time that has passed on the way is due at once. Today it would be refused, rightly,
  because the agent could still correct it.
- **The first end counts**, known by the id of its call, not by its text: a `wait` without `--until` gets its deadline on
  the server, so the same command twice does not give the same text.
- **No answer is not a no.** `task new` may have arrived although no answer came. If the agent repeats the same command in
  the same turn, the runner sends it under the same id, and there is one task.
- **A message** a person sent meanwhile sets a kept `done` aside, as today: the agent has not seen it.

## 5. Security

**Pairing.** An operator asks the server for a code (`tjorch runner invite`, or in the web interface). It has 100 random
bits, works once and for ten minutes. On the machine, `tjorch runner pair https://server <code>` makes an Ed25519 key there
and sends only the public half. Before that it shows which agents, directories and users the server will be able to use.
With every connection the runner signs the server's challenge together with the server's address. So there is no secret in
the server's database or in its copies with which somebody could pose as the runner. Without TLS it connects to loopback
only.

**Revoking** (`tjorch runner revoke`) closes the connection and refuses the key. The runner then ends its runs and leaves
the worktrees.

**What a taken-over server can do to the machine, said plainly: nearly everything the agents' OS user can.** It writes the
briefs, and agents run commands without asking. It can type into a terminal, name a probe, read all kept output and files
the agent can read, and stop what runs. What the runner's own `config.toml` keeps from it, because the runner checks it with
every order:

- which programs run as agents, with which arguments, environment and accounts;
- as which OS user, never the runner's own if one is set and `checkUser` agrees;
- in which docks and below which directories (`directories`) an agent starts, and makes worktrees;
- how many at once, how much quota is reserved, and that no credits are spent;
- whether there are `terminals` and `probes` at all;
- that no worktree is removed with something in it that is nowhere else.

The list of directories stops mistakes and says where an agent *starts*. It is no wall: an agent with a shell goes where its
user may. The walls are the OS user, or a container or virtual machine around the runner. A machine that belongs to a server
on the internet should use one. Limits by space are kept by the server, and so are none against it.

This also means: **whoever can log in at the server has a shell at the office.** That holds today, but today the server is
on `127.0.0.1`. A password alone is little for that ([login.md](../login.md)).

**What becomes better.** The operator token is not on the agents' machine any more. An agent that runs as the runner's user
can read the runner's key and lie about turns of this machine, but it cannot answer questions or act as a person.

**What leaves the machine and is stored on the server, copies included:** goals, notes, results, questions with their
evidence and the diffs an agent adds, attachments, titles and results of probes, paths of docks and checkouts, branch names,
names of agents, accounts and users, model names, tokens, quotas, ids of sessions, and the sentence why a turn failed with
up to 4,000 characters of what was printed. **Only passes through, while somebody looks:** output of turns and screens of
terminals. **Never leaves:** logins, environments, arguments, turn tokens, transcripts of the CLIs, files nobody attached.

## 6. What people see

- **One line, not one per task.** "The machine *workshop* has not been connected since 14:02. 2 turns were running, 5 tasks
  wait for it." It stands above the tasks that need somebody. A queued task says it as its reason; a running one says "last
  heard 14:02".
- **Answers count at once.** Questions, messages, snoozes, holds, new tasks and automations live on the server. The answer
  says: "The task goes on when the machine is back."
- **A premise about a repository waits.** `git:commit` cannot be looked at then. Today five failed looks send the question
  back; an unreachable runner is not a failed look, and the answer stays held until there is one.
- **Stop, take over, close** are noted and shown as asked for; they reach the agent with the next connection. Whoever cannot
  wait stops the runner on the machine itself.
- **Hand back** works offline. The next turn starts only when the runner has ended the terminal; that follows from "one run
  per session".
- **Output and terminal** say that they lie on that machine and since when it is gone.
- **Local look.** `tjorch runner status` shows what runs, what the server has not got yet, and why there is no connection.
- **Updating**, in any order. After the first of the two, the runner is refused as `protocol`. Agents go on, ends are kept,
  nothing new starts, and both sides say which one is older. After the second, everything is delivered. An update of the
  runner interrupts its turns unless `tjorch runner stop --when-idle` is used; one of the server interrupts nobody.

## 7. Several runners later

Right in the data model now, because it cannot be repaired later:

- a table `runners`: id, name, public key, pairing, highest `rev`, last `Machine` record, last seen;
- `spaces.runner_id`: docks are directories of one machine, so a space belongs to one runner, and its tasks and automations
  with it;
- `turns.runner_id`, `sessions.runner_id`: a session is continued only where it lies;
- locks, quotas and held accounts under `(runner, name)`: two machines may have the same path, and a login may be broken on
  one only;
- random names for runs and tasks.

Not built: a second runner at the same time (it is refused with a sentence), a runner beside the built-in one, choice of a
machine by load, moving a running task, failover, labels, one account counted over several machines. Nothing in the protocol
stands in the way. Failover will not come by itself: a turn cannot be given to another machine as long as nobody knows that
the first has stopped.

## 8. Building it

Each step can be merged, keeps the single machine working, and changes DESIGN.md with the code. Sizes are estimates in
lines, without what is only moved.

| | Step | Files | New | Gone | Tests |
|---|---|---|---|---|---|
| 1 | Writes stored as given and looked at apart; locks without a look at the disk; `key` of tasks | 9 | 350 | 200 | 250 |
| 2 | `packages/runner`: move what starts programs there (about 2,300 lines), no change in what it does; a test refuses `child_process` and `node-pty` in `core` | 25 | 100 | 50 | 50 |
| 3 | The runner's database, the protocol, the channel in memory, comparing after a connect; turns and worktrees go through it. The simulator of faults comes with this step, not after it | 14 | 1,500 | 700 | 900 |
| 4 | The agents' listener, kept ends, tokens out of the server | 9 | 450 | 200 | 350 |
| 5 | Terminals, probes, output, agents, quotas, docks, `git:commit` through the runner; `agents.register`, `AccountChoice.env` and plugins from docks go | 18 | 800 | 650 | 500 |
| 6 | WebSocket, pairing, keys, `tjorch runner`, settings of server and machine told apart | 12 | 900 | 100 | 600 |
| 7 | What people see: offline, late, lost, replaced; web interface and CLI | 10 | 500 | 50 | 350 |
| 8 | Guides, service file, moving an installation | 8 | 300 | 50 | 100 |

Until step 6 there is only the built-in runner, and it is the only way. After step 5 the single machine has gone the whole
distance, and the socket is one more channel.

**Settings.** There is one `config.toml` per machine. `runner = false` on the server means: none built in. `[agents]`,
`[accounts]`, `defaultAgent`, `dock`, `maxParallel`, `passEnv` belong to the machine with the agents and are refused where
there is no runner, and the other way round.

**Moving an installation.** Copy `tjorch.db`, attachments and plugins to the server, and pair the old machine there as the
replacement of its built-in runner. Its `runner.db` is not empty, so worktrees and sessions go on. Step 3 takes the table
`worktrees` over from `tjorch.db` once.

**Fault tests.** All of them compare with the rules in section 3 after every step, not with an expected course.

- *Simulator* (step 3): engine, runner and channel in one process with a clock of the test and scripted agents. A seed
  decides after every message whether it arrives, the connection breaks before or after it, either side is thrown away and
  built anew from its database, the server gets an older copy, or a person stops, answers or declares lost. At the end the
  network is good, and every task has to come to rest. It grows out of `random.test.ts` and prints the seed.
- *Real processes* (steps 3 and 6): `kill -9` of server or runner at random moments, 100 rounds, with agents that note in
  their checkout when they begin and end. Two at a time in one checkout, or one turn twice, is a failure.
- *Real socket* (step 6): a small proxy that delays, cuts in the middle of a frame, and holds a connection open without
  delivering.
- *Versions, keys*: another protocol number, a cloned and a set-back `runner.db`, a used and an expired code, a revoked key.

**Risks.** Step 3 is large and touches the heart; it cannot be split without having two ways for a while. What was one
synchronous call becomes a message, so tests that look right after a start have to wait. Every state is written twice on a
single machine; that is some hundredths of a second per turn, to be measured with the load test. And the design rests on the
rules for `unknown`: they get the most seeds.

**What gets simpler.** `Engine.recover`, `leftoverMarkers`, `notRecovered`, the marker columns of sessions and automation
runs, `Dispatcher.start` with its cleaning, the tokens in `endWith`, `checkpoint`, `tell`, `createChildTask`, the agent
routes of the public API, the case "other user" in the brief (every agent fetches files by command), and nearly every
`untilStored` around a process. Turns, terminals and probes, today three ways to start, mark, end and recover a program,
become one. An update of the server stops interrupting agents.

## 9. What else was considered

**A tunnel to a full TJorch at the office.** It is the smallest work: a reverse proxy, and nothing changes. But then the
database is at the office. When that machine sleeps or its line is down, nobody can read a question or answer one, webhooks
are lost, and schedules do not run. The tunnel is one more thing to run, with a door inwards. It remains the right choice
for whoever wants to keep all data at home, and works today.

**Polling.** The runner asks every few seconds whether there is work. It is simple, and passes every proxy. But live output
and terminals need a second way, a stop comes late, and thousands of empty requests a day say nothing. It saves none of the
hard parts: once-only starts and kept ends are the same work.

**SSE down and POST up.** It works, and reconnecting is built in. But the two directions are two connections that fail apart
from each other, so "connected" has four states. Keys in a terminal are one request each, and the order between requests has
to be restored. A WebSocket is one connection with one order, and `ws` is a dependency already.

**SSH.** The server logs in at the office and starts agents there. That needs an open port or a tunnel, and gives a server
on the internet a shell as its normal way in. When the connection breaks, the process hangs on it. What makes it safe, a
program at the other end that remembers, is the runner.

**A queue product.** Redis, NATS or a cloud queue deliver at least once and wait for us. But the state would lie in two
places, and one more service would have to be run, secured and backed up. The hard question, whether an agent may still be
alive, is not answered by a queue. It is one server and one runner; two SQLite files are enough.

## 10. The design under attack

What an opponent found in the first draft, and what became of it. The text above is the corrected one.

1. **"Your log of numbered messages grows for days, and after a restore it has a gap."** It was a log. Now they are records
   with one counter.
2. **"You send the start again after a break. The task was changed meanwhile, and the runner may have it already."** Starts
   were repeated. Now they are sent once, and an order that did not arrive takes the turn back.
3. **"With turn numbers as names, a restored server gives number 812 twice, and the runner takes the new turn for the old
   one."** Now the marker is the name, and tasks have a key.
4. **"A cloned disk makes two runners with the same key, and both say the truth."** Hence `rev` in the greeting, and
   `behind`. Pairing anew is the one place where a person vouches for a machine. One gap stays: a disk that is set back
   while the connection was gone, to before a start the server has not heard of. Whoever restores a runner's disk has to
   pair it anew.
5. **"Offline, your agent spends credits, because the server is what stops it."** That guard moved to the runner, and the
   start carries the tokens that are left. A budget shared by several turns can still be exceeded offline, by what those
   turns were each allowed.
6. **"The office is offline for a minute, and answers come back to people as 'changed'."** The premise waits now.
7. **"One record the server cannot digest, and nothing gets through any more."** It counts as received, and its task goes to
   a person.
8. **"You say the runner's config protects the machine."** The first draft did. It limits what is started, not what an agent
   does then. Section 5 says so.
9. **"A plugin on the server registers an agent, and with it any program."** So plugins no longer can.
10. **"What if the lost machine is not lost?"** Then two agents may work on one task for a while, on two machines or on a
    branch at the remote. No protocol prevents that; only not declaring it lost does. So a person decides, and the dialog
    says it.
