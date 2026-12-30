# Using TJorch

What you can do with it once `tjorch serve` runs. [How to get there](../README.md#quick-start) is in the README.

- [Every day](#every-day): questions, messages, waits
- [How a turn ends](#how-a-turn-ends): what an agent may say, and what happens then
- [Agents and accounts](#agents-and-accounts): which program runs, with which login, and how much
- [Spaces and docks](#spaces-and-docks): keep teams and customers apart
- [Instructions](#instructions), [what a task writes](#what-a-task-writes), [take over](#take-over)
- [Automations](#automations), [plugins](#plugins), [API](#api)
- [Access](#access) and [data](#data)

## Every day

When a task needs you, it says so:

```sh
tjorch decision list                       # every open question, answerable without reading more
tjorch decision answer 4@1=Merge 7@1=Keep  # one or many: <id>@<revision>=<option or text>
tjorch decision take-back 7@1              # within a few seconds, before anything has started
tjorch decision later 9 --until +1d
tjorch task message 1 "Also update the README"   # ends what the task waits for, except a question; --no-wake: only a note
tjorch waits                               # what tasks hang on, and since when
```

`tjorch help` lists every command.

## How a turn ends

Inside a turn the agent uses the same CLI:

| Command | Meaning |
|---|---|
| `tjorch turn done "<what is different now>"` | the goal is reached |
| `tjorch turn ask "<question>?" --background "<why now>" --recommend "<option>: <effect>" --option "<other>: <effect>"` | a person decides |
| `tjorch turn wait "<reason>" --check <name> --arg key=value --until +2h` | wake me when the condition is true |
| `tjorch turn wait "<reason>" --until <time>` \| `--for-task <id>` \| `--for-children` | wake me then |
| `tjorch turn stuck "<reason>"` | I cannot continue, and nothing I could ask for would help; a person takes the next move |
| `tjorch turn fresh "<notes>"` | start me again with an empty context |

You answer questions about many tasks and know none of them by heart. So a question, its background and what
each option brings about are short and in plain words. TJorch refuses hashes, paths, long ids and commands
there and tells the agent to put them into `--details`, which you see when you ask for it. The same holds
for the title of a task an agent creates and the first line of a result. `[texts]` in the configuration has
the limits.

The next turn often starts without this one's memory. So before it asks, waits or gives up, an agent has to
save **notes** for whoever continues, with `--notes` or, at any time during the turn, with `tjorch turn
checkpoint "<notes>"`.

Waiting costs no agent: the server checks the condition (a time, another task, or a check a plugin
provides, such as "CI of this pull request finished") and wakes the agent with the evidence. Every wait has
a deadline, and one for something that is itself stuck ends early.

An agent can split its work: `tjorch task new …` inside a turn creates a child task, and `tjorch turn wait
"…" --for-children` parks the parent until the children are done.

An agent that ends without choosing gets one reminder. A turn cut off by a restart of the server, a
used-up quota or passing trouble at the provider goes on by itself. Every other failure
comes to you with the reason. If it is the account that does not work, because its login was revoked or a bill
was refused, you hear of that once, and all its tasks wait in the queue until it works again.

## Agents and accounts

The first `tjorch serve` writes `~/.tjorch/config.toml` with every setting and its default, unless there is one already.
`tjorch check` says what is wrong with it, without starting anything. An agent is a few lines:

```toml
[agents.claude]
adapter = "claude"
command = "claude"
args = ["--dangerously-skip-permissions"]

[agents.codex]
adapter = "codex"
command = "codex"
args = ["--dangerously-bypass-approvals-and-sandbox", "--skip-git-repo-check"]
terminalArgs = ["--dangerously-bypass-approvals-and-sandbox"]

[agents.other]
command = "my-agent"          # generic adapter: the brief on stdin, or in place of {prompt}

[accounts.claude]
parallel = 2                  # turns running on it at the same time
reserve = 0.2                 # agents leave this share of its quota to you
```

If you have several logins for one program, name them all. Each new task gets the one that has used the least of its
quota, and when one is used up in the middle of a task, the next takes over by itself:

```toml
[agents.codex]
accounts = ["work", "second"]

[accounts.work]
env = { CODEX_HOME = "/home/me/.codex-work" }
reserve = 0.2

[accounts.second]
env = { CODEX_HOME = "/home/me/.codex-second" }
```

[docs/agents.md](agents.md#several-accounts) has the rest: shared sessions, prepaid credits, what is known of a quota.

With the `claude`, `codex` and `opencode` adapters TJorch continues a session while it is warm and small
(under 30 minutes and 60,000 tokens of context by default) and starts fresh otherwise, shows the output as it
happens, and records tokens and what is known of the quota. The adapter `acp` runs every agent that speaks the
[Agent Client Protocol](https://agentclientprotocol.com). Any other CLI that can run shell commands works with
the generic adapter.

`tjorch agents` says which agents are installed, logged in and usable, and what to write for others. TJorch
never logs in for you: subscriptions are used through the program their provider allows.
[docs/agents.md](agents.md) says which that is.

Agents get a short list of environment variables (`PATH`, `HOME` and the like). If yours needs more, for
example an API key, name it: `passEnv = ["ANTHROPIC_API_KEY"]`.

Three settings narrow what tasks can ask of the machine, whoever creates them. `directories = ["~/code"]` lets them name only
directories in there, besides those of the docks. `terminals = false` lets nobody open the session of an agent in a terminal,
and `probes = false` lets no automation run a program of its own. They stop mistakes; what an agent can reach is decided by
the user it runs as ([docs/separate-user.md](separate-user.md)).

`turnBudget` and `tokenBudget` limit what a task may use together with the tasks created from it. A spent
budget is a question to you; it never ends a task. `tjorch pause "<reason>"` lets no new turn start.

`tjorch usage` shows the turns and tokens of the last 30 days; `--by project`, `task`, `automation`, `agent`,
`model` or `space` tells them apart, `--by day,project` for each day. `tjorch quotas` shows how much of each
account's quota is used, when it starts anew, when that was measured, and which account a new task gets. The numbers
come from the agents themselves, with each turn; an idle Codex account is asked through Codex now and then.
`tjorch release <account>` lifts what holds an account: you have logged in again, paid, or bought more quota.

## Spaces and docks

A task lives in a **space**. The space says in which dock every task starts, which other docks it may
have, who sees it, which agent works by default, and in which language questions are written. You have one
of your own from the first start; make others for teams, customers or anything you want to keep apart:

```sh
tjorch docks                                                 # the docks of this machine
tjorch space new shop --entry shop --with tools --on-request billing --member kim --language de
tjorch task new "Why is the import slow?" --space shop --dock billing
tjorch task move 12 --to shop                                # begins anew there, with its notes
tjorch space update shop --runner desktop                    # goes to another machine; asks first
```

A dock outside of the list is refused, for people and agents alike, and nobody but the members sees a space,
its tasks, questions and automations. This is a rule of the server, not a file permission: agents that run as
one OS user can read whatever that user can.

Docks come from [agentdock](https://github.com/TueJon/agentdock), which ships with TJorch; see
[docs/agentdock.md](agentdock.md).

## Instructions

Besides the dock, TJorch tells every agent three things: how a turn ends, a text for the whole installation,
and a text of the space. What an agent may do without asking belongs there.

```sh
tjorch instructions show --space shop          # all of it, with sizes
tjorch instructions edit space --space shop    # in your editor
tjorch instructions versions space --space shop
tjorch instructions brief --task 12            # exactly what its next agent gets
```

Only people change them, every version is kept, and agents that start from then on get the new text.

## What a task writes

A task names the git checkouts it changes. By default it is the directory you are in.

```sh
tjorch task new "Why is the import slow?" --read-only        # locks nothing
tjorch task new "Fix the import" --worktree                  # on a branch of its own
tjorch task new "Rename the field" --writes ../api --writes ../web
```

A checkout is locked for its task from the first turn until the task is finished, so that nobody builds on
half-done work. Tasks with `--worktree` get a git worktree of their own and work side by side, on whatever branch their agent chooses;
`tjorch space update <id> --worktree` makes that the default of a space. `tjorch locks` shows who keeps a checkout
and who waits for it.

## Take over

```sh
tjorch session takeover 1          # after the running turn; --now stops it
tjorch session attach 1            # the agent's own CLI session, in your terminal
tjorch session handback 1 "Rebased by hand. Run the tests, then finish."
```

The terminal runs where the agent does: closing the window or losing the connection ends nothing, and attaching
again shows the screen as it is. The agent continues only after the hand-back, with your note and in the
same session. Claude Code and Codex ask once whether you trust a folder you have never opened with them;
answer that in the terminal.

## Automations

An automation creates ordinary tasks: when you start it, on a schedule, or for an event.

```sh
tjorch automation new "Write the weekly summary" --title "Weekly summary"          # by hand
tjorch automation new "Bring the site back to the latest version" \
  --schedule "0 7 * * 1-5" --timezone Europe/Vienna \
  --probe ./examples/sites-probe.py --probe https://example.com/sites.json \
  --purpose "Every site runs the latest version" \
  --scope "Read anything. Repeat a deployment once."
tjorch automation new "Look at the failed build" --webhook   # prints its address and secret, once
tjorch automation new "Answer the review" --event ci:review  # an event of a plugin
tjorch automation run 1      # any of them, at any time
tjorch automation show 1     # runs with outcome and cost, findings, questions asked this month
```

`duplicate` makes a copy that is switched off, and `remove` deletes an automation; its runs and tasks can
still be read. `--scope` is a text for the agent: what it may do without asking.

A **probe** runs first, without an agent, and prints one JSON line per thing that needs somebody: `{"key":
"…", "title": "…", "body": "…"}`. A new key gets a task. While that is at work, and for a week after it, the
same key starts nothing; a key the probe stops reporting is over. A failing probe is reported after two
failures in a row. Without a probe every run creates one task. A probe runs as the user and with the environment of the
automation's agent (`passEnv` names what else it needs) and has five minutes. Only an operator
can set one, and none at all with `probes = false`.

An **event** starts one run, in the order of arrival. It carries a key, so that the same event starts nothing
twice, and up to 16 KB of JSON that the agent gets as data:

```sh
curl -X POST http://127.0.0.1:4580/api/v1/webhooks/3 -H "Authorization: Bearer $SECRET" \
  -H "Idempotency-Key: build-4711" -H "Content-Type: application/json" -d '{"build": 4711}'
```

Webhooks signed as GitHub does it (`X-Hub-Signature-256`) work as they are.

## Plugins

A plugin adds what only your surroundings know: a condition tasks can wait for ("the build is through"), something that
hears every event and passes questions on to a chat app, events that start automations, pages and webhooks, a login, the choice of accounts. It is a
folder with a manifest and one module in TypeScript or JavaScript:

```sh
tjorch plugin check ./examples/first-plugin   # reads the manifest and says what is missing; runs nothing
tjorch plugin add ./examples/first-plugin
tjorch plugin list
```

A plugin runs inside the server and can do whatever it can. So it runs only after you added it, and only in the version you
added. One that throws, also where nobody waits for it, is switched off with a reason, and everything else goes on. There is
no wall around it, though: one that never returns from a loop or ends the process takes the server with it.
[docs/plugins.md](plugins.md) leads from an empty folder to a private plugin for a company.

## API

The CLI, the web UI and your own clients use the same HTTP API. `@tjorch/client` has the types of every
record and route, and a small client:

```ts
import { TjorchClient } from "@tjorch/client";

const tjorch = new TjorchClient({ url: "http://127.0.0.1:4580", token });
const { items } = await tjorch.decisions();
await tjorch.answer(items.map((d) => ({ decision: d.id, revision: d.revision, option: d.options[0].id })));
for await (const event of tjorch.followEvents(cursor)) console.log(event.kind);
```

`@tjorch/client` is not on npm yet; it lies in `packages/client`. Lists come in pages. A stream that breaks off goes on
where it was; if the server was restored from a copy meanwhile and knows less than the client has seen, it says
`cursor_ahead`: load everything anew and follow from there. Every write carries a request key, so a request repeated
after a lost connection has its effect once. While another program writes to the database, or its disk is full, the
server refuses with `busy` (503) and has changed nothing; the client asks again for some seconds. `storage_full` (507)
means that the server takes no new files until somebody makes room. What a write takes is in [docs/api.md](api.md),
and a field that is not there is refused.

The web UI that comes along is small. `ui = "/srv/my-ui/dist"` in `config.toml` serves the built files of
another one in its place, from the same address, so that logging in and the terminal work as they do. It is a
page `index.html` that routes behind `#`. Browsers keep what lies in `assets/` under a name with a hash, and ask
again for everything else; a new build is there with the next visit. A page may load only from its own address.

## Access

TJorch listens on `127.0.0.1`. The CLI uses the operator token in `~/.tjorch/operator-token`; whoever has it is
you. On another machine `tjorch login <address>` lets it in as whoever confirms that in a browser. To reach TJorch from elsewhere, put a proxy, VPN or tunnel with HTTPS in front and name the address:
`publicUrls = ["https://tjorch.example.com"]`. With such an address TJorch can also tell people on their devices when something
waits for them ([docs/push.md](push.md)).

Other people, and you without the token, log in with a password. `tjorch person invite kim` prints a link with
which Kim sets hers. If you have a central login already, a plugin takes its place; there is one for OpenID
Connect in [examples/oidc-login](../examples/oidc-login/index.mjs). See [docs/login.md](login.md).

Questions go to the person a task works for, who alone can answer them or hand them on, and only who took over
a session can type in it. Programs answer nothing.

## Data

Everything lives in `~/.tjorch` (or `$TJORCH_HOME`): `tjorch.db`, `config.toml`, `operator-token`, the output of the
turns, attachments, worktrees, the plugins you added and what they keep, and the first dock if TJorch made it. agentdock
keeps the list of docks in `~/.config/agentdock`. What tasks leave behind is kept unless you say otherwise
(`keepFilesDays`, `keepEventsDays`). A machine that only has agents keeps the output and the worktrees of its own turns, and has a
`keepFilesDays` of its own for the output.
Database, attachments and copies together take 20 GB at most (`maxStorageGb`): TJorch tells you at 80 percent, and at 95
it takes no new files; `tjorch storage` says what takes the room. The server copies its database once a day into
`backups/`; `tjorch backup <file>` makes a copy at any time. What else to keep, and how to go back:
[docs/operation.md](operation.md#copies-of-the-database).
