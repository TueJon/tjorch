# TJorch on two machines

A design. What is built of it is marked in the table of section 8. The rest is checked against the code of `d3242e8`.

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
  database says with what the runner has, and acts on the difference. The runner stores what has happened in tables of its
  own, and keeps it until the server has stored it.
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
| The marker says as which user a program runs (`newMarker`, `supervise`) | runner: it adds the user from its own settings. The server gives a random name and no more, or it would choose the user | the name |
| Choice of what starts: queue, budgets, locks, account (`dispatcher.ts`, `locks.ts`) | server | nothing |
| Counting running turns, today in the memory of the dispatcher | server, from open turns in the database | the runner's `maxParallel` |
| Reading `writes` when a task or an automation is created, or a task moves (`normalizeWrites`, `isCheckout`) | runner; the server stores the answer | the directory as given; back: the checkout, and whether it is git |
| `PerCheckout.isPlain` looks at the disk for each lock | server, from the stored answer | nothing |
| Worktrees: git commands, and what is written down of each (`checkouts.ts`) | runner: they are records like its runs. The server has a copy, for people and for the brief | prepare and release; back: path, branch, what keeps it |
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
| Free disk space (`gate.ts`, `here.ts`) | both look at their own disk; the server's holds for the turns of all machines | "no turn starts here", with the reason |
| Copies of the database | server. In layout 1 and 3 the runner's tables are in the same file; a runner by itself makes no copies, see "disk lost" | nothing |
| Cleaning up (`keepFilesDays`, a setting of each side) | each side its own files; at a machine with agents only counted from the end of the turn | nothing |
| Plugins that docks offer (`Plugins.offered`) | goes: the docks are on another machine, and must not bring code to the server | nothing |
| Agents that plugins add (`agents.register`), `env` in `AccountChoice` | goes: which programs run is said on the machine where they run | nothing |

**Where writes are read.** A write is stored as it was given, with `git: null` until a runner has looked; then it names the
checkout, and says whether that is git. When a person or a program creates a task through the API and the runner is
connected, the server asks it first, so a wrong directory is refused at once, as today. If the runner is offline, or a
plugin creates the task inside of `once`, which cannot wait, the task is stored, and looked at before it can start: at the
latest then, and otherwise as soon as the runner is there, because a checkout the task keeps while it waits must be known as
one. On one machine a task is not moved to another space before both docks could be looked at; between two machines section 11
says what counts. For a child task the runner looks before it passes the call on.

**A start in three steps.** *Prepare*: the runner opens the docks and makes the worktree, and says where the agent will
stand. *Claim*: the server begins the turn in one transaction if nothing has changed, as today, and only in the connection
in which it was prepared: what follows an answer follows it at once, and a connection that ends takes its questions along.
*Start*: the server renders the brief with the paths it was told, and sends the order. Only the third step has an effect that
cannot be repeated.

**When a task is over** the server says `release`, and the runner writes that down with each worktree of the task before it
removes any. From then on it needs nobody: it looks when the last agent of the task has ended, once an hour, and at its
start, and removes what nothing keeps. It alone knows whether an agent may still be there, also one whose turn was given up
long ago. A `release` may be lost, so the runner names in `hello` the tasks it has worktrees of and does not know to be over,
and the server says it again for each that is, or that it does not know, as after a restored copy. Making and removing the
worktrees of one task never happen at the same time, and an order comes after its answer in the same connection, so none is
removed under an agent that begins.

## 2. The protocol

WebSocket at `/api/v1/runner`, JSON in text frames. The types live in `packages/core/src/protocol.ts`, because the runner
depends on the core and never the other way round; both sides check every frame. If the envelope is not understood, the
connection ends with the reason; if it is only the record inside, that run is dealt with as one that cannot be stored
(section 3), or the same record would end every connection. In memory the same messages go through JSON as well, so nothing
can be shared by mistake.

This is the whole protocol. The code has of it what the steps built so far need (section 8). An order also carries the turn
and its number, the session and the docks: the agent names its turn in every command, and the file of its output is called
after it.

```ts
// The greeting. `challenge`, `refused` and the first fields of `hello` never change, so that any two versions can say what is wrong.
type Challenge = { type: "challenge"; protocol: number; build: string; nonce: string };
type Hello = { type: "hello"; protocol: number; build: string; runner: string; signature: string | null;
               boot: string;   // new with every start of the process
               rev: number;    // the number of its latest record
               boots: [boot: string, from: number][];     // the starts that wrote one, each with its first number:
                                                   // all since the last ack, and 200 before
               tasks: TaskRef[] };                 // those it has worktrees of and does not know to be over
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
      resume: string | null; brief: string; tokensLeft: number | null; purpose: "turn";
      locks: Place[] }                                           // the checkouts it works in: { path, git }
  | { type: "start"; run: string; purpose: "probe"; agent: string; command: string[]; dock: string | null; event: string | null }
  | { type: "start"; run: string; purpose: "terminal"; task: TaskRef; directories: string[]; dock: string; docks: string[];
      agent: string; account: string; model: string | null; resume: string; session: number }
  | Stop                                                         // { type: "stop"; run; why; failure? }
  | { type: "release"; task: TaskRef }                           // the task is over: take its worktrees back
  | { type: "ask"; id: number; name: "look" | "prepare" | "models" | "agents" | "commit" | "output" | "screen"; body: unknown }
  | Answer
  // The screen of a terminal is asked for with "screen"; its pieces and these two carry the number of that question.
  | { type: "more"; id: number; length: number }                 // so much of it was taken
  | { type: "close"; id: number }
  | { type: "input"; run: string; data: string } | { type: "resize"; run: string; size: { cols: number; rows: number } };

type Answer = { type: "answer"; id: number | string; ok?: unknown; error?: { code: string; message: string } };
type Chunk = { type: "chunk"; run: string; data: string };

/** Everything about one process the server ordered. A turn, a terminal and a probe are the same kind of thing. */
interface Run {
  kind: "run"; run: string;        // whose it is the server knows by the name: a runner cannot say it of one it never heard of
  task: TaskRef | null;            // null for a probe, and for a name the runner had never heard of
  phase: "accepted" | "begun" | "ended" | "unknown" | "forgotten";
  nativeId: string | null; usage: Usage | null; contextTokens: number | null;
  silentForMs: number | null;
  /** Why it is not over although the program has exited. */
  left: string | null;
  notes: { call: string; text: string } | null;
  ending: { call: string; body: EndTurn } | null;
  outcome: RunOutcome | null;      // `refused: { lasting: boolean }` if the order was not taken; `findings` for a probe
}
```

`Tree` is one worktree: task, checkout, path, branch, the commit it began from, how far it is, whether its task is over, and
what keeps it then. `Account` is what was last said about one: its quotas and credits, each with its own age; that a login
was refused is told by the end of the turn it was refused to. `Machine` is the rest: places, agents, docks, disk, the
directory of the worktrees. A runner that is being stopped says `null` for its places and is sent nothing; one with 0 runs
no agents, but still looks for automations and opens terminals. One whose battery is nearly empty or whose disk is nearly full
says 0 as well, and which of the two it is (`short`).

**Who is let in.** The server looks in this order, and says the first thing that is wrong. If it does not know the id, or the
signature does not fit, it says `unknown` and nothing else, so nobody learns which runners there are. Then `revoked`, `protocol`,
`taken`, `behind`. What it said to a runner whose key was right is shown to people at that machine until it is let in; what it
said to anybody else is only in its log. The runner signs the nonce, its own id and the address it has dialled
(host and port). The server accepts any address it is configured for, because a proxy in front may pass on another one; an
address of somebody else's server is not among them, so a signature given there is of no use here.

`ageMs` is the age of what the record tells: for a run that has ended, of its end. The runner stores its own times and turns
them into ages when it sends.

**The run's name** is random and given by `claim`, not the number of the turn. After a restore the server gives the same
number to another turn; it never gives the same name. What today is one marker, `<random>@<user>`, comes apart: the
runner stores the user from its own settings with the name, and puts both into the environment of the process, with its
own id. A name has letters, digits, dots, dashes and underscores only: with an `@` in it the server would choose the
user after all. If it is asked about a name it does not have, it looks under all its users. Tasks get a random `key` for
the same reason; `TaskRef` is `{id, key}`, and the number only makes names people can read. If `task-57` is taken by
another key, the next free name is used.

**Records, not a log.** The runner has one counter. Whenever something about a run, a worktree, an account or the
machine changes, the *whole* record is stored under the next number. The server stores a record, its number and the boot
of the runner that wrote it in one transaction, and acknowledges it. After every connect the runner sends all records
above `have`, and those of all runs that are open at the server or alive here, whatever their number, each once and as
it is now. One that cannot be sent holds up those behind it, so the server never has a later record without the earlier
ones; at most 50 wait for their acknowledgement. A day of progress is then one record, not ten thousand messages, so nothing piles up while the server is
gone. The boot that wrote a record is often not the one that sends it: a runner may have been restarted before the
server heard of it. The server reads it off the list in `hello`; what has a higher number than that list was written
since, by the boot that is connected. Progress is stored at most every two seconds; accepted, begun, chosen and ended at
once, and they are on disk before anything follows from them. 30 days after the server has the end of a run its content
goes; its name stays for ever, some hundred bytes.

**Orders** need no numbers. Within a connection they arrive in order or not at all. With the connection they are void: the
runner ignores what an old socket still delivers.

**Requests** (`ask`, `call`) have an id. An `ask` ends with its answer or with the connection; how long the work behind it
may take is known where it is done, so the runner has the limits, and the ping finds a machine that is gone. A `call` has 30
seconds, and whoever asked goes on without an answer. All of `ask` can be repeated without harm. `output` names a turn by its
number, and the runner makes a path of nothing but a whole number. A `call` is done once for its id: the server keeps the receipt, as it does for `Idempotency-Key` today.

**Large things go in pages.** The output of a turn is read with `ask`: entries after a number, 256 KB at most, and if there
are none yet the runner waits up to 20 seconds for some. Whoever reads slowly asks later, so nothing piles up anywhere.
Files an agent attaches or fetches go through its call in pieces of 256 KB, each answered. Only the screen of a terminal is
a stream: it begins with the replay, goes in pieces of 64 KB, and stops when 256 KB have not been taken. As each of these
pieces waits for its answer, a record never has more than some hundred KB per reader before it. A frame has at most 4 MB,
the findings of a probe and a brief 2 MB; a turn whose brief is longer does not start, with the reason. A single entry of
an output that is longer than a million characters is handed on with its beginning only, and says so.

**Keys that are typed** belong to the connection they were typed in. Without one the terminal says so and takes none. What
somebody typed ten minutes ago must not arrive now.

**Alive.** Both sides ping every 20 seconds, and close when they have heard nothing for a minute: that is enough for the
longest frame on a slow line, behind which an answer has to wait. The runner connects again after a quarter of a second,
then after twice as long each time, up to 30 seconds. There is no chance in it: a server has a handful of runners, and what
the simulator does stays the same for a seed. That only decides what is shown as offline. The machine has to reach the server directly at its HTTPS port; a proxy that is forced on it is not supported at
first.

**Versions.** `protocol` is one number, and both sides must have the same. It changes with the protocol, not with every
release. Two versions side by side would be a layer of compatibility in the most delicate place, and nothing is lost without
it: see "Updating" below.

## 3. What can go wrong

The rules that always hold, and what holds them:

| Rule | How it is held |
|---|---|
| A turn starts at most once | The run's name is a primary key in the runner's tables and never deleted. It is committed as `accepted` in the same step in which the order is read, before anything is waited for, and as `begun` before the process is spawned. `unknown` is stored under the name as well, and blocks a start that comes later. The server sends `start` once, in the connection in which it claimed the turn, and never again. |
| One writer per checkout | The server's lock stays until the runner says that no process with the marker is left. The runner itself refuses a second turn in a checkout where one lives (`locks` in the order), and a second run in a session. It keeps both with the run, so what an earlier start could not end blocks them too. Probes and the terminal of a person may stand in a checkout, as today. |
| No end is lost | An end is on the runner's disk before it is sent, and stays 30 days after the server has it. |
| An end counts once | The server closes a run once, in the transaction that stores the record's number. The record carries the ending and the latest note of the agent, each with the id of its call, also when the server has taken them already. The server applies each id once, and notes only while the turn is open. So a restored server gets them again, and an older note replaces no newer one. |
| Nothing is concluded from silence | No timer on the server ends a turn. |
| No decision compares the clocks of two machines | Ages cross the line, not times. The server subtracts them from its own clock. |
| Every wait ends | After 10 minutes people see that the runner is gone, once, not on each task; for a laptop see section 13. A person can declare its turns lost. |

**After every connect**, always in this order: the runner sends its records and then `current`. The server looks at each
turn that is open in its database. If the runner knows it, the record has said how it stands. If not, the runner ends
whatever carries the name, stores `unknown` under it, and says so. Runs that are alive and not open at the server are
stopped. It says of each finished task that it is over, unless the runner has confirmed that. Only when all of this is
through, and those runs have ended, does anything new start on that runner.

**After every start of the runner** nothing begins on its machine before it could look at what is running there, for every
user of its agents. If the processes cannot be listed, it tries again after 250 ms, then ever later up to 10 seconds, and
refuses every order until then: a second agent might stand where an old one still works. A user as whom nothing can be run,
but who has no process either, holds up nothing.

**What `unknown` means** depends on the `boot`. If the runner is still the very process for which the turn was claimed, the
order never arrived: nothing has happened, and the task goes back to the queue (`unstarted`, which exists today). It then
starts from what holds now, not from the old order. If it is another process, its disk may have been set back in between,
and nobody knows; then the turn goes to a person. That is rarely more than was needed: connection and runner have to fail
within the moment between order and record. On a single machine a kill in that moment is enough.

**A start the runner refuses** has the outcome `refused`. For a passing reason (all places taken, disk, a run still in the
checkout) the task goes back to the queue, and nothing is tried on that runner before its next `Machine` record. It
writes one as soon as the reason may have passed, and at each start: the refusal may reach the server only after a kill. For
a lasting one (no such agent, directory not allowed) it goes to a person. A turn that was never begun does not count for a
budget, and the next one does not take it for the turn before.

| What happens | What follows |
|---|---|
| Connection gone for seconds | The agents notice nothing. Calls of agents wait up to 30 seconds and go through. |
| For hours | The agents go on. Silence, time limit, credits and the tokens left at the start are watched by the runner. A chosen end is kept there (section 4). New turns do not start. |
| For days | All turns have ended, with at most 32 MB of output each. Then nothing grows any more. On return the ends are applied in order, dated by their age. |
| Runner restarts or is killed | It ends every process that carries its own id, also one it knows no run for, as after a restored copy. It stores its open runs as interrupted, then it connects. They continue once, or as often as needed if it was stopped on purpose; the rule of today. A runner that is stopped on purpose first says that it has no places left. Then it ends its agents and waits, within the time it was given, until the server has all their ends; what is missing is said after the next start. Agents do not outlive their runner: their output would have no reader. |
| Killed between "accepted" and "begun" | "Begun" is stored right before the spawn. At its start the runner ends a run that is only accepted as `unstarted`, and the task is queued again. |
| Server restarts or is updated | The agents go on, which is new. Nothing is recovered, only compared. |
| Both restart | The two cases above, one after the other; neither needs the other to be there. |
| Server restored from a copy | `have` is lower than before, so all later records come again: ends, notes and chosen ends of turns the copy knows as open are applied as if nothing had been. Runs the copy has never heard of are stopped, not taken over. If the copy knows their task, by number and key, that goes to a person, with what the run came to: the machine is further than the server. That needs a runner with a database of its own. On a single machine its records are as old as the copy: it ends what still carries its id, and the tasks go on from where the copy has them. Answers people gave after the copy are gone, as today. A chosen end that names a task younger than itself (`wait --for-task 57`, and there is a new 57 by now) is refused, and the agent chooses anew. A runner that was revoked after the copy was made is let in again, like a person who was removed. A copy carries the time it was made; the first start with it says so and names all runners, so that this is done once more. |
| Restored from a copy older than 30 days | The runner still knows the name and answers `forgotten`; the turn goes to a person. So does the task of a run the copy has never heard of, unless its agent never ran. |
| Runner's disk lost | The key was on it, so it cannot connect; a machine has to be paired as its replacement (`tjorch runner invite --replaces <runner>`). That takes the place of the old one in all it had: its spaces, its accounts, its name. Its key is no longer good, all sessions stored there end, `have` goes back to nothing, and so does what was known of its quotas and worktrees. **Open turns go to the person who has invited it.** Other tasks go on with an empty context and their notes; the next brief says that the machine was replaced and that what was not pushed is gone. |
| Runner's disk set back (snapshot), or two machines with one key | The server knows which boot wrote the last record it has. A runner is let in only if its own list has the same boot at that number, and its latest record is not older, or it is refused as `behind`: two clones may both have written a record 2, but not in the same boot. A runner whose disk nobody has touched is always let in. If both are connected at the same time, the second is refused as `taken` as long as the first answers a ping; the same boot replaces its own old connection at once. Nothing is stopped on the refused machine; its log and `tjorch runner status` say that it has to be paired anew. The code for that names it, like in the row above, and it is treated in the same way. |
| An order comes twice | The second finds the primary key and gets the record as an answer. |
| A person declares the turns of a runner lost | They end as `lost`, and the tasks go to that person, or to those of the space if it is not one of them. That is refused while the runner is connected. The dialog says that the agents may still be running, and may still push. That is `tjorch runner lost`. If the runner comes back, its records of living runs come first, whatever their number, and these are stopped before anything starts; what they came to is kept as an event and has no effect. |
| Clocks differ, or are set | Ages of a record are measured by the runner's own clock, and never put an end before the start of its turn. A runner says its time when it connects, and more than a minute of difference is shown at the machine. |
| The server cannot store a record | If the database is busy or full, there is no acknowledgement, and it tries again: one place instead of nine today. If the record itself is the problem, it counts as received, or it would block all behind it, and it is not the end of the matter: an end that cannot be stored, even after the task was looked at for values nobody can read, closes the turn as failed, in a transaction that writes nothing else, and the task goes to a person. |
| A person stops a turn that had already ended while nobody could know | The age of the end says so. If the agent had chosen `done`, `wait`, `ask` or `stuck`, that counts, and the person is told that the stop came too late. If there was nothing but to go on, the task is stopped. Closing the task and taking the session over win over an end, as today. |
| The runner cannot write: its disk is full, its database busy | It accepts nothing it cannot write down. If it cannot store an order it was given, it closes the connection and compares anew: the server hears that the run is unknown to the very process it was meant for. If it cannot store that an agent begins, it starts none, and refuses the order for a passing reason. The end of a running turn is tried until it is stored. |
| A budget is used up | The server sees it in the records and sends a stop. As a runner sends the records of its living runs after every connect, a stop that was lost with the connection is given again. |
| An account spends credits nobody has allowed | The runner ends its turns on that account by itself, also without a connection or with a full disk: it goes by what they have said since they began, not by what is stored. |

**When may the server declare a turn dead?** Never by itself. It may when the runner says so, when the machine was replaced,
or when a person says so.

**Proof.** `node docs/design/runner-model.mjs` goes through *all* orders of these events, with one task, two turns, up to
two breaks and one kill beside each other fault, in less than a minute. It shows that the rules hold, and that without each
single one of ten of them something breaks, with the shortest way to it. The simulator grew out of it (section 8). That one
runs the real code of both sides, and adds what the model leaves out: refused starts, processes that do not die or cannot be
listed, several runners, a lost and a cloned disk, copies of any age, and worktrees with something in them that is nowhere
else; at its end none is left that nothing keeps, and both sides say the same of each. Its agents say how their turns end,
save notes, create child tasks and write to other tasks, over connections that break before or after each of it.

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
- **The first end counts**, known by the id of its call, not by its text.
- **No answer is not a no.** `task new` may have arrived although no answer came. If the agent repeats the same command in
  the same turn, the runner sends it under the same id, and there is one task.
- **A message** a person sent meanwhile sets a kept `done` aside, as today: the agent has not seen it.

What building it decided:

- **What was kept goes with the record of the run**, and is no call any more. So it has one way to the server, survives the
  end of the runner, and comes before the end of the turn, because it is in the same record.
- **A call waits while records of its own run are on the way**, and for nothing else. Otherwise notes kept during a break
  could arrive after newer ones and replace them.
- **Endings and notes of a turn go one after the other**, other commands beside them. Two at once would leave open which was
  first.
- **Notes that come with an ending are sent with it**, in one call. They are saved also if the server then refuses the
  ending, because they stay true; not if the ending is wrong in itself, because the agent repeats the whole command.
- **After 30 seconds without a connection a command fails at once** instead of waiting 30 seconds more, and an ending is kept
  at once. The same when the agent has gone: nobody waits any more.
- **What could not be written down is not "recorded".** With a full disk the agent hears the error and can say it again. If the
  server has taken it, the agent hears that, and the runner writes it with whatever it writes next. It is lost only if the
  runner is killed before that and the server is then brought back from an older copy.
- **Where a child task may write is looked at here**, before it is created. If the look fails, there is no task: the agent
  can name another directory, and a task without a place could only fail later.
- **Files cross in pieces of 256 KB**, so that nothing else waits behind one. After a break a file begins again from its start:
  at most 25 MB, and there is nothing to remember on either side. The runner holds one file in memory while it crosses.
- **What the server has answered it notes under the id of the call**, in the same transaction, and answers the same again.

What building step 6 decided:

- **A plugin adds no agents and gives no environment to an account, and docks bring no plugins.** What runs on a machine is
  written in the settings of that machine and nowhere else; otherwise a plugin of the server would decide which programs run
  there. A plugin still chooses the account of a turn, by its name.
- **What is on a machine is one record, `machine`:** the agents with their adapter, model and accounts, the docks, the first dock,
  the places. The server keeps the last one of each runner and answers from it, so that tasks can be written while the machine is
  away; what it cannot know of a machine that was never connected it says in words. The runner looks every minute and sends the
  record again when something changed; a request that names an agent or a dock asks for it at once (`ask machine`) and takes the
  last known one when no answer comes. A dock that has gone within that minute is found when the turn starts, which fails with
  that reason. A list of docks that cannot be read is no empty list: the last one holds.
- **The first space is made when the first runner has said which dock is the first**, not when the server starts.
- **An agent is checked against the machine of the space it is for.** A task that moves to a space on another machine keeps its
  agent; if there is none of that name, its next turn does not start, says so, and a person gives it another.
- **What a person has to type to log an agent in crosses the line, with the directory of the account in it**
  (`CODEX_HOME=… codex login`), because people read it at the server. The rest of an account's environment and the arguments of
  an agent stay on the machine.
- **When a program is asked how much of an account is used is decided by the server, whether it may be asked now by the runner.**
  Only the server knows what is unknown, because a person can say there that a quota is no longer true; only the runner knows for
  certain that no turn runs on the account at this moment. As long as it cannot look for what an earlier start has left behind,
  it does not know it either and refuses. One question at a time is open for each runner, so that a machine that
  does not answer holds up no other.
- **The limits of accounts (turns side by side, the reserve, the credits that are kept) and the agent of tasks that name none
  are in the record of the machine** (since step 7), because its settings are where they are written. The server keeps to them
  when it chooses an account, for each machine on its own: an account of the same name on two machines is two logins.
- **The output of a turn is kept and asked for by the number of the turn, not by its run.** The runner reduces its record of a run
  after 30 days, output may be kept for longer, and what was printed before there were runs stays readable. The file begins
  anew with every turn: a server that was brought back from a copy gives a number a second time.
- **An answer says where in the file it ended**, and whoever reads on gives that back, so that a long output is not read from its
  beginning for every page. The runner keeps nothing about its readers.
- **What the disk did not take can still be read while the turn runs and for a minute after**: the last 100 entries.
- **Whoever asks for output while the runner is away is told so at once.** A stream that had begun stays open and goes on when the
  runner is back.
- **A run belongs to whoever keeps its book.** The dispatcher keeps that of the turns, the automations that of the probes; each
  names its open runs when a runner connects, and takes the records of its own. A run nobody names is stopped, as before.
- **A probe takes no place of an agent and works in no checkout**, so a machine whose places are all taken still looks. It starts
  only where agents could: on a runner that is connected, has ended all strays and is not being stopped.
- **A probe that was cut off happens once more, wherever it was cut off**, and has failed after that. One whose order was lost or
  refused for now has not begun, and that does not count. Asked for by a person it does not happen again by itself, since that
  person is there; while the runner is away it is refused at once.
- **What a probe has found is sent within its record**, at most 2 MB of it, and the runner drops it as soon as the server has it.
  The marker of a probe, and the looking for processes a dead server has left, went from the server with this.
- **A terminal runs where its session lies**, on the runner of the session and not on that of the space, which may have
  changed since. It takes no place of an agent and locks no checkout for itself: its task holds what it holds while it is taken
  over. A runner refuses it, like a turn, while anything else of the same session is alive there.
- **The hand-back waits for nothing.** It is stored with the order to end the terminal, and the task says that it waits for that
  end, and for which process if one does not go. Before, the hand-back itself was refused then, and could not be done at all
  while the machine was away.
- **A restart of the server ends no terminal any more**, only one of the runner does, because the screen belongs to its
  process. The take-over outlasts both, and whoever connects next gets a new terminal in the same session.
- **The server sees a screen once, however many people look.** It shows it to each of them and keeps no copy: when it looks
  itself, it gets the end of what was printed, and the others go on where they are. Who may type is decided by the server alone.
- **Keys are sent only for a screen that is seen.** When the line is lost, everybody who looked is let go with a word that says so
  (code 4503) and comes again by itself; what was typed in between is not kept, and what comes from the old connection after that
  goes nowhere, although the terminal is the same.
- **A terminal the server does not know is ended as a stray**, as after the server was brought back from a copy. For the person it
  is as if the runner had stopped.
- **What follows from an event is logged when it goes wrong.** The order to end a terminal follows from the event of the hand-back;
  if it fails, the next connect makes up for it, since the end is among what the server says then.

## 5. Security

**Pairing.** An operator asks the server for a code (`tjorch runner invite`, or in the web interface). It has 100 random
bits, works once and for ten minutes; the server keeps only its hash. With so many bits nobody guesses one in that time, so
there is no limit on tries. On the machine, `tjorch runner pair https://server <code>` makes an Ed25519 key there
and sends only the public half. Before that it shows which agents, directories and users the server will be able to use.
With every connection the runner signs the server's challenge together with the server's address. So there is no secret in
the server's database or in its copies with which somebody could pose as the runner. Without TLS it connects to loopback
only.

What pairing makes of a machine follows from the id in its tables:

- The server does not know it, and it has never worked: a new runner. The first one of a server that has none built in
  takes the place that is kept for it, with the spaces that were made before.
- The server knows it, whether it was built in, was revoked, or has a new address: if its records go on from what the
  server has, the new key replaces the old one, and nothing else changes. If they do not, it begins anew, as after a lost
  disk, and the invitation has to name it (`--replaces`). For the id of a runner is no secret, everybody who may look at the
  server sees it: whoever has a code for one more machine could take the place of another with it, with its name, its spaces
  and its tasks. Which start of it wrote its last record, only the server and that machine know.
- The server does not know it, but it has records: it has worked for another server. That is refused, or its open runs
  would be stopped as unknown ones.
- It is connected at this moment, or it is the runner built into this very server: refused.

**Revoking** (`tjorch runner revoke`) closes the connection and refuses the key. The turns that are open there end as
`lost` in the same step, and their tasks go to a person. Whoever waits for an answer from there, or looks at a terminal,
hears at once that it is away. The runner ends its runs as soon as it is told, now or when it next asks to be let in,
and leaves the worktrees. The server forgets its places, quotas and accounts, and keeps the list of its worktrees,
because they are still there. The built-in one cannot be revoked: whoever does not want it sets `runner = false`.

**What a taken-over server can do to the machine, said plainly: nearly everything the agents' OS user can.** It writes the
briefs, and agents run commands without asking. It can type into a terminal, name a probe, read all kept output and files
the agent can read, and stop what runs. What the runner's own `config.toml` keeps from it, because the runner checks it with
every order:

- which programs run as agents, with which arguments, environment and accounts;
- as which OS user: the runner's own, or the one that is set there;
- in which docks and below which directories (`directories`) an agent starts, and makes worktrees;
- how many at once, and that no credits are spent;
- whether there are `terminals` and `probes` at all; both are on unless its settings say otherwise;
- that no worktree is removed with something in it that is nowhere else.

What the settings forbid is refused for good, with a sentence that names the setting, and the task goes to a person. In the
place of an agent or an account that is not there no other one is taken: with the login a program finds by itself, the
turn would run on somebody's subscription that nobody has chosen. A plugin may choose any account of the settings, also one
that the agent does not list.

**Directories.** One rule holds for everything an order names: it leads into a directory of the list, of a dock of the machine,
or into a worktree that was made here. What counts is where a path really leads, past links and `..`, and the repository a
directory belongs to has to lie inside as well, because the agent gets a worktree of all of it. The default is `["/"]`,
which leaves out nothing; an empty list leaves the docks. The list stops mistakes and says where an agent *starts*. It is
no wall: an agent with a shell goes where its user may, and only another OS user, a container or a virtual machine changes that.

**Git reads the configuration of the repository it works in**, and an agent can write that. So git runs as the user of the agent
that works there. The one time it runs as the user of the runner, to find a commit by its name, it may not fetch anything: in a
partial clone it would, with a program that the configuration names.

**Where the runner does not check, and why.** The `reserve` of an account is kept by the server, which knows it from the
machine's record: a person may say that an account works again before its quota starts anew, and the runner could not tell
that word from one of the server. Limits by space are the server's too. So neither holds against a server that was taken
over. A session (`resume`) may be any: the runner's records of ended runs are thinned out in time, and are gone with a lost
disk, while the sessions are still there, so asking for a record would stop honest tasks; and an agent with a shell can read
the sessions of its user anyway. But neither a session nor a model may begin with a dash: it would be an option of the
agent's program, and so arguments the server has chosen.

**Budgets of tokens** come along with the order of a turn, as what is left of the smallest one above the task
(`tokensLeft`). The runner ends the turn when it is used up, so a budget holds as well while the server is away. The
server goes on checking by itself, because several turns can use the same budget. If a person has let the budget count anew
in the meantime, the task goes on by itself in the same session.

Whoever can log in at the server can therefore use the agents, and with them the machine. **The login of people** at a
server on the internet belongs to a login service with a second factor, through a plugin for OpenID Connect; the core gets
no second factor of its own. If `login` names a plugin, no password is taken any more, which holds today: there is exactly
one way to log in. The way back in, when the service is gone or set up wrongly, is on the host: the operator token always
works (`tjorch open`), and `login = "password"` with a restart and `tjorch person invite` brings passwords back. Terminals
and probes work over the internet as they do on one machine; only operators set probes, as today.

**What a machine that was taken over can do to the others: nothing.** What it says counts for what is on it: its own turns, its own
accounts and worktrees, and the terminals that were opened there. If it names a task that has moved to another machine since, that
is kept as an event, and the task goes on where it is now. An answer nobody can read fails one question and nothing else.

**What becomes better.** The operator token is not on the agents' machine any more. An agent that runs as the runner's user
can read the runner's key and lie about turns of this machine, but it cannot answer questions or act as a person.

**What leaves the machine and is stored on the server, copies included:** goals, notes, results, questions with their
evidence and the diffs an agent adds, attachments, titles and results of probes, paths of docks and checkouts, branch names,
names of agents, accounts and users, model names, tokens, quotas, ids of sessions, and the sentence why a turn failed with
up to 4,000 characters of what was printed. **Only passes through, while somebody looks:** output of turns and screens of
terminals. **Never leaves:** logins, environments, arguments, turn tokens, transcripts of the CLIs, files nobody attached.

## 6. What people see

- **One line, not one per task.** "The machine "workshop" is not connected. 2 turns were running, 5 tasks wait for it." It
  stands above the tasks that need somebody, with the time it was last heard of, for everybody whose spaces are on that
  machine; the numbers count what they see. A queued task says it as its reason after one minute, so that a connection that
  comes back at once changes nothing on it; a running one says when the machine was last heard of.
- **When it is missed.** After ten minutes, and after a start of the server ten minutes from then, because it cannot know
  before who is coming. Once it was said it stays said over a restart. A machine that is refused is missed as well, and the line says why.
  One that was revoked, or that no space is on, is missed by nobody.
- **What needs the machine itself** is refused as `away` (409) and says since when: a look at a directory, output, a
  terminal, the models of an agent. It is not `busy`, which clients try again by themselves for some seconds.
- **Answers count at once.** Questions, messages, snoozes, holds, new tasks and automations live on the server. The answer
  says: "The task goes on when the machine is back."
- **A premise about a repository waits.** `git:commit` cannot be looked at then. Five failed looks send the question back;
  an unreachable runner is not a failed look, and the answer stays held until there is one.
- **Stop, take over, close** are noted and shown as asked for; they reach the agent with the next connection. Whoever cannot
  wait stops the runner on the machine itself.
- **Hand back** works offline. The next turn starts only when the runner has ended the terminal; that follows from "one run
  per session".
- **Output and terminal** say that they lie on that machine and since when it is gone.
- **Local look.** `tjorch runner status` shows what runs, what the server has not got yet, and why there is no connection.
  It reads the database of the runner and needs neither the server nor the runner itself, so it also tells what was cut off
  on a machine whose runner no longer runs. `tjorch runner stop` leaves its wish there, with the start it is meant for:
  there is no second door to a runner besides its connection to the server. The runner looks for one every second and
  leaves there that it knows; only then does the command say that this machine takes nothing more.
- **Updating**, in any order. After the first of the two, the runner is refused as `protocol`. Agents go on, ends are kept,
  nothing new starts, and both sides say which one is older. After the second, everything is delivered. An update of the
  runner interrupts its turns unless `tjorch runner stop --when-idle` is used; one of a server without a built-in runner
  interrupts nobody. On a single machine an update interrupts, as today: server and runner are one process there.

## 7. Several runners later

Right in the data model now, because it cannot be repaired later:

- a table `runners`: id, name, highest `rev` and the boot that wrote it, last `Machine` record, last seen, the
  public key (none for one that was only ever built in), and when it was paired, revoked and replaced. The built-in one has a random id as well, or two
  installations would have the same;
- `spaces.runner_id`: docks are directories of one machine, so a space belongs to one runner, and its tasks and automations
  with it;
- `turns.runner_id`, `sessions.runner_id`: a session is continued only where it lies;
- locks, quotas and held accounts under `(runner, name)`: two machines may have the same path, and a login may be broken on
  one only;
- random names for runs, a random key for tasks.

Several runners are allowed from the start, one for each space; section 14 has the reasons. Not built: choice of a machine
by load, moving a running task, failover, labels, one account counted over several machines. Failover will not come by
itself: a turn cannot be given to another machine as long as nobody knows that the first has stopped.

## 8. Building it

Each step can be merged, keeps the single machine working, and changes DESIGN.md with the code. Sizes are estimates in
lines, without what is only moved.

| | Step | Files | New | Gone | Tests |
|---|---|---|---|---|---|
| 1 | Writes stored as given and looked at apart; locks without a look at the disk (built) | 9 | 350 | 200 | 250 |
| 2 | `packages/runner`: move what starts programs there (about 2,300 lines), no change in what it does; a test refuses `child_process` and `node-pty` in `core`, except where the database is copied. The PTY stayed in the server until step 6 (built) | 25 | 100 | 50 | 50 |
| 3 | Turns through records: the runner's tables, names, `key` of tasks, boots, the channel in memory that passes JSON, comparing after a connect, refused starts, places per runner; `locks` in the order. The simulator, grown out of the model, comes with it (built) | 12 | 1,050 | 500 | 750 |
| 4 | Worktrees through the runner: prepare, release (built) | 6 | 350 | 150 | 250 |
| 5 | The agents' listener, kept ends, ids of calls, tokens out of the server (built) | 9 | 450 | 200 | 400 |
| 6 | Terminals, probes with their markers, output, agents, quotas, docks, `git:commit` through the runner, listed per runner; `agents.register`, `AccountChoice.env` and plugins from docks go (built) | 17 | 800 | 650 | 500 |
| 7 | WebSocket, pairing, keys, several connections, `tjorch runner`, settings of server and machine told apart; the runner checks each order against its settings; declaring lost, which the engine can do since step 3, for people (built) | 14 | 1,150 | 100 | 850 |
| 8 | What people see: offline, away, late; the runner of a space; web interface and CLI (built) | 10 | 600 | 50 | 400 |
| 9 | Setup (section 12): `setup`, `--json`, services for systemd and launchd, the image, `tjorch login`, `check` over both machines, sleep and battery; `docs/setup.md`, whose commands a test runs (built) | 15 | 1,000 | 50 | 600 |
| 10 | Changing the layout (section 11): export, import, moving a space to another runner (built) | 8 | 450 | 0 | 450 |
| 11 | Storage, memory and numbers (sections 15 and 16); it needs none of the others and can come first (built) | 11 | 800 | 100 | 500 |
| 12 | The other guides, SECURITY.md, the tests on a Mac (built, but for the run on a Mac: section 13) | 8 | 250 | 50 | 50 |

Together about 7,350 new lines, 2,100 that go, and 5,050 lines of tests. The first draft, without setup, layouts and
storage, had 4,900, 2,000 and 3,100.

Up to step 6 there is only the built-in runner. The single machine has gone the whole distance by then, and the socket of
step 7 is one more channel. Since step 7 layout 2 can be used by hand; what people see of it comes with step 8.

**Settings.** There is one `config.toml` per machine. `runner = false` on the server means: none built in. `[agents]`,
`[accounts]`, `defaultAgent`, `dock`, `maxParallel`, `passEnv`, `directories`, `terminals` and `probes` belong to the machine with
the agents and are refused where there is no runner, and the other way round. The limits of its accounts, its default agent and
whether it runs probes are in the machine's record, because the server chooses by them, and refuses a probe before it is stored.

**A machine without a server** (`tjorch runner`) has in its data directory `config.toml`, `runner.db`, the output of its runs
and the lock that keeps a second runner out. `runner.db` holds, beside the tables both kinds of runner have, one row that says who
it is: its id, its private key, and the server that has let it in. The id is made with the first pairing and stays; every
pairing makes a new key, so a copy of the directory from before is not let in. A directory with a `tjorch.db` in it is refused: two sets of
records for one set of worktrees could not tell what the other one has left. A server refuses the directory of a runner as well.

**A server without a machine** has no space yet, because a space begins in a dock. The first machine that connects brings
the first dock, and everybody who comes from then on gets a space of their own. It also takes the place that a built-in runner would
have had, so that what stands for "here" in the database has a machine behind it from the start.

**One database on a single machine.** The runner's tables are written through a handle it is given. The built-in one gets
that of `tjorch.db`, a runner by itself opens its own `runner.db`; the code, the messages and the comparing are the same. So
one copy covers both, and they are never restored apart. **An installation of
today** is layout 1. From there it changes its layout like any other (section 11). Nothing is taken over from other programs
of this kind.

**Fault tests.** All of them compare with the rules in section 3 after every step, not with an expected course.

- *Simulator* (`packages/runner/test/simulator.ts`, from step 3): engine, runner and channel in one process with a clock of the test and scripted agents. A seed
  decides after every message whether it arrives, the connection breaks before or after it, either side is thrown away and
  built anew from its database, the server gets an older copy, or a person stops, answers, declares lost or takes a space to the
  other machine. At the end the
  network is good, and every task has to come to rest. What a runner is asked it mostly answers within seconds, also while the
  clock leaps; if every answer waited for a step, hardly an agent would start in between. It grows out of `runner-model.mjs`, which has the events and the
  rules, and `random.test.ts`, which has the engine, and prints the seed: `TJORCH_SEEDS=1-350` runs others than the few of
  every day, `TJORCH_STEPS` makes them longer. The cases of the model and of the table above stand by name in
  `faults.test.ts`.
- *Real processes* (`kill.test.ts`, steps 3 and 7): `kill -9` of server or runner at random moments, with agents that note
  in their checkout when they begin and end; a few rounds every day, 100 with `TJORCH_ROUNDS=100`. Two at a time in one checkout, or one turn twice, is a failure.
- *A bad line* (step 7): the same processes and agents, with a small proxy between server and runner that delays, brings what it
  gets in other pieces, cuts in the middle of a frame, and holds a connection open without delivering.
- *Layouts* (steps 9 and 10): each of the changes in section 11 there and back, with tasks that wait, that have questions,
  and that hold work nobody pushed; a kill between export and import. Setup in a container without a terminal, only by
  `--json` (`image.test.ts`; it builds the image, so it runs only where `TJORCH_DOCKER=1` is set, as in CI).
- *Versions, keys*: another protocol number, a cloned and a set-back `runner.db`, a used and an expired code, a revoked key.

**Risks.** Step 3 touches the heart. What was one synchronous call becomes a message, so tests that look right after a start
have to wait. And the design rests on the rules for `unknown`: they get the most seeds.

**What it costs.** Every state is written twice on a single machine. The load test ran in pairs, the server of before step 3
and the one of today at the same time on the same machine, so that whatever else the machine did met both. Until an agent
starts, half of all orders took, before and today: 237 and 242 ms on a server with little to do; 218 to 269 and 234 to 293 ms
in three rounds with 8 agents that print without a pause and 12 clients; the same within what the rounds differ by under the
full load, where the server's process has no time left. Two things had to be right for that. The use of tokens is written down
every two seconds, not every second, because it is written twice. And the channel in memory hands over all that is there at
once: with one message per round of the event loop an order waited behind what all other agents had to say, up to seconds.

**What gets simpler.** `Engine.recover`, `leftoverMarkers`, `notRecovered`, the marker columns of sessions and automation
runs, `Dispatcher.start` with its cleaning, the tokens in `endWith`, `checkpoint`, `tell`, `createChildTask`, the agent
routes of the public API, the case "other user" in the brief (every agent fetches files by command), and nearly every
`untilStored` around a process. Turns, terminals and probes, today three ways to start, mark, end and recover a program,
become one. Where the runner is on its own, an update of the server stops interrupting agents.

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
alive, is not answered by a queue. For one server and a few runners SQLite is enough.

## 10. The design under attack

What an opponent found, and what became of it. The text above is the corrected one. First my own attack:

1. **"Your log of numbered messages grows for days, and after a restore it has a gap."** It was a log. Now they are records
   with one counter.
2. **"You send the start again after a break. The task was changed meanwhile, and the runner may have it already."** Starts
   were repeated. Now they are sent once, and an order that did not arrive takes the turn back.
3. **"With turn numbers as names, a restored server gives number 812 twice, and the runner takes the new turn for the old
   one."** Now the name is random, and tasks have a key.
4. **"A cloned disk makes two runners with the same key, and both say the truth."** Hence the boots in the greeting, and
   `behind`. Pairing anew is the one place where a person vouches for a machine.
5. **"Offline, your agent spends credits, because the server is what stops it."** That guard moved to the runner, and the
   start carries the tokens that are left. A budget shared by several turns can still be exceeded offline, by what those
   turns were each allowed.
6. **"The office is offline for a minute, and answers come back to people as 'changed'."** The premise waits now.
7. **"One record the server cannot digest, and nothing gets through any more."** It counts as received, and an end closes
   its turn as failed.
8. **"You say the runner's config protects the machine."** The first draft did. It limits what is started, not what an agent
   does then. Section 5 says so.
9. **"A plugin on the server registers an agent, and with it any program."** So plugins no longer can.
10. **"What if the lost machine is not lost?"** Then two agents may work on one task for a while, on two machines or on a
    branch at the remote. No protocol prevents that; only not declaring it lost does. So a person decides, and the dialog
    says it.

Then an independent review, with an exhaustive model that has become `runner-model.mjs`. The most important of what it
found:

- *"`unknown` proves nothing."* An order may arrive and be stored after its connection is gone; a disk may be set back; a
  name may be forgotten after 30 days. Now it is stored at once, names stay, and only the same boot may say that nothing has
  happened.
- *"A number does not recognise a clone."* Now the boot that wrote it does.
- *"A record that was acknowledged is never sent again, although it is needed."* Now all that is open or alive is sent after
  every connect.
- *"The server chooses the OS user, through the marker."* Now it gives a name only.
- *"A restore loses the ends the server had already taken."* The runner keeps them all.
- *"The runner cannot refuse a second turn in a checkout, because it is not told which."* The order says it.

## 11. Where the runner lives

There are three layouts, and one more that follows from them. They are one program with the same settings; what differs is
where `tjorch serve` runs and where a runner does.

| | Layout | For whom |
|---|---|---|
| 1 | All on one machine, a laptop too. The default: no question, no pairing | One person who works at this machine |
| 2 | Server on a host, runner on a laptop or workstation | The repositories and logins stay at home, and questions reach everybody everywhere |
| 3 | Server on a host with the runner built in | The host has the repositories and logins, and nothing depends on a laptop |
| 4 | Server on a host with several runners, the built-in one can be among them | Spaces that belong to different machines |

What works when a machine is off or cannot be reached:

| | Read and answer questions | Schedules, webhooks, plugins | Running turns | New turns |
|---|---|---|---|---|
| 1: the machine is off | no | no; missed runs are made up for within `catchUpMinutes` | interrupted, continue by themselves | no |
| 2: the runner's machine is off | **yes** | **yes**; what they start waits | interrupted or asleep, continue | wait for the machine |
| 2: the host is off | no | no | **go on**, their ends are kept | no |
| 3: the host is off | no | no | interrupted, continue | no |
| 3: your laptop is off | **yes** | **yes** | **go on** | **yes** |
| 4: one runner is off | **yes** | **yes** | those of the other runners go on | in the spaces of the other runners |

**Agents run as the user of the runner**, in every layout, and can reach whatever that user can; in layout 1 and 3 that
includes the operator token and the database. `--agents-user <name>` gives them one of their own
([separate-user.md](../separate-user.md)).

**A schedule with a probe** needs the runner. If it is away, the run stays due and is made up for within `catchUpMinutes`.
After that it is recorded as missed because the machine was away, which is no failure of the automation and is not reported
as one.

### Changing the layout

Two operations are enough, and each works in both directions.

- **The server moves** (1 to 2, 1 to 3, and back). `tjorch server export <file>` waits for the running turns, stops, and
  writes one file: a copy of the database without what the runner has written down, attachments, plugins with their data, the key
  for push, and the server's settings. What belongs to the machine stays: the runner's records, now in `runner.db`, output,
  worktrees, docks, logins, and the settings about agents, which are the `config.toml` of a runner from then on. Everything of the
  server is set aside in `moved/`, and `tjorch serve` refuses the directory as *moved*: two servers that both know the same
  tasks would both give orders. `tjorch server import <file>` puts it in place on the other machine. If the server knows the runner
  that is there, its records and settings are taken in and it becomes the built-in one; what was in the way is set aside in
  `before-import-<time>/`. A file that is damaged, of a newer version or not made by an export is refused before anything
  changes, and either command, cut off by a crash, is finished by typing it again.

  `tjorch server export --undo` takes everything back as long as this machine works for no other server. Whether the other one has
  been started nobody here can know, so the command says that it has to be ended for good. Once this machine has been paired
  with it, the new server knows more than the old one, and only its export leads back.
- **A space moves to another runner** (1 to 3, 2 to 3 and back) with `tjorch space update <id> --runner <runner>`. The command first
  says what that means, and changes nothing before a yes, `--yes` or typed: where each checkout will be over there, what cannot be
  found there, and what stays behind because it is not committed or not pushed. Tasks, notes, questions, messages and automations go
  along. Sessions do not: every task begins with an empty context and its notes, and the brief says that it is on another machine,
  on which branch it was, and what was not pushed.

  It is refused while a turn runs, a session is taken over or a terminal is open, and if the other machine lacks a dock of the
  space or its agent; `--entry`, `--with`, `--on-request` and `--agent` name others in the same command. Docks are matched by their ids,
  and a checkout is looked for at the same place relative to its dock. One that is not there refuses nothing: the task goes along, and
  is set aside to a person when it would start, as with any directory that is gone.

  Only the machine it goes to has to be connected. The one it leaves may be broken or gone, and that is when a move is needed
  most: then the command says that nobody can know what lies there. If a turn was running on it, `tjorch runner lost` ends that first.
  Its agent may still be at work there while the task goes on at the new place. So may one that was started after a copy from which
  the server has been brought back. Each works in the files of its own machine, the server takes nothing from the old one, and
  it is stopped as soon as its machine connects.

  Nothing is deleted on the old machine by this. A worktree there stays until its task is finished, and after that as long as it has something that
  is nowhere else. Finished tasks go along as well, without a look at their directories, so that one can be opened again.
  `tjorch task move` into a space on another machine follows the same rules for the one task.

A runner is known by the identity in its tables, whether it is built in or not. So the way back needs no pairing: when a
server is imported on the machine that has the runner, the database knows it already, and it becomes the built-in one.
Worktrees, sessions and output are where they were.

| From, to | What is done | What stays behind |
|---|---|---|
| 1 to 2 | export on the laptop, import on the host, pair the laptop | nothing |
| 2 to 1 | export on the host, import on the laptop | nothing |
| 1 to 3 | as 1 to 2, then move the spaces to the host's runner and revoke the laptop | sessions, and work that is not pushed |
| 3 to 1, 3 to 2 | pair the laptop, move the spaces to it, then as 2 to 1, or stop there | the same |

## 12. Setting it up

**`tjorch serve` in a fresh install is layout 1.** It asks nothing, as today.

**On a host** `tjorch setup --url https://tjorch.example.com` asks one question: *"Do agents also work on this machine?
[y/N]"*. It writes `config.toml`, names what is wrong, and prints what comes next. With `--service` it also installs the
service, starts it and waits until `/health` is ready. Without `--service` it starts nothing: a server that nobody restarts
would be gone with the terminal or the next boot, and nobody would know why, so `tjorch serve` stands in `next` instead.
Without agents on it, the host needs neither Python nor a login of an agent CLI. In a container it is the same command, typed
in the container that runs, with `--json` where nobody sits there (section 15). TLS is the work of the proxy in front, as today.

Nothing is written before it is known that the server would start with it. Otherwise a `--agents here` without any agent would
leave a file behind that refuses the other answer.

**A `config.toml` that is there belongs to its owner.** `setup` adds an address to `publicUrls`, because that is one line,
and comments and everything else stay as they are. In the same way `--agents here` turns the runner of a server on that had none,
and adds the agents it finds if none are named. Whatever would change more is refused, with the setting that says otherwise.
If the server runs already, the command that starts it anew is in `next`: `setup` cuts off no turn.

**On the machine with the agents** `tjorch runner pair <url> <code>` shows the server's address, its operator, and which
agents, docks and users it will be able to use, and asks one question: *"Let this server start agents here? [y/N]"*. If the
data directory there has tasks of its own, it refuses and names `tjorch server export`.

**The server shows the finished command**, at the end of `tjorch setup`, in the web interface as long as it has no runner,
and with `tjorch runner invite`: address and code are in it, a button makes a new code, and beside it stands until when it
is good. When the runner has connected, the page goes on by itself. The page asks for a code when the
operator first sees it, and keeps that one until the button is pressed. It draws itself every few seconds, and a code each time would
be hundreds that all let a machine in.

**Without questions.** Each question has a flag. Without a terminal nothing is ever asked: what is missing is refused and
named.

| Command | Decides | Exit code |
|---|---|---|
| `tjorch setup [--url <address>] [--agents here\|elsewhere] [--agents-user <name>] [--service] [--json]` | layout 1, 2, 3 | 0 it is set up, 1 it failed, 2 a decision is missing |
| `tjorch runner invite [--name <name>] [--replaces <runner>] [--json]` | | the same |
| `tjorch runner pair <url> <code> [--name <name>] [--service] [--yes] [--json]` | the runner | the same |
| `tjorch check [--json]` | nothing; says whether all of it works, from address and login to a runner that is connected | the same |
| `tjorch server export <file> [--when-idle <minutes>] [--json]`, `export --undo`, `import <file>` | where the server is (section 11) | the same |
| `tjorch space update <id> --runner <runner> [--yes]` | on which machine a space is (section 11) | 0 it is there, 1 it is not |

`--json` prints one object and nothing else, with the same shape everywhere:

```json
{ "ok": false,
  "layout": "server",
  "done": ["wrote /home/jo/.tjorch/config.toml"],
  "missing": [{ "flag": "--agents", "values": ["here", "elsewhere"], "question": "Do agents also work on this machine?" }],
  "problems": [{ "about": "agent claude", "text": "not logged in", "fix": "claude", "needsPerson": true }],
  "notes": [],
  "next": [{ "on": "the machine with the agents", "run": "tjorch runner pair https://tjorch.example.com 7Q4M-…",
             "until": "2027-01-04T10:12:00Z", "why": "`tjorch runner invite` prints a new code" }] }
```

`ok` says whether the command has done what it is for. Problems can be there all the same: a server starts without an agent
that is not logged in. The ones that keep it from starting have `stops`. For `tjorch check`, which is for nothing but problems,
one is enough for `ok: false`. `notes` are no problems, but good to know.

`needsPerson` marks what an agent must not or cannot do: log in to a provider, set the first password. Every command can be
repeated: what is already so stays and is not in `done`. None of them works inside a turn of TJorch, like `tjorch serve`
today: an agent that works for TJorch does not rebuild it. An agent somebody has started by hand may.

**The CLI at a server without agents.** A path typed there is not one of theirs. So `tjorch task new` does not send the
directory it is typed in, as it does with the agents beside it; the task writes in the directory of its space. With `--writes` the
directory over there is named, with its whole path.

**The CLI at the runner.** Beside the server the CLI acts with the operator token. In layout 2 there is none on the
laptop, on purpose. `tjorch login <url>` gets a token of its own for the person, confirmed in the browser and listed there
to be ended. Pairing does not do that by itself, because an agent of the same OS user can use that token as well.

- The command makes the token and sends its hash, and the server answers with a code of eight letters and digits, good for ten
  minutes and for one login. So neither the code nor the answer is worth anything to somebody else, and the code is typed, not clicked: a
  link that lets in whoever sent it would be easy to send. The codes are in memory; after a restart one asks again.
- The login ends with the one of the browser at the latest. Otherwise somebody who had a browser for a minute could keep their way in
  beyond it. For the same reason a command line lets in no other.
- `tjorch login` is refused in the data directory of a server, where the operator token is, and inside a turn.

`tjorch task new` in a repository sends which runner this directory belongs to, and is refused if the space works on another
machine, instead of writing at the same path there. `--runner` says that the directories are on another one. `tjorch space new` does
not take the machine it is typed on: that would pass over the default the operator has set, without a word.

**One page, `docs/setup.md`**, for people and for agents. A test types its commands as they stand, in that order, on machines
that begin empty, and compares what they print with the page. Two texts, one in the code and one in the guide, cannot drift apart
like that, and `-u` writes a changed one into the page. A second test looks for the quoted problems in the code. The page
has this table, then for each layout the commands and what they print, then changing the layout, then what may go wrong by the texts
of `problems`:

| If | then | Commands |
|---|---|---|
| you work alone at one machine and answer there | 1 | `tjorch serve` |
| you want to answer from everywhere, and the repositories are on your laptop or a machine at home | 2 | host: `tjorch setup --url <address> --agents elsewhere --service` · laptop: `tjorch runner pair <address> <code> --service` |
| you have a host that is always on and may hold repositories and logins | 3 | host: `tjorch setup --url <address> --agents here --service` |
| spaces belong to different machines | 4 | 2 or 3, then on each further machine: `tjorch runner pair <address> <code> --name <name> --service` |
| you do not know | 1 | it can be changed later without losing a task |

## 13. A laptop as the runner

**Lid closed or asleep during a turn.** Agent and runner stop in the same moment and go on in the same moment. The time
between counts neither as silence nor as running time, which holds today. The agent's connection to its provider is gone.
Most CLIs try again; if one gives up, that is trouble at the provider, and the turn is continued after 1, 5 and 15 minutes.
The server sees the runner go and says "away since 18:02". It concludes nothing.

**Waking up, another network.** The runner notices that its clock has jumped, or that nobody has answered for a minute,
drops the socket and connects again at once. It does not matter from which network, as the connection goes outwards and the
key says who it is. In a network that first wants a login on a web page, TLS fails and it tries every 30 seconds.

**Away is normal.** A runner on a machine with a battery says so. When it goes, there is no entry above the tasks and no
event for a chat app; only what waits for it says so. A turn that is still open after 24 hours becomes an entry all the
same, because every wait ends. If the server does not let the machine in, that is no lid that was closed, and it is missed like any other.

**Sleep by itself.** While a turn runs and the machine has mains power, the runner keeps it from falling asleep for lack of
input (`systemd-inhibit --what=idle`, `caffeinate -i`): from the start of the turn until at most a minute after the last
one, and never longer than the runner itself lives. It does not fight a closed lid, and nothing is held on battery. Where
the program is missing or not let to do it, as in a container, nothing is held and nothing fails. A desktop whose own timer
does not ask systemd has to be told by its user.

**Battery.** On battery everything goes on. Below 20 percent the runner says that it has no places, and that the battery is
why. So no turn starts, a waiting task names the reason, and running turns go on, as do quotas, automations and terminals:
they cost little, and a refusal would have stopped them too. An order that is already on its way is still carried out; the
last fifth of a battery lasts longer than that.

**Somebody works there too.** A person has the same checkouts open. Spaces of a laptop should therefore give their tasks
worktrees; `docs/setup.md` says so at layout 1 and 2.

**As a service.** `--service` writes and starts it, `tjorch service status|remove` shows and removes it. It is always a
service of the user, never of the system, and has the `PATH` of the shell it was installed from, because services read no
profile. Set up again from a shell with another `PATH`, the file is written anew, and the command that starts the service
anew is named and not run: it would cut off turns. A file of that name that tjorch has not written stays as it is, and so
does the service of another data directory; there is one server and one runner for each user, as there is one `~/.tjorch`.

| | Linux | macOS | Windows |
|---|---|---|---|
| Service | systemd user unit | LaunchAgent in `~/Library/LaunchAgents`, `KeepAlive` | none |
| Runs without a login | after `loginctl enable-linger`, which `setup` names and does not do | no; a LaunchDaemon would not reach logins in the keychain | no |
| Mind | | background programs are not let into Desktop, Documents and Downloads without a question: checkouts lie elsewhere | |
| State | supported | supported once the tests have passed with System Integrity Protection | WSL 2 only |

**macOS**: the tests passed on a Mac for the first time on 26 December 2026 (on GitHub, macOS 26 on arm64; the workflow `Mac` repeats it). What section 3 rests
on is still open: that the marker is found in the environment of *every* process an agent starts. Without `/proc` that is
asked of `ps`. On that Mac it showed the environment of all that were tried, also of `/bin/sh`, `/bin/sleep` and a shell in a
session of its own, but the Macs of GitHub run with System Integrity Protection switched off. The sources of macOS say that the
kernel withholds the environment of protected programs (`cs_restricted`), as those that come with the system seem to be, and
that may hold only while the protection is on. A shell command that has moved to a session of its own would then not be found,
while a `node` started by it is. Only when the tests of `ps.test.ts` and `runner.test.ts` have passed on a Mac with the protection
is macOS called supported. If they do not, such processes have to be found by group and parent, and the limits of that go into
the guide. This is not built in advance, because nobody could say whether it works.

**Windows** itself is not supported: there is no search for markers, no `sudo`, no process group and no POSIX shell. In WSL
2 the runner is a Linux program, if repositories, docks and agent logins lie inside of it and systemd is switched on there.
Windows ends WSL when nothing of the user is open in it, also with a service running, so it counts as a machine that is
often away. It is not tested. Using the web interface from Windows needs nothing of that.

## 14. Several runners from the start?

The first draft refused a second runner. The change of layout speaks against that: whoever moves spaces from one machine to
another needs both at once. Refusing it would need a second way to replace a runner in one go.

What has to be right, for "built-in and external" and for several alike, because the built-in one is only a runner with
another channel:

- a space names exactly one runner, and everything with a path in it is read with that name: docks, checkouts, locks,
  worktrees;
- places are counted per runner, and a full or absent runner is passed over in the queue instead of ending the look at it;
- agents, accounts, quotas and held logins are listed per runner; `claude` on two machines is two entries;
- comparing after a connect, versions, pairing and revoking concern one runner and stop none of the others;
- a new person's own space gets the default runner, and so does every space that names none; it is the first one until an
  operator says otherwise (`tjorch runner default`);
- in lists and at each task the machine is named as soon as there are two, and not before.

| | New lines | Tests |
|---|---|---|
| Refuse a second one | 20 | 20 |
| and replace a runner in one go, which changing the layout then needs | 250 | 150 |
| **Allow several**: places per runner, choice in the space, lists per runner, the default | 450 | 300 |

So allowing it is not cheaper: about 180 lines and 130 lines of tests more, as an estimate. It saves the special way of
replacing, and a second change of the same places later. **Recommendation: allow it from the start, one runner per space.**
Most of it is in steps 3 and 6, where every place is touched anyway. `runner_id` could be filled in by a later migration as
long as there is one; with this choice it comes with step 3.

It stays unbuilt, and should: choosing a machine by load, one space on two machines, a task that wanders by itself when a
runner is away. Each of them needs to know that the first machine has stopped, and that is what nobody can know.

## 15. The server in a small container

In layout 2 the server starts no program for a task. Its load is SQLite and streams, and a small host with other services
beside it is enough.

**The image** (`contrib/Dockerfile`) has Node.js, the server, the CLI and the web interface. It has no git, no Python, no
`node-pty`, no compiler and no agent CLI. `packages/runner` is in it, because the server loads it for the connection to the
others; it starts nothing there: `runner = false` stands in the configuration a new volume begins with, and `--agents here` is
refused because of that line. Data is in one volume.

`node-pty` is optional everywhere, not only there. It is the one part that has to be compiled, and only sessions in a terminal
need it. Where it is missing the machine says so with everything else it can do, so nobody is offered one, and `tjorch check`
says what helps.

`contrib/compose.yaml` is an example that holds the limit and everything around it.

- It builds the checkout it lies in, in two stages. What is built in the first never gets into the second but for the finished
  packages and what they need.
- It uses the network of the host. The server listens on `127.0.0.1`, and like this that is the machine's: the settings
  are those of a server without a container, `tjorch open` prints the right link, and a proxy finds it. A port of its
  own would need another address to listen on and another name to be reached by, and Docker opens published ports past
  the firewall.
- `restart: unless-stopped`, because it has to come back after an end for lack of memory and after a restart of the
  machine. So `docker compose stop` stops it, and `tjorch stop` restarts it.

**What it needs**, measured in that container with a hard limit of 1 GB, without swap. "Own" is memory that cannot be
given back; the kernel uses the rest for files and gives it back. The database is that of the load test, a year of work
in 255 MB.

| One after the other, all of it going on | Own memory, highest |
|---|---|
| Started | 105 MB |
| A turn writes 30 MB of output | 145 MB |
| 20 people read that output, half of them slowly, with 20 event streams, while ten clients ask for lists, search, usage and storage without a pause | 309 MB |
| Twelve attachments of 25 MB arrive at once; all are stored after 6 s | 306 MB |
| They are read again while a copy of the database is made | 329 MB |
| A while later | 253 MB |

Half of the lists were answered within 24 ms and 95 percent within 74 ms, none failed, and the kernel had to end
nothing. With an empty database the server starts with 37 MB, and twelve attachments at once take it to 103 MB.

Before this step the same twelve attachments took 810 MB, and 945 MB beside the readers, because each was held in memory
several times as base64 in JSON. **Now they are written to the disk as they arrive**, and read from it like that, which
leaves some hundred KB for each. An earlier measurement with a database of 1.5 GB (90,000 full turns) and one with half
a million short turns gave about the same numbers for everything else: memory follows what is asked for at once, not
what is stored. Terminals that pass through add at most 256 KB for each reader.

**The limit is 1 GB**, in one place: `TJORCH_MEMORY` in the `.env` beside the compose file. If it is empty or there is
no such file, it is 1 GB as well, so nobody can forget it. Node.js sees it and takes about half of it for its heap, so
there is no second number to change with it.

**A limit that is forgotten makes itself heard.**

- `/health` and the metrics have the used memory and the limit: `"memory": {"usedMb": 160, "limitMb": 1024}`, without what
  the kernel holds of files. The tightest limit of all groups above the process counts. Where there is none it says null.
- Above 80 percent for five minutes there is the event `server.memory_high` and a line in the app for operators, with the
  setting to change; below 70 percent it goes. `ready` stays true: a restart by a monitor would not help.
- At the limit the kernel ends the server, and it is started again. In layout 2 no agent notices, and what had been
  acknowledged is stored. The container's first process is a small script, `packages/cli/bin/ended-for-memory`. When the server
  was ended with SIGKILL and `memory.events` counts an `oom_kill`, it leaves a note in the data directory. With systemd
  it is the `ExecStopPost`, which gets the same from `$EXIT_STATUS`: `$SERVICE_RESULT` does not say `oom-kill` for a
  service with `OOMPolicy=continue`, which it needs because of the agents. If the heap was full before the limit was
  reached, Node.js ends by itself and leaves a report. At the next start the server says in the log, in the app for a
  day and as the event `server.memory_exceeded`: "The server was ended at 2026-12-23 14:02 UTC because it needed more
  than its 1024 MB of memory. Raise TJORCH_MEMORY in .env and run `docker compose up -d`."

Both were tried for real with small limits, in the container and under systemd: a process beside the server that takes too
much is the one that ends, and the server stays; and a server that is ended itself is back at once and says so.

Where agents run beside the server (layouts 1 and 3), the limit is for all of them together, and the kernel ends what an
agent has started first, as today.

## 16. Storage

Goals, results, diffs and attachments of all spaces are on the server, and nothing of that disappears by itself. So
everybody has to see how much it is, and nothing may fill the disk.

**What grows, on the server.** Measured with the engine and ordinary text (goal 1.2 KB, notes 1.5 KB, every third turn a
question with a diff of 8 KB):

| | Size | For 50 turns a day, in a year |
|---|---|---|
| A turn with its events | about 6 KB | 110 MB |
| A question with its diff | about 24 KB | 130 MB |
| A task, with its text in the search | about 12 KB | 22 MB |
| All of it, on average for a turn | 14 KB | 260 MB |
| A copy of the database, compressed | about a third | 100 MB each |
| Attachments | as they are, 25 MB each at most | the only thing that can become large quickly |

**At the runner**: the output of a turn, up to 32 MB; its record, some KB for 30 days; and worktrees, which are the largest
by far. They go when their task is over and nothing in them is nowhere else.

**As built:**

- **Stored once.** An attachment is kept under the SHA-256 of its content, and equal files are one file. It goes with the
  last attachment that names it, `keepFilesDays` after the end of its task. The evidence of a question, its
  diffs above all, is with the question only; the ending of the turn that asked it does not repeat it. Notes are there
  twice, because these are two things: the latest with the task, which the next turn begins with, and the older ones with
  the events, which go after `keepEventsDays`.
- **A limit for the whole**, `maxStorageGb = 20`: database, attachments and copies together. The disk has its own rule,
  `minFreeGb`, which stays: with less than that no turn starts. A machine with agents has it for its own disk, with the
  output of its turns and the worktrees on it.
- **At 80 percent** one warning, in the app, by push to operators and as the event `server.storage_high`, which a plugin
  for chat delivers like any other. The next comes only after it was below 75. If the disk has less room than the server
  may still take, the same shares of the disk count: on a small disk a limit of 20 GB alone would warn too late.
- **At 95 percent** new attachments are refused: "The storage of this server is nearly full (19.1 of 20 GB), so it takes no
  new files. An operator can make room or raise maxStorageGb." Everything else goes on, ends of turns above all.
- **Never anything of an open task.** `keepEventsDays` counts from the end of the task, as `keepFilesDays` does.
- **Copies**: compressed with gzip, seven daily and four weekly. So there is always one from within the 30 days for which a
  runner keeps its records, and usually one from before a mistake that was noticed late. Together they take at most a
  quarter of `maxStorageGb`: the oldest go first, the latest always stays. While one is made it needs one and a half times
  the room of the database; if that is not there, none is made, and it is reported. They are on the same disk;
  `docs/operation.md` says how to take them elsewhere.
- **Numbers.** `GET /metrics` in the format of Prometheus: bytes for each kind, limit, free disk, memory and its limit,
  age of the last copy, running turns, unfinished tasks by state, runners that are connected or not. It needs a token of
  its own, `metricsToken`; without one there is no such route. `/health` is public and gets only the memory.
  `docs/operation.md` has rules for alerts.
- **One page for operators**, "Storage", and `tjorch storage` with the same: what the database, attachments, copies and, for
  each runner, output and worktrees take; the same by space; the twenty largest tasks; growth in the last 30 days, and when
  the limit is reached if it goes on like that. Beside it stands what would make room, with the setting. Nothing is deleted
  from there. It is measured in a process of its own, at most every ten minutes, because it reads the whole database. The
  other machines are asked meanwhile, and count their files themselves; one that is not connected, or has not answered after
  90 seconds, is shown without numbers.

What is deleted makes the file of the database no smaller, but its room is used again; the page shows both numbers.
