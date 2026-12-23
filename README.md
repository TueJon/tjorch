# tjorch

Run coding agents on tasks. One server, one SQLite file, any agent CLI.

You give tjorch a task with a goal. It starts an agent (Claude Code, Codex, OpenCode, or any other CLI) in your
project. The agent works in *turns*, and **every turn must end with an explicit ending**: done, a
question to you, a wait for a condition, stuck, or a fresh start. If an agent crashes or forgets, the
task comes to you with the reason. tjorch never guesses what an agent meant.

> Status: early. Expect changes before 1.0. [DESIGN.md](DESIGN.md) describes the model and the
> reasoning, [docs/requirements.md](docs/requirements.md) what is tested and why.

**Know this before you start it:** the default configuration runs agents with all permission checks of
their CLI off, because nobody is there to confirm anything. Such an agent can do whatever your user can,
including reading the operator token of tjorch itself, and with it answer its own questions. What keeps it
from that is a user of its own on the machine: one line per agent, checked before every first start, see
[docs/separate-user.md](docs/separate-user.md). Without it, the limits tjorch sets are instructions and
bookkeeping, not a security boundary.

## Quick start

Requires Node.js 24 or newer, a C++ compiler for the terminal's native part, and at least one agent
CLI on your PATH.

```sh
git clone https://github.com/TueJon/tjorch.git
cd tjorch
pnpm install && pnpm build
npm link ./packages/cli      # puts `tjorch` on your PATH
tjorch serve
```

In another terminal, in the directory the agent should work in:

```sh
tjorch task new "Add a --json flag to the export command and cover it with a test"
tjorch task list
tjorch task log 1 --follow
tjorch open        # prints the link to the web UI
```

When a task needs you, it says so:

```sh
tjorch decision list                       # every open question, answerable without reading more
tjorch decision answer 4@1=Merge 7@1=Keep  # one or many: <id>@<revision>=<option or text>
tjorch decision take-back 7@1              # within a few seconds, before anything has started
tjorch decision later 9 --until +1d
tjorch task message 1 "Also update the README"
tjorch waits                               # what tasks hang on, and since when
```

`tjorch help` lists every command.

## How a turn ends

Inside a turn the agent uses the same CLI:

| Command | Meaning |
|---|---|
| `tjorch turn done "<result>"` | the goal is reached |
| `tjorch turn ask "<question>" --recommend "<option>" --option "<other>"` | a person decides |
| `tjorch turn wait "<reason>" --check <name> --arg key=value --until +2h` | wake me when the condition is true |
| `tjorch turn wait "<reason>" --until <time>` \| `--for-task <id>` \| `--for-children` | wake me then |
| `tjorch turn stuck "<reason>"` | I cannot continue; a person takes the next move |
| `tjorch turn fresh "<notes>"` | start me again with an empty context |

The next turn often starts without this one's memory. So before it asks, waits or gives up, an agent has to
save **notes** for whoever continues, with `--notes` or, at any time during the turn, with `tjorch turn
checkpoint "<notes>"`.

Waiting costs no agent: the server checks the condition (a time, another task, or a check a plugin
provides, such as "CI of this pull request finished") and wakes the agent with the evidence. Every wait has
a deadline, and one for something that is itself stuck ends early.

An agent can split its work: `tjorch task new …` inside a turn creates a child task, and `tjorch turn wait
"…" --for-children` parks the parent until the children are done.

An agent that ends without choosing gets one reminder. A turn cut off by a restart of the server, a
used-up quota or trouble at the provider goes on by itself, a limited number of times. Every other failure
comes to you with the reason.

## Agents and accounts

`tjorch serve` writes `~/.tjorch/config.toml` with every setting and its default. An agent is a few lines:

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

With the `claude`, `codex` and `opencode` adapters tjorch continues a session while it is warm and small
(under 30 minutes and 60,000 tokens of context by default) and starts fresh otherwise, shows the output as it
happens, and records tokens and what is known of the quota. The adapter `acp` runs every agent that speaks the
[Agent Client Protocol](https://agentclientprotocol.com). Any other CLI that can run shell commands works with
the generic adapter.

`tjorch agents` says which agents are installed, logged in and usable, and what to write for others. tjorch
never logs in for you: subscriptions are used through the program their provider allows.
[docs/agents.md](docs/agents.md) says which that is.

Agents get a short list of environment variables (`PATH`, `HOME` and the like). If yours needs more, for
example an API key, name it: `passEnv = ["ANTHROPIC_API_KEY"]`.

`turnBudget` and `tokenBudget` limit what a task may use together with the tasks created from it. A spent
budget is a question to you; it never ends a task. `tjorch pause "<reason>"` lets no new turn start.

## What a task reads and what it writes

A task's **context** is where the agent gets its instructions from: a directory, or whatever a plugin
provides. What it **writes** are git checkouts. By default both are the directory you are in.

```sh
tjorch task new "Why is the import slow?" --read-only        # locks nothing
tjorch task new "Fix the import" --worktree                  # on a branch of its own
tjorch task new "Rename the field" --writes ../api --writes ../web
```

A checkout is locked for its task from the first turn until the task is finished, so that nobody builds on
half-done work. Tasks with `--worktree` get a git worktree of their own and work side by side.

With `@tjorch/plugin-agentdock` a context can be a dock of
[agentdock](https://github.com/TueJon/agentdock); see [docs/agentdock.md](docs/agentdock.md).

## Take over

```sh
tjorch session takeover 1          # after the running turn; --now stops it
tjorch session attach 1            # the agent's own CLI session, in your terminal
tjorch session handback 1 "Rebased by hand. Run the tests, then finish."
```

The terminal lives on the server: closing the window or losing the connection ends nothing, and attaching
again shows the screen as it is. The agent continues only after the hand-back, with your note and in the
same session. Claude Code and Codex ask once whether you trust a folder you have never opened with them;
answer that in the terminal.

## Rules

What you keep saying yes to can become a rule. An agent names what it wants to do (`--action merge --target
acme/web --fact tests=green`), and a rule you gave answers in your name:

```sh
tjorch rule new --from 12                                    # what you have allowed; shows all of it first
tjorch rule new --class merge --target "acme/*" --if tests=green --if "lines<=200" --project web --uses 20
tjorch rule show 3                                           # every use, with its question
tjorch rule revoke 3
```

Anything a rule does not clearly cover comes to you, with the reason. The facts are the agent's word; what
must not be taken on trust goes into a `--premise`, a check the server makes itself. A rule is asked again at
the moment its answer takes effect, so revoking it also stops what is just under way. `neverByRule` in the
configuration names what no rule may allow.

## Automations

```sh
tjorch automation new "Bring the site back to the latest version" \
  --schedule "0 7 * * 1-5" --timezone Europe/Vienna \
  --probe ./examples/sites-probe.py --probe https://example.com/sites.json \
  --purpose "Every site runs the latest version" \
  --scope "Read anything. Repeat a deployment once." \
  --questions 4
tjorch automation show 1     # runs with outcome and cost, findings, questions asked this month
tjorch automation run 1
```

The probe runs first, without an agent, and prints one JSON line per thing that needs somebody: `{"key":
"…", "title": "…", "body": "…"}`. A new key gets a task. While that is at work, and for a week after it, the
same key starts nothing; a key the probe stops reporting is over. A failing probe is reported after two
failures in a row. Without a probe every run creates one task.

Beyond its questions per month an automation's questions are grouped into one per day. They are never
answered or dropped for you.

## Plugins

```js
// ~/.tjorch/ci.mjs
export default {
  name: "ci",
  apiVersion: 2,
  register(api) {
    // A condition tasks can wait on: tjorch turn wait "CI" --check ci:run --arg pr=12 --until +2h
    api.checks.register("run", {
      async poll({ pr }) {
        const run = await (await fetch(`${api.config.url}/pulls/${pr}/ci`)).json();
        return { done: run.finished, evidence: { conclusion: run.conclusion, url: run.url } };
      },
    });
    // Every event in order. If this throws, the same event comes again.
    api.onEvent(async (event) => {
      if (event.kind !== "decision.asked") return;
      const { question, person } = event.payload.decision;
      const res = await fetch(api.config.webhook, { method: "POST", body: `${person}: ${question}` });
      if (!res.ok) throw new Error(`the webhook answered ${res.status}`);
    });
  },
};
```

```toml
plugins = ["./ci.mjs"]

[plugin.ci]
url = "https://ci.example.com"
webhook = "https://example.com/hook"
```

A plugin can provide checks, contexts and agents, choose the account a turn runs on, log people in, and use
the task commands, also on behalf of a person it has verified. It depends on `@tjorch/plugin-api` only.

To use one somewhere else, put it in a folder with a manifest and add it: `tjorch plugin add ./ci`. It runs
inside the server, so it runs only after you added it, and only in the version you added. One that breaks is
switched off with a reason and stops nothing else. See [docs/plugins.md](docs/plugins.md).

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

Lists come in pages, and a stream that breaks off goes on where it was. Every write carries a request key, so
a request repeated after a lost connection has its effect once.

## Access

tjorch listens on `127.0.0.1`. The CLI uses the operator token in `~/.tjorch/operator-token`; whoever has it is
you. To reach tjorch from elsewhere, put a proxy, VPN or tunnel with HTTPS in front and name the address:
`publicUrls = ["https://tjorch.example.com"]`.

Other people, and you without the token, log in with a password. `tjorch person invite kim` prints a link with
which Kim sets hers. If you have a central login already, a plugin takes its place; there is one for OpenID
Connect in [examples/oidc-login](examples/oidc-login/index.mjs). See [docs/login.md](docs/login.md).

Questions go to the person a task works for, who alone can answer them or hand them on, and only who took over
a session can type in it. Programs answer nothing.

## Data

Everything lives in `~/.tjorch` (or `$TJORCH_HOME`): `tjorch.db`, `config.toml`, `operator-token`, the output
of the turns, attachments, worktrees and the plugins you added. Back up the directory while the server is stopped.

## Development

```sh
pnpm install
pnpm build
pnpm typecheck
pnpm test
```

## License

Apache-2.0. Copyright 2026 Jonas Tüchler.
