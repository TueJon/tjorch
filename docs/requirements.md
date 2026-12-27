# Requirements

Before TJorch there was a private server that let coding agents work for a small team. It was read
through for everything it had learned the hard way: 167 requirements, each with the incident or the
code behind it. This page says what became of every one of them.

Each answer begins with one word:

- **Yes**: TJorch does this, and the named test fails without it. Where no test is named, it says why
  it cannot be otherwise.
- **Differently**: the problem is real, the rule here is another one.
- **Plugin**: not the core's business. It says which plugin would own it, and what the core gives it.
- **No**: TJorch does not have what the requirement is about, or does not do it; with the reason.

Beyond the single cases, `random.test.ts` drives server and runners together through random steps, with crashes, connections
that break, refused writes and copies that are brought back, and looks after each one whether the promises still hold.
`kill.test.ts` does the same to real processes, and to the line between two machines.

Tests are written as `file › title`. The files are `packages/*/test/<file>.test.ts`, without a leading
`engine.`; a title may be shortened. `requirements.test.ts` checks that all 167 numbers are here and
that every test named here exists.

## Running an agent

| # | Requirement | Answer |
|---|---|---|
| 1 | Stopping a turn ends its whole process group | **Yes** `runner › SIGTERM to the whole process group` |
| 2 | What survives the agent's end is killed | **Yes**, also when it moved to a session of its own `runner › kills what the agent left running` `runner › ends a helper that moved to a session of its own` |
| 3 | SIGTERM first, SIGKILL after a grace period | **Yes** `runner › then SIGKILL` |
| 4 | The brief goes to stdin, never into the arguments | **Yes** `runner › passes the brief on stdin` |
| 5 | An agent that dies before reading its stdin does not crash the server | **Yes** `runner › dies without reading its stdin` |
| 6 | A spawn that throws is a failed turn, not an exception | **Yes** `runner › turns a spawn that throws` |
| 7 | A turn is settled once, whatever the process reports | **Yes** `lifecycle › settles a turn once` |
| 8 | Kept output is limited, but all output counts as a sign of life | **Yes**: an entry keeps 8,000 characters of a tool's output `adapters › parses text, tools, patches`, a turn 32 MB and its end `runner › keeps the beginning and the end of an output without limit` `runner › does not end a turn that keeps printing` |
| 9 | Killed from outside is not the same as stopped or timed out | **Yes** `runner › tells a kill from outside from a stop and a timeout` |
| 10 | Silence alone does not stop a turn | **Differently**: see 74, which replaced this |
| 11 | No secrets of the operator in the agent's environment | **Yes**, by a list of what may pass `robust › get only the environment they are meant to get`. Agents with a `user` of their own cannot read the operator token either `user › cannot read the token, the database or the configuration` |
| 12 | A turn's token works only while the turn runs, and only for its own task | **Yes** `lifecycle › accepts an ending only for the running turn` `desk › answers whoever shows the token of a turn that runs, and only what an agent may ask` |
| 74 | Silence warns after 15 minutes and ends the turn after 30 while the agent is working | **Yes** `runner › ends a turn that prints nothing for too long, and says so before`; the time a machine sleeps does not count `runner › does not count the time in which the machine slept` |
| 75 | A stop that comes after the agent has finished does not fail the turn | **Yes** for the runner's cleanup after the CLI reports successful completion and the agent has chosen an ending `runTurn with an adapter › applies a chosen wait after completion even with a process still running`. A stop requested by a person still takes effect `lifecycle › even if the agent exits cleanly first` |
| 76 | An adapter can end a turn at once on a line that means there is no hope | **No**: an adapter reports such a line as the cause when the CLI ends, which the CLIs do by themselves `adapters › reads a rejected rate limit` |
| 77 | stdin is closed unless the brief goes through it | **Yes** `runner › only when the configuration asks for {prompt}` |
| 78 | A scratch directory per turn, gone afterwards | **No**: a task that wants its own place gets a worktree `dispatcher › go when the task is done` `faults › goes with its task, also when the runner could not be told` `faults › stays while an agent works in it whose turn was given up`; temporary files are the agent's and the system's business |
| 79 | A failing listener never affects the turn | **Yes** `lifecycle › reports events only after commit` |
| 80 | Nothing sized by a text goes into the arguments, for any adapter | **Yes** `runner › never in the arguments`; the `{prompt}` of the generic adapter is an exception the configuration has to choose |
| 81 | Success needs a clean turn and an explicit ending | **Yes**: a clean exit or successful completion followed by the runner's cleanup, and the ending the agent chooses `lifecycle › gives one reminder turn` `lifecycle › hands a failed turn to a person` |
| 82 | Tokens include cached ones and are those of the turn, not a running total; no report is "unknown", never 0 | **Yes** `sessions › as unknown, not as zero` `adapters › does not guess the usage` `adapters › adds up the results of a turn` `usage › with the turns that said nothing` |
| 83 | A restarted server finds and ends what the last one left running | **Yes**, by a mark the runner has written down before the start `runner › leaves a mark from which a later start finds everything a turn started` `faults › ends what it finds of its agents, and their tasks go on once` `dispatcher › ends agents left by a crashed server`. If that is not certain, the turn stays open `dispatcher › is no reason to start beside an agent that may still be there` |
| 84 | Codex runs on its standard service tier unless somebody chose otherwise | **No**: the arguments of an agent are configuration |
| 85 | A resumed session may silently be a new one | **Yes**: the id the CLI reports counts `sessions › is the one that is continued and taken over from then on` |

## Starting turns

| # | Requirement | Answer |
|---|---|---|
| 13 | One turn per task at a time | **Yes** `lifecycle › never runs two turns of one task at once` |
| 14 | A task has left the queue before its agent starts | **Yes**: opening the turn does both in one transaction, and what became of the order after a crash is asked of the runner `faults › the runner had only accepted when it was killed is given anew` `faults › nobody can say anything about` |
| 15 | Free places are counted from live turns, and always come back | **Yes** `dispatcher › frees the slot when a turn is over` `faults › refused for now is queued again` `faults › two agents could not begin with, because the disk was full` |
| 16 | A pause stops new turns and leaves running ones alone | **Yes** `accounts › lets nothing start, with a reason and an owner` |
| 17 | The end of a process is not the end of the work | **Yes** `lifecycle › gives one reminder turn when the agent chose nothing` |
| 18 | The turn is closed before anything slower is written | **Yes**: closing the turn and moving the task on are one transaction `faults › tries an end until its database takes it` `busy › no turn that ends is lost` |
| 19 | Messages are consumed in the transaction that opens the turn | **Yes** `waits › go into exactly one brief` |
| 20 | A task that cannot start blocks no other | **Yes** `dispatcher › parks a task that cannot start` |
| 21 | Nothing unreadable stops the dispatcher | **Yes** `dispatcher › goes on with everything else when a record cannot be read` `mend › goes to a person, and the others go on` |
| 22 | A failed write of a budget is not a free turn | **Yes**: the budget is computed from the stored turns, there is nothing to write `sessions › when its turns are used up` |
| 86 | A stop during the start takes effect | **Yes** `dispatcher › whose turn was stopped while its command was being prepared` |
| 87 | A turn number is never used twice | **Yes**: a unique index on task and number |
| 88 | A full or refused account does not hold up others | **Yes** `accounts › other accounts go on` `dispatcher › whoever is refused an account leaves it to others` |
| 89 | Work that goes on comes before new work | **Differently**: urgent first, then whoever has waited longest `sessions › starts urgent tasks first` |
| 90 | All waiting messages reach the agent in one turn, in order | **Yes** `waits › have an id and a delivery state` |
| 91 | Two messages keep the order they were accepted in | **Yes**: they are numbered in the transaction that accepts them |
| 92 | Opening a turn and consuming its messages succeed or fail together | **Yes** `waits › are delivered again when the turn that got them did not end cleanly` |
| 93 | A message never starts a turn while a question is open | **Yes** `decisions › are never answered by a plain message or a resume` |
| 94 | A message to a task that does not exist is reported | **Yes**: it is refused at once, nothing is held |
| 95 | A turn's token ends with the turn, whichever way it ends | **Yes** `desk › answers whoever shows the token of a turn that runs, and only what an agent may ask` |
| 96 | A session that cannot be resumed is tried once more with an empty context | **No**: the failure goes to a person, who can restart the task in one step `accounts › begins again with an empty context and the notes` |
| 97 | A session never continues under another agent, account or model | **Yes**, except on accounts that share their sessions, if the configuration says so `accounts › only on the account and with the model it began with` `several-accounts › if they share them` `sessions › with another adapter` |
| 98 | Changing the provider after a failure starts one turn, not two | **Yes**, where a plugin does it: `assign` and `restart` lead to one turn; see 41 `plugins › can give a task whose turn failed to another agent` |
| 99 | A deployment knows how many turns it would interrupt | **Differently**: it need not wait. A planned stop hands every turn on to the next server `sessions › two deployments in one long turn are nobody's fault`. The status names the running turns |
| 100 | A task that does not start says why | **Yes** `accounts › the task says what it waits for` `dispatcher › runs what does not get in each other's way` |

## Restarts

| # | Requirement | Answer |
|---|---|---|
| 23 | The port is bound first, recovery comes after | **Yes** `faults › ends the agents it knows nothing of before anything starts there` `dispatcher › ends agents left by a crashed server before it recovers their turns` |
| 24 | A stop during the start is an orderly one | **Yes**: the handlers are the first thing `tjorch serve` sets up. No test, because the moment cannot be hit reliably |
| 25 | A failed recovery does not keep the server down | **Yes** `dispatcher › a failed start of the server` |
| 26 | No turn before recovery is through | **Yes** `dispatcher › before it recovers their turns` |
| 27 | Recovery looks at open turns only | **Yes**: the server compares its open turns with what the runner has written down `faults › finds the agents of another machine at work` `faults › together with the server leaves nothing behind either` |
| 28 | A crash during recovery is harmless | **Yes**: each turn is closed in a transaction of its own, and the next start goes on with the rest |
| 29 | Recovering twice does nothing twice | **Yes**: an end has a number, and counts once `faults › before the server has confirmed an end brings it once more, and it counts once` |
| 30 | Recovery does not start a task that waits for an answer | **Yes**: its turn has ended, so there is nothing to recover |
| 31 | An interrupted turn is never closed without what comes next | **Yes**: one transaction `dispatcher › ends turns as interrupted on shutdown` |
| 32 | An agent may have chosen its ending just before it was killed | **Yes**: if the turn was interrupted, the ending does not take effect and the next turn is told `lifecycle › names what the agent had chosen`. Cleanup after successful completion with a saved ending counts as a clean exit (75). |
| 33 | An interrupted turn without a session goes to a person | **Yes** `sessions › go to a person without a session that can be resumed` |
| 34 | A task whose turn keeps being killed stops resuming by itself | **Yes**, after one crash; planned stops do not count `sessions › resume by themselves once` |
| 35 | Shutdown waits only so long for plugins | **Yes** `robust › that hang keep the server neither from working nor from stopping` |
| 36 | Agents of a crashed server are ended at the start | **Yes** `dispatcher › ends agents left by a crashed server` `story › the same with the server killed in the middle` |
| 101 | A turn that must not resume by itself is reported once somebody can hear it | **Yes**: the task waits for a person, and stays so until one acts |
| 102 | An answer given while the server was down does not start two turns | **Yes**: answers go through the server, and a woken task is queued once `between › briefs an answer again` |
| 103 | Shutdown does not end before its own kills are done | **Yes** `terminal › ends everything the CLI started` `dispatcher › ends turns as interrupted on shutdown` |

## Loops, budgets, retries

| # | Requirement | Answer |
|---|---|---|
| 37 | No task can keep itself busy without end | **Yes** `sessions › hands a task to a person when its turns are used up` |
| 38 | A budget is refilled only by something the task cannot do itself | **Yes** `sessions › is refilled only by a person` |
| 39 | Looking again and again by ending turns is not waiting | **Yes**: the server looks `checks › polls once per condition and interval, without starting an agent` |
| 40 | No retry against a spent quota | **Yes** `sessions › the account is held until it starts anew` `several-accounts › used up let the task wait` `accounts › the short one starting anew does not open the long one`; the same for an account whose login or bill is refused `several-accounts › costs one turn, not one per task` |
| 41 | A failure moves work to another provider only when it is proven to be the provider's | **Yes** between the accounts of an agent `several-accounts › follow each other when a quota is used up`; the core never changes the agent by itself. A plugin can choose the account, and give a task whose turn failed to another agent `accounts › names the account; null leaves it to the configuration` `plugins › can give a task whose turn failed to another agent` |
| 42 | Alternating kinds of failure do not reset each other's count | **Yes**: each kind counts since the last clean turn `sessions › may resume alone again after a clean turn` |
| 43 | A recovery step happens now or not at all | **Differently**: a retry is a wait with a stored time that everybody sees `sessions › after 1, 5 and 15 minutes` |
| 44 | A restart does not reset the time of a retry | **Yes**: the time is stored with the wait, or with the account `several-accounts › over a restart` |

## Waits

| # | Requirement | Answer |
|---|---|---|
| 45 | No wait in the past, beside an open question, or on a task that cannot run | **Yes** `desk › names no time that has passed`; a task has one wait at a time, so the rest cannot occur |
| 46 | No wait for children that do not exist or are finished | **Yes** `waits › without a target` |
| 47 | No wait in a circle | **Yes** `waits › refuses a wait that would close a circle` |
| 48 | A task with unfinished children is not finished without a reason | **Yes** `lifecycle › is done only with a reason why they go on`. A person who closes or rejects one says once what becomes of all of them `lifecycle › is closed with one answer` `lifecycle › is rejected with the same answer` |
| 49 | An automatic end applies only to the wait that was looked at | **Yes** `between › applies a check result only to the waits the poll was started for` |
| 54 | Being blocked by another task is a wait, not a question | **Yes**, by the instructions every agent gets `sessions › gives a fresh agent goal, notes and instructions`. The core does not judge prose |
| 55 | Everything that waits has an owner and an end | **Yes** `waits › every wait has one` |
| 127 | A wait outside the limits is refused with the reason, never changed | **Yes** `desk › names no time that has passed` `waits › refuses a wait without a target, with two, or for something that cannot come` |
| 128 | A wait never ends early | **Yes** `waits › when the time has come, not before` |
| 129 | A condition that came true wins over a deadline that passed | **Differently**: whichever is seen first. After a deadline the agent is told to look itself, with the last evidence `waits › never "succeeded"` |
| 130 | One failing check does not stop the others | **Yes** `checks › stores a failing poll as evidence` `checks › gives up on a poll that never answers` |
| 131 | A check that asks an outside service holds nothing up | **Yes** `checks › gives up on a poll that never answers` |
| 132 | A wait for children ends also when one is stuck with a person | **Yes** `waits › one stuck child among many being enough` |
| 133 | A wait for a task ends when that task is finished or gone | **Yes** `waits › ends when the task fails or is closed without a result` `waits › cannot begin for a task that was closed` |
| 134 | A check wait is refused when it is already true or can never become true | **Differently**: a check nobody provides is refused; one that is already true wakes the task at the first look `checks › only on a check some plugin provides` |
| 135 | Waiting for a check may take long and costs no budget | **Yes** `waits › keeps the task waiting and stores the evidence` |
| 136 | A wait for a person ends by itself after a week, once | **Differently**: a question goes back to the agent `decisions › go back to the agent when nobody has answered in time`; where only a person can go on, the person is reminded `waits › the person is reminded, again and again` |
| 137 | Only a person sends a task on that waits for a person | **Yes** `decisions › is a person also where a task waits for one without a question` |
| 138 | Ending a wait and queueing the task is one write | **Yes** `waits › leaves a wait alone that was closed while the check ran` |
| 139 | Only a person, not a timer, refills what a task may use | **Yes** `sessions › is refilled by a person's reply and by reopening, too` |

## Questions and answers

| # | Requirement | Answer |
|---|---|---|
| 50 | An answer applies only to the version that was shown | **Yes** `decisions › come many in one call with a result each` |
| 51 | Answering twice is harmless | **Yes** `decisions › come many in one call with a result each` |
| 52 | The answer and the start of the task are one transaction | **Yes** `decisions › wake each task in the same transaction` |
| 53 | Answered questions can be found again, with their question | **Yes** `lists › keep the history of answers` |
| 111 | A text sent while a question is open is its answer | **Differently**: never. A message is a message, an answer names its question `decisions › are never answered by a plain message` |
| 112 | An answer that was accepted cannot be cancelled | **Differently**: it can be taken back for a few seconds, before anything has started `decisions › the answers can be taken back` |
| 113 | A question has a fixed shape | **Yes**: a title that is a question, a background, what each option brings about, distinct options, exactly one recommended `decisions › need exactly one recommended option` `texts › has a title, the background, what each option brings about, and the rest as details`. All but the details have a longest length |
| 114 | An option that needs more input cannot be chosen without it | **No**: an answer may add a text to the option it chooses; what must be known is a question of its own |
| 115 | An answer can carry a note and "only after task X" | **Yes** for the note. For the other, the question can be put off until task X is finished `decisions › brings it back when a task is finished` |
| 116 | What exactly was approved is stored with the answer | **Yes**: the answer names the revision of the question it was given to, and the question stays as it was `lists › keep the history of answers`. **No** for a machine-readable action: the server does not judge what an agent wants to do |
| 117 | An answer never fails because no place is free | **Yes**: the task is queued and says so `decisions › wake each task in the same transaction` |
| 118 | The result says what became of the answer | **Yes**: answered, already answered, changed `api › answers many decisions in one call with a result per item` |
| 119 | A person whose answer came second is told | **Yes**: `already_answered` comes with the answer that counts `api › answers many decisions in one call with a result per item` |
| 120 | Finishing a task withdraws its open question | **Yes** `lifecycle › ends a task without a result, whatever it was doing` |
| 121 | Withdrawing a question starts nothing | **Yes** `sessions › withdraws its open decision` |
| 122 | An agent cannot answer its own question | **Yes** `decisions › not another one and not a program` `api › lets a turn token work on its own task and do nothing else` |
| 123 | A question can name the condition under which it is valid | **Yes**: checked when the answer takes effect; a check that fails is not a broken condition `decisions › sends nothing: the question comes back as changed` `decisions › that cannot be checked is tried again` |
| 124 | A question's age counts from when it was asked | **Yes**: the time it was asked is stored with it and never changes |
| 125 | A refusal tells the agent what to do instead; a plugin can refuse a question | **Yes** for the first `desk › needs notes for whoever continues, except when the task is done`. **No** for the second: what may be done without asking is a text the agent gets, in the instructions or in the scope of its automation |
| 126 | A failing policy never blocks a question | **No**: there are no policies. Every question goes to a person |

## Messages and requests

| # | Requirement | Answer |
|---|---|---|
| 56 | Creating a task twice with one request key creates one task | **Yes** `api › applies a repeated request once` |
| 57 | A message with a known request key is accepted once, also after it was delivered | **Yes** `api › accepts a message once, also after it has left the queue` |
| 104 | A message to a finished task opens it again | **Differently**: it is refused and names `reopen`, so that nobody reopens by accident `lifecycle › reopens a done one with instructions` |
| 105 | A message sent during a turn is read before the turn's wait begins | **Yes**; before a wait or a question only that of a person `between › when a message crossed with its hand-back` `waits › that cross with a wait or a question come first` |
| 106 | A request key used for something else is a conflict | **Yes** `between › refuses a request key that is used again` |
| 107 | The receipt outlives what was requested | **Yes**, for a month `lists › forgets request keys after a month` |
| 108 | A repeated message never answers a later question | **Yes**: no message answers a question |
| 109 | A person's note wakes a waiting task | **Yes**, if it was sent after the wait began; not with `--no-wake`, and never past an open question `waits › of a person end whatever the task waits for` `waits › do not wake a task that was stopped or has failed after they were said` |
| 110 | A message from another task ends a wait | **Yes**, if it waits for that very task; any other reads it in its next turn `waits › of a task reach others of its tree or space` |

## Tasks

| # | Requirement | Answer |
|---|---|---|
| 72 | Nothing is classified by its prose | **Yes**: states, kinds and causes are data `api › reports what is configured` |
| 140 | Repeating an ending changes nothing | **Yes** `desk › is the first one: repeating it is fine, changing it is refused` `lifecycle › keeps the first ending` |
| 141 | Finishing by force stores the reason with it | **Yes** `lifecycle › tells who did it and why` |
| 142 | Goal and model do not change under a running turn | **Yes**: a goal never changes, news come as messages; another agent or model begins with the next turn `accounts › the task keeps its model with its agent` |
| 143 | A task created by an agent is a child of its own task, and works for the same person | **Yes** `lifecycle › makes a child of the calling turn's task` `people › decides whom a task works for` |
| 144 | An agent can read and change its own task, and nothing else | **Yes** `e2e › gives an agent no operator rights` |
| 145 | In doubt a task is shown, not hidden | **Yes**: nothing a task stores can hide it; the database checks the values `lifecycle › enforces foreign keys` |
| 146 | Tasks of automations stay out of the default list, but not out of "needs you" | **Differently**: they are in the list like any other and can be left to a filter `lists › show people what is theirs` |

## Automations

| # | Requirement | Answer |
|---|---|---|
| 58 | A scheduled minute starts at most once, also across restarts | **Yes** `automation › create one ordinary task per scheduled minute` `automation › are not lost to a clock that is set back, nor served twice` |
| 59 | No run while the previous one is at work | **Yes** `automation › without a probe wait for each other's tasks`; a probe is not held up by an open task, only by its own `automation › are not silenced by the open task of another one` |
| 60 | A time zone is checked, and survives every edit | **Yes** `automation › through daylight saving` `automation › keep what it does not name` |
| 61 | Nothing from a webhook gets into a prompt | **Differently**: an automation can have a webhook, which only its own secret opens. Its payload is limited in size and goes into the brief as data, never as instructions `automation › takes an event only from who knows the secret` `automation › starts nothing twice for one event, and tells the agent about it as data` |
| 62 | An edit names the revision it was based on | **Yes** `automation › on the revision the edit was based on` |
| 147 | A run that is too late is skipped, and recorded | **Yes** `automation › are recorded as missed when it is too late` |
| 148 | Runs that were missed are caught up for once | **Yes** `automation › are made up for once within the catch-up time` `automation › are all recorded before the time counts as served` |
| 149 | "Run now" works on a disabled automation | **Yes** `automation › do nothing while disabled, can be run by hand` |
| 150 | A run that did not happen is in the history | **Yes** `automation › are recorded as missed when it is too late` |
| 151 | An automation is not deleted while a run is at work | **Differently**: it can be deleted at any time; its tasks go on without it, and what it did can still be read `automation › starts nothing and is in no list, but its runs, tasks and questions can be read` |
| 152 | Saving again after a lost answer succeeds | **Yes** `api › applies a repeated request once and answers it the same way` |

## Server and settings

| # | Requirement | Answer |
|---|---|---|
| 63 | Bound to this machine only; connections outlive the proxy's | **Yes**: `127.0.0.1` unless configured, 120 seconds. Other host names are refused `robust › under a configured public address, and under no other` |
| 64 | A failed check of the surroundings does not stop the start | **Yes**: there is none. An agent that is missing shows on the task that needs it `runner › turns a program that cannot be started` |
| 65 | The database enforces its references | **Yes** `lifecycle › enforces foreign keys` |
| 66 | Nothing slow in a timer or per event | **Yes** `volume › a tick, the start of a turn` |
| 73 | The status says which build is running | **Differently**: the version and the time of the start `api › reports what is configured`. A commit is what a package does not know |
| 153 | Tidying up never removes a task that is still needed | **Yes**: no task is ever removed, only request keys and, if configured, old events `lists › what happened with a task some time after its end` |
| 154 | A pause has an owner and a reason, and others cannot lift it by accident | **Yes** `accounts › with a reason and an owner` |
| 155 | New turns can be stopped when the API does not answer | **Differently**: stop the server. Its turns go on with the next start `sessions › do not count a planned stop of the server` |
| 156 | A malformed setting never makes the server guess | **Yes**, and stricter: it stops the start, with the name of the setting `config › stops the start when a setting is misspelt` |
| 157 | A damaged settings file does not stop the start | **Differently**: see 156. There is one file, written by a person, and it is right or it is refused |
| 158 | What names a removed agent stays readable and can be changed | **Yes** `dispatcher › parks a task that cannot start`; `assign` gives it another agent `accounts › begins again with an empty context and the notes` |
| 159 | A client that reconnects gets the events it missed | **Yes** `api › as a stream that resumes` |
| 160 | A plugin that starts late gets the events from before | **Yes** for one the server knows `e2e › feeds plugins every event in order`; a new one begins with what happens from then on `robust › not the whole past` |

## Notifications

The server tells people on their own devices by web push ([push.md](push.md)). Everything else, such as a chat app, is a plugin; it
gets every event at least once and in order (`e2e › feeds plugins every event in order`), and an event it
cannot handle does not hold up the later ones (`robust › that cannot handle one event`).

| # | Requirement | Answer |
|---|---|---|
| 67 | Claim, send, confirm; a passing failure releases the claim | **Yes** `push › loses nothing with a restart`, `push › tries again what did not get through`. A plugin throws, and the same event comes again; `once` makes an effect happen once |
| 68 | One question is one notification | **Yes** `push › tells a person of their question`. For plugins the core emits `decision.asked` once per question `decisions › are structured data` |
| 69 | What was handled meanwhile is not sent; a backlog is one message | **Differently**: what was handled is not sent, or taken back `push › takes a question back`; each question is a message of its own. A plugin can ask for the state as it is now |
| 70 | Texts are shortened before they are escaped | **Yes**: titles are cut before they are encrypted |
| 71 | One consumer per bot, and what comes in is stored before it is confirmed | **Plugin**: request keys make a repeated answer harmless |
| 161 | Buttons only where a press is heard; an option that needs input links to the app | **Plugin** |
| 162 | A press counts only from the chat it was sent to | **Plugin**: the core gives it `as(person)` for people it has verified |
| 163 | A rate limit pauses all sends | **Yes**, all to that device `push › tries again what did not get through` |
| 164 | A send that can never succeed is not repeated | **Yes** `push › tries again what did not get through, not what was refused`. For plugins: after five tries the core sets the event aside and says so `robust › a person can see what was set aside` |
| 165 | A question to somebody who cannot be reached raises an alarm | **Plugin**: every question names its person `decisions › addressed to the person the task works for` |

## The terminal

| # | Requirement | Answer |
|---|---|---|
| 166 | A fixed command, no shell, nothing from the client; only the holder, only with a session, never beside a turn | **Yes** `terminal › is refused until the session is taken over` `people › others watch, only the holder types and hands back` |
| 167 | A lost connection ends nothing and lets no agent go on; the take-over survives a restart | **Yes** `terminal › survives a lost connection` `terminal › never lets the agent continue` `faults › goes on while the server is started again, and so does the take-over` |
