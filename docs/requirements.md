# Requirements and the tests that cover them

Every rule of the core has a test that fails without it. This list maps the rules to the tests, and
says for each requirement that came out of running an earlier system whether it applies here.

Test files, all under `packages/`:

| Short | File |
|---|---|
| life | `core/test/engine.lifecycle.test.ts` |
| waits | `core/test/engine.waits.test.ts` |
| sess | `core/test/engine.sessions.test.ts` |
| betw | `core/test/engine.between.test.ts` |
| run | `core/test/runner.test.ts` |
| adapt | `core/test/adapters.test.ts` |
| disp | `core/test/dispatcher.test.ts` |
| chk | `core/test/checks.test.ts` |
| auto | `core/test/automation.test.ts` |
| api | `server/test/api.test.ts` |
| term | `server/test/terminal.test.ts` |
| dock | `plugin-agentdock/test/agentdock.test.ts` |
| e2e | `cli/test/e2e.test.ts` |
| slice | `cli/test/slice.test.ts` |

## Rules of the first slice

| Rule | Test |
|---|---|
| `checkpoint` saves the handover and does not end the turn | life › checkpoint (3 tests) |
| A decision is structured data: question, done, effect, risk, options with one recommended, rule, group, revision | waits › stores the question as structured data; refuses options without exactly one recommended |
| One command answers one or many, with a result per item: answered, already answered, changed | waits › answers many in one command; betw › answers the rest of a batch; api › answers many decisions in one call |
| A plain message never answers a decision | waits › is never answered by a plain message or a resume |
| Wait kind `check`: polled by the server, evidence stored, woken when true | chk › polls once per condition and interval; waits › wakes every task hanging on the check |
| A plugin can signal a check | chk › polls at once when the plugin signals a change |
| At the deadline: "check again", never "succeeded" | waits › wakes at the deadline saying "check again" |
| Every wait says what it hangs on, since when, and which tasks hang on it | waits › says in one sentence what each wait hangs on |
| Messages have an id and a delivery state | waits › have an id and a delivery state |
| A message can be cancelled before delivery | waits › can be cancelled before delivery, not after; betw › puts a task back to waiting |
| A message is never lost when a turn ends with done | waits › are never lost when a turn ends with done; betw › message crossed with its hand-back |
| Sessions: adapter, native id, workspace, owner, last use, context size | sess › records adapter, native id, workspace, owner |
| Fresh by default; resume under 30 minutes and 60,000 tokens; both configurable | sess › starts fresh by default and resumes; after 30 minutes; at 60,000 tokens; takes both limits from the configuration |
| Budgets in turns and tokens, including tasks created from the task | sess › counts the turns and tokens of tasks created from the task |
| Used up means the person decides | sess › hands a task to a person when its turns are used up; is refilled only by a person |
| `urgent` | sess › starts urgent tasks first; disp › starts urgent tasks first |
| Limits per agent account and per workspace | disp › limits parallel turns per agent account; runs one turn per workspace; allows more turns per workspace |
| Quota with a reset time, server restart and stop from outside resume by themselves once | sess › failures that are not the task's fault (8 tests); run › tells a kill from outside from a stop and a timeout; fails the turn with the reset time |
| Everything else goes to the person | sess › leave everything else to a person; life › hands a failed turn to a person |
| Leftover agent processes are found by pid and start time and ended at start, before recovery | run › records the agent's process; disp › ends agents left by a crashed server; slice › server killed in the middle |
| Workspace provider `directory`, optional git worktree per task | disp › give each task its own git worktree; refuses a worktree outside a git repository; does not take a directory for a task's worktree |
| `packages/plugin-agentdock` using the `dock` command | dock (6 tests) |
| Headless turns and terminals both go through `command` | disp › send headless turns through the provider's command; dock › runs a task in a dock through the real server |
| Adapters: start, resume, entries (text, tool, patch, error, usage) | adapt › claude adapter; codex adapter |
| Native session id stored at once | run › stores the native session id at once |
| Honest usage per turn; Codex: the difference of the running total | adapt › stores the difference to the thread's last total; sess › records a turn without a usage report as unknown |
| The generic adapter stays | adapt › generic adapter; e2e |
| Terminal commands `claude --resume <id>`, `codex resume --no-daemon <id>` | adapt › opens the session for a person (2 tests) |
| Take over after this turn, or now | sess › takes over after the turn; takes over now; term › stops the running turn on take-over now |
| The terminal survives lost connections, with replay on reconnect | term › survives a lost connection and replays the screen |
| One controlling client | term › has one controlling client |
| Closing the window never lets the agent continue | term › never lets the agent continue; sess › lets nothing but a hand-back continue the agent |
| Hand back with a note, which goes into the next brief | sess › hands back with a note; term › ends the terminal on hand-back |
| Automation probe: exit 0 quiet, exit 10 finding, anything else an error after two in a row | auto › probes (4 tests) |
| Purpose, scope that may run alone | auto › are edited on the revision; tell their tasks what they may do without asking |
| Questions per month; a used-up budget groups into one per day; never answers or hides | auto › questions of an automation (2 tests) |
| Run history with outcome and cost | auto › keep a history with outcome and cost |
| API v1, request keys on every write | api › refuses every write without a request key; applies a repeated request once |
| One event stream with a cursor | api › serves one event log with a cursor |
| Output stream per turn | api › streams the output of a turn; run › shows a watcher an entry only once it can be read |
| WebSocket for the terminal | term (all) |
| Types in one package the client uses too | the server, the CLI and the tests compile against `@tjorch/client` |
| CLI for all of it | e2e; slice |
| The brief is a delta; core instructions at most 2 KB | sess › brief (4 tests); betw › briefs an answer again |
| The slice end to end, with a fake agent, also with a killed server | slice (2 tests) |

## The 73 requirements from the earlier server

"n/a" means the thing the requirement guards does not exist in tjorch; the reason is given.

### Process and runner
| # | Requirement | Covered by, or why it does not apply |
|---|---|---|
| 1 | Own process group; stop kills the group | run › stops on request: SIGTERM to the whole process group |
| 2 | SIGKILL to the group once more when the process closes | run › kills what the agent left running when the agent itself exits |
| 3 | SIGTERM, then SIGKILL after a grace period | run › stops on request (the grace period is asserted) |
| 4 | Brief on stdin, never in argv | run › passes the brief on stdin, never in the arguments. The generic adapter's `{prompt}` is the documented exception a configuration can choose |
| 5 | A failed write to the child's stdin does not crash the server | run › survives an agent that dies without reading its stdin |
| 6 | A spawn that throws is a failed turn | run › turns a spawn that throws into a failed turn |
| 7 | `close` and `error` settle once | run › turns a program that cannot be started into a failed turn; life › settles a turn once |
| 8 | Kept stderr is capped | Partly: tool output is shortened to 8,000 characters per entry (adapt); plain output lines are kept whole. Not tested |
| 9 | Killed by a signal differs from operator stop and timeout | run › tells a kill from outside from a stop and a timeout |
| 10 | Silence does not stop a turn | Holds by construction: the runner has no silence rule, only the configured timeout (run › timeout) |
| 11 | No operator secrets in the agent's environment; identity replaced | run › passes … the turn identity in the environment (a stale `TJORCH_TOKEN` is replaced); e2e › gives an agent no operator rights. The operator token file is readable by the same OS user; README says so |
| 12 | Turn token valid only while the turn runs, for a fixed list of commands | life › accepts a disposition only from the running turn; api › lets a turn token do three things |

### Start, settle, concurrency
| # | Requirement | Covered by, or why it does not apply |
|---|---|---|
| 13 | One turn per task; reservation before the first await | life › never runs two turns of one task at once; disp (the slot is taken synchronously in `tick`) |
| 14 | A task leaves the queue before the spawn | The claim sets `running` before the process starts; a crash in between is recovered (sess › recover open turns at startup) |
| 15 | Slots counted from live turns; release also when settlement throws | disp › runs one turn per workspace … frees the slot; limits parallel turns |
| 16 | Pause switch | n/a: there is no pause. Stopping the server ends turns as interrupted, and they continue at the next start |
| 17 | A process exit is not a disposition | life › hands a failed turn to a person; gives one reminder turn |
| 18 | Dead process's turn closed before slower writes | Holds by construction: closing the turn and the task change are one transaction |
| 19 | Consuming messages and opening the turn are one transaction | waits › have an id and a delivery state; api › accepts a message once |
| 20 | A task that cannot start does not block the queue | disp › parks a task that cannot start and goes on |
| 21 | One unreadable task must not stop the dispatcher | Partly: a tick that throws is caught and logged (not tested); tasks are rows with checked columns, not parsed files |
| 22 | A failed budget write is not a free turn | Holds by construction: the budget check, the claim and the turn are one transaction |

### Restart and recovery
| # | Requirement | Covered by, or why it does not apply |
|---|---|---|
| 23 | Bind the port first, recover afterwards | `serve()` listens before `dispatcher.start()`; term › does not start before the server has cleaned up |
| 24 | Signal handlers before recovery | `tjorch serve` installs them before `serve()`. Not tested |
| 25 | A recovery failure does not exit the process | `Dispatcher.start` catches and logs it. Not tested |
| 26 | No turn before recovery has finished | Recovery is synchronous and runs before the first tick; disp › ends agents left by a crashed server |
| 27 | Recovery looks at open turn rows only | sess › recover open turns at startup |
| 28 | Open rows read first, closed one by one | sess › recover open turns at startup (repeatable) |
| 29 | Recovery is idempotent | sess › recover open turns at startup (second call does nothing) |
| 30 | A task with an open decision is never resumed by recovery | Holds by construction: a decision exists only after its turn has ended |
| 31 | On shutdown the continuation is stored before the turn is closed | One transaction; disp › ends turns as interrupted on shutdown |
| 32 | An agent may have recorded a disposition before it was killed | The disposition does not take effect; the next brief names it (life › hands a failed turn to a person; brief text) |
| 33 | An interrupted turn without a resumable session goes to the person | sess › go to a person without a session that can be resumed |
| 34 | Repeated restart kills stop automatic resume | Stricter here: once per clean turn (sess › resume by themselves once) |
| 35 | Shutdown waits at most 5 s for plugins | `serve().close`. Not tested |
| 36 | Leftover agent processes are killed at startup | disp › ends agents left by a crashed server; slice › killed server |

### Loops and budgets
| # | Requirement | Covered by, or why it does not apply |
|---|---|---|
| 37 | No unbounded re-queueing | sess › hands a task to a person when its turns are used up |
| 38 | The budget is refilled only by something the task cannot do itself | sess › is refilled only by a person sending the stopped task back to work |
| 39 | Polling by ending and starting turns is not a wait | Check waits replace it (chk); the turn budget bounds what is left |
| 40 | No automatic retry against a spent quota | sess › wait for the quota to reset; go to a person when the quota reset is unknown |
| 41 | No move to another provider on an unproven failure | n/a: there is no provider fallback |
| 42 | Failure counters cover all failed turns since the last success | sess › resume by themselves once; may resume alone again after a clean turn |
| 43 | A recovery action starts now or not at all | n/a: recovery queues the task like any other; there are no timed recovery actions |
| 44 | Retry timing from the stored end of the last turn | The quota wait is a stored time wait (sess › wait for the quota to reset) |

### Waits and decisions
| # | Requirement | Covered by, or why it does not apply |
|---|---|---|
| 45 | A wait is refused while a decision is open, in the past, or on a task that cannot run | waits › refuses a wait in the past. A task has one open wait, so the other two cannot occur |
| 46 | A wait on children is refused without unfinished children | waits › refuses a wait in the past, without a target, or with two |
| 47 | A wait that closes a circle is refused; a missing task blocks | waits › refuses a wait that would close a circle; a missing task is refused |
| 48 | A task with unfinished children cannot finish without a reason | n/a: children are independent tasks; an unfinished one shows up itself |
| 49 | An automatic clear applies only to the wait that was observed | betw › applies a check result only to the waits the poll was started for; waits › leaves a wait alone that was closed |
| 50 | An answer applies only to the version that was shown | waits › answers many in one command (changed); e2e › asks the human (the CLI requires the revision) |
| 51 | Answering is idempotent | waits › answers many (already_answered) |
| 52 | An answer resumes its task in the same transaction | waits › answers many … wakes each task in the same transaction |
| 53 | Answered decisions stay retrievable with their question | waits › answers many (the answered decision is read back) |
| 54 | "Blocked on another task" is a wait, never a question | The instructions say so (sess › keeps the core instructions below 2 KB); not enforced, the core does not read prose |
| 55 | Every block has an owner and an end time | Partly: check waits need a deadline (waits); waits for a person or a decision have none by design |

### Idempotency and automations
| # | Requirement | Covered by, or why it does not apply |
|---|---|---|
| 56 | Creating a task with a known request id returns the existing task | api › applies a repeated request once. There are no slugs |
| 57 | A message with a known request id is accepted once, also after it left the queue | api › accepts a message once, also after it has left the queue |
| 58 | A scheduled slot starts at most once, also across restarts | auto › create one ordinary task per scheduled minute. Two processes: one server per data directory (e2e) |
| 59 | A fire while the previous run is live is skipped | auto › are skipped while the task of the previous run is still at work |
| 60 | The time zone is validated and survives every edit | auto › refuse a schedule, time zone …; are edited on the revision … and keep what the edit does not name |
| 61 | A webhook never puts request content into a prompt | n/a: no webhooks |
| 62 | Automation edits carry the revision they were based on | auto › are edited on the revision the edit was based on |

### Server and notifications
| # | Requirement | Covered by, or why it does not apply |
|---|---|---|
| 63 | Loopback bind; keep-alive above the proxy's | Default host `127.0.0.1`, `keepAliveTimeout` 120 s. Not tested |
| 64 | A failed preflight does not stop the start | n/a: no preflight |
| 65 | Foreign keys on per connection | life › enforces foreign keys |
| 66 | No synchronous spawn or full parse in a timer or per event | One `ps` per started process; the tick reads open waits only. Not tested |
| 67–71 | Notification claims, identity, backlog, truncation, Telegram | n/a: notifications are plugins. They get `decision.asked` once per decision and at-least-once delivery (e2e › feeds plugins every event in order) |
| 72 | Classification never depends on prose | Holds by construction: state, wait kind and failure kind are data |
| 73 | Status reports the built commit | Partly: `GET /status` reports the package version and the start time, not a commit |

## Further requirements (74 to 167) that concern the core

Requirements about notifications, settings files, Telegram, retention, deploy pauses and task
metadata (153 to 158, 161 to 165, and those naming features tjorch does not have) are left out.

| # | Requirement | Covered by, or why it does not apply |
|---|---|---|
| 74 | Silence warns, then stops the turn | Not built. Waiting no longer happens inside a turn; the turn timeout is the only limit. An open decision |
| 75 | A stop after the completion line does not fail a completed turn | Different rule here, tested: a stop a person asked for wins (life › stops a running turn on request, even if the agent exits cleanly first) |
| 77 | stdin closed unless a prompt is sent | The runner ignores stdin when the brief is in the arguments (run › {prompt}) |
| 78 | Scratch and temp directory per turn | n/a: not built |
| 79 | A throwing callback never affects the turn | life › rolls a failed command back … reports events only after commit (listener errors are swallowed) |
| 80 | Nothing sized by task text in argv | run › passes the brief on stdin, never in the arguments |
| 81 | Success is exit 0, a completion marker and no error event | The disposition is the marker: life › gives one reminder turn; run › fails the turn … spent quota |
| 82 | Input includes cache reads and writes; no report is unknown, never 0 | adapt › parses text, tools, patches, errors and usage; sess › records a turn without a usage report as unknown |
| 83 | Process id and start time stored | run › records the agent's process |
| 85 | A resume may silently have become a fresh session | The native id the CLI reports is stored each turn (`noteSession`). Not tested |
| 86 | A stop during launch takes effect | disp › does not start an agent whose turn was stopped while its command was being prepared |
| 87 | A turn number is never reused | Unique index on task and sequence; numbers come from the last turn |
| 88 | A full account does not block other agents | disp › limits parallel turns per agent account and in total |
| 89 | Follow-up messages start before new tasks | n/a: the queue is urgent first, then first in, first out |
| 90 | All queued messages reach the agent in one turn, in order | waits › have an id and a delivery state; can be cancelled before delivery |
| 92 | Starting a turn consumes its messages in the same transaction | waits › have an id and a delivery state |
| 93 | A queued message never starts a turn while a decision is open | waits › is never answered by a plain message or a resume |
| 95 | The turn token ends with the turn | life › accepts a disposition only from the running turn |
| 96 | A stale session is retried once as a fresh turn | n/a: a failed resume goes to a person, like any error |
| 97 | No resume under another agent | sess › never resumes without a native id or with another adapter. A changed model is not tracked |
| 100 | A queued task that does not start shows the reason | Partly: a task that cannot start says why (disp › parks a task that cannot start); one that waits for a free slot does not |
| 101, 102 | Restart: interrupted turns and answers during downtime | sess › resume by themselves once; betw › briefs an answer again when the turn that got it did not end cleanly |
| 103 | Shutdown waits for its own kill escalation | disp › stops a running turn when asked and ends turns as interrupted on shutdown (`stop` resolves when the processes are gone) |
| 104 | A message to a finished task reopens it | Different rule, tested: it is refused and names `reopen` (life › takes a queued task out of the queue …) |
| 105 | A message sent during a turn reaches the agent before its wait takes effect | Only for `done` and `handback` (betw). A `wait` or `ask` stands; the message is in the next brief |
| 106 | A request key with other content is a conflict | betw › refuses a request key that is used again; api › applies a repeated request once |
| 107 | The receipt of a message outlives the queue row | api › accepts a message once, also after it has left the queue |
| 108 | A replayed message never consumes a later decision | Messages never answer decisions (waits) |
| 109, 110 | A note or a message from another task wakes any wait | Different rule: only a wait for a person (waits › wake a task that waits for a person, and only that) |
| 111 | Free text during an open decision is its answer | Different rule: never (waits › is never answered by a plain message) |
| 112 | A queued answer cannot be cancelled | An answer is applied at once; there is nothing to cancel |
| 113 | Shape of a question | Partly: two or more options, exactly one recommended, distinct ids and labels (waits). No length limits |
| 117, 118 | An answer never fails for lack of capacity; distinct results | waits › answers many in one command |
| 120, 121 | Finishing withdraws an open question; withdrawing needs a reason | n/a: a task with an open question is not running. A take-over withdraws it (sess › takes over a waiting task at once) |
| 122 | The turn token cannot answer | api › lets a turn token do three things and nothing else |
| 123 | A question may name conditions under which it stays valid | Not built. A plugin can revise a decision (waits › revises only an open decision) |
| 127 | A wait outside the limits is refused with a reason, never shortened | waits › refuses a wait in the past, without a target, or with two |
| 129 | Event checks before deadline checks | Partly: a true result that arrives before the deadline was acted on wins; the order within one tick is not fixed |
| 130 | One failing check does not stop the others | chk › stores a failing poll as evidence and keeps waiting |
| 131 | A check that asks an outside service runs apart from the rest | chk: polls are asynchronous and never part of a transaction |
| 132 | Children wait counts children that are with the person as settled | Different rule: only `done` (waits › wakes a parent when its children are done) |
| 133 | Task wait: refused on itself and on a chain that leads back | waits › refuses a wait in the past …; refuses a wait that would close a circle |
| 134 | A check wait is refused when it can never become true | Only for a check nobody provides (chk › lets a task wait only on a check some plugin provides) |
| 135 | Server-checked waits may be long and use no budget | waits › keeps the task waiting … (no turn is spent) |
| 136, 137 | Wait for a person ends only by a person | sess › lets nothing but a hand-back continue the agent; waits › wake a task that waits for a person |
| 138 | Ending a wait and queueing the task is one write | Holds by construction (`wake`); betw › applies a check result only to the waits the poll was started for |
| 139 | What refills a budget | sess › is refilled only by a person sending the stopped task back to work |
| 140 | Repeating `done` changes nothing | life › keeps the first disposition: repeating is fine |
| 143 | A task created by an agent is a child of its own task | life › makes a child of the calling turn's task |
| 144 | Scope of the turn token | api › lets a turn token do three things and nothing else; e2e › gives an agent no operator rights |
| 147, 148 | Slot windows and catching up | Simpler rule: a slot is the current minute; minutes the server was down are skipped (auto) |
| 149 | "Run now" works on a disabled automation | auto › do nothing while disabled, can be run by hand |
| 150 | A refused run is visible in the history | auto › are skipped while the task of the previous run is still at work |
| 151 | An automation cannot be deleted while a run is live | Different rule: it can; its tasks go on without it (auto › do nothing while disabled …) |
| 152 | Saving unchanged content succeeds | A repeated request returns its first answer (api › applies a repeated request once) |
| 159 | A client that reconnects to the event stream gets what it missed | api › serves one event log with a cursor |
| 160 | A plugin started late sees earlier events | e2e › feeds plugins every event in order, again after a failure |
| 166 | Terminal: fixed argv, no shell, nothing from the client; needs a session and no live turn | term › is refused until the session is taken over; stops the running turn on take-over now. "Only the holder connects" is not enforced: there is one operator secret |
| 167 | A lost connection neither ends the take-over nor lets the agent continue; it survives a restart | term › survives a lost connection; never lets the agent continue; sess › survives a restart of the server |
