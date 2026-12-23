# tjorch

Run coding agents on tasks. One server, one SQLite file, any agent CLI.

You give tjorch a task with a goal. It starts an agent (Claude Code, Codex, or any other CLI) in
your workspace. The agent works in *turns*, and **every turn must end with an explicit next
action**: done, ask you something, wait for a condition, hand back, or start again. If an agent
crashes or forgets, the task comes to you with the reason. tjorch never guesses what an agent meant.

> Status: early. Expect changes before 1.0. [DESIGN.md](DESIGN.md) describes the model and the
> reasoning, [docs/requirements.md](docs/requirements.md) what is tested.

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

An npm package will follow.

In another terminal, in the directory the agent should work in:

```sh
tjorch task new "Add a --json flag to the export command and cover it with a test"
tjorch task list
tjorch task show 1
tjorch task log 1 --follow
tjorch open        # prints the link to the web UI
```

When a task needs you, it says so:

```sh
tjorch decision list                       # every open question, answerable without reading more
tjorch decision answer 4@1=Merge 7@1=Keep  # one or many; <id>@<revision>=<option or text>
tjorch task message 1 "Also update the README"
tjorch waits                               # what tasks hang on, and since when
```

## How a turn ends

Inside a turn the agent uses the same CLI to say what happens next:

| Command | Meaning |
|---|---|
| `tjorch turn done "<result>"` | the goal is reached |
| `tjorch turn ask "<question>" --recommend "<option>" --option "<other>"` | I need a decision |
| `tjorch turn wait "<reason>" --check <name> --arg key=value --until +2h` | wake me when the condition is true |
| `tjorch turn wait "<reason>" --until <time>` \| `--for-task <id>` \| `--for-children` | park until then |
| `tjorch turn handback "<reason>"` | I cannot continue; you decide |
| `tjorch turn next "<notes>"` | start me again with an empty context |

`tjorch turn checkpoint "<notes>"` saves the agent's notes without ending the turn.

An agent that ends without choosing gets a single reminder turn. A turn that is cut off by a server
restart, a kill from outside or a used-up quota with a known reset continues by itself, once. Every
other failure comes to you with the reason.

Waiting costs no agent: the server checks the condition (a time, another task, or a check provided
by a plugin, such as "CI of this pull request finished") and wakes the agent with the evidence.

An agent can split work by creating tasks itself: `tjorch task new …` inside a turn creates a
child task, and `tjorch turn wait "…" --for-children` parks the parent until they are done.

## Agents

An agent is a few lines in `~/.tjorch/config.toml`:

```toml
[agents.claude]
adapter = "claude"
command = "claude"
args = ["--dangerously-skip-permissions"]

[agents.codex]
adapter = "codex"
command = "codex"
args = ["--dangerously-bypass-approvals-and-sandbox", "--skip-git-repo-check"]

[agents.other]
command = "my-agent"          # generic adapter: the brief on stdin, or in place of {prompt}
args = ["--yes"]
```

With the `claude` and `codex` adapters tjorch continues a session while it is warm and small
(under 30 minutes and 60,000 tokens of context by default) and starts fresh otherwise, shows the
turn's output as it happens, and records the tokens of each turn. Any other CLI that can run shell
commands works with the generic adapter.

Agents run with your user's permissions in the workspace you give them, and they could read the
operator token in the data directory. Run tjorch as a separate OS user or in a container if you do
not trust what an agent may do.

## Take over

```sh
tjorch session takeover 1          # after the running turn; --now stops it
tjorch session attach 1            # the agent's own CLI session, in your terminal
tjorch session handback 1 "Rebased by hand. Run the tests, then finish."
```

The terminal lives on the server: closing the window or losing the connection ends nothing, and
attaching again shows the screen as it is. The agent continues only after the hand-back, with your
note and in the same session.

## Workspaces

A workspace is a directory. With `--worktree` a task gets its own git worktree on its own branch, so
several tasks can work on one repository at once. Plugins add other kinds: with
`@tjorch/plugin-agentdock`, `tjorch task new "…" --provider agentdock --workspace <dock>` runs a
task in an agentdock dock.

## Limits

`config.toml` sets how many turns run at once (`maxParallel`), per workspace and per agent account
(`[limits]`), and how many turns and tokens a task may use together with the tasks created from it
(`turnBudget`, `tokenBudget`, or `--turns` and `--tokens` per task). A used-up budget brings the
task to you; it never ends it. `tjorch task urgent <id>` puts a task in front of the queue.

## Automations

```sh
tjorch automation new "Find out why the nightly build is red and fix it" \
  --schedule "0 7 * * 1-5" --timezone Europe/Vienna \
  --probe ./scripts/nightly-is-red.sh \
  --purpose "A red build is fixed before the team starts" \
  --scope "Read anything. Restart the build once. Revert a commit that is yours." \
  --questions 4
tjorch automation show 1     # runs with outcome and cost, questions asked this month
tjorch automation run 1
```

The probe runs first and decides whether an agent is needed: exit 0 means nothing to do, exit 10
means a finding (what it printed goes into the task's goal), anything else is a failed run, reported
after two in a row. Without a probe every run creates a task. Beyond its questions per month an
automation's questions are grouped into one per day; they are never answered or dropped for you.

## Plugins

```js
// ~/.tjorch/ci.mjs
export default {
  name: "ci",
  apiVersion: 2,
  register(api) {
    // A condition tasks can wait on: `tjorch turn wait "CI" --check ci:run --arg pr=12 --until +2h`
    api.checks.register("run", {
      async poll({ pr }) {
        const run = await (await fetch(`${api.config.url}/pulls/${pr}/ci`)).json();
        return { done: run.finished, evidence: { conclusion: run.conclusion, url: run.url } };
      },
    });
    // Every event, in order, again after a failure.
    api.onEvent(async (event) => {
      if (event.kind !== "decision.asked") return;
      const wait = api.tasks.wait(event.taskId);
      await fetch(api.config.webhook, { method: "POST", body: `Task ${event.taskId} asks: ${wait.decision.question}` });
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

Plugins provide checks and workspace providers, get every event in order and use the same task
commands as the CLI. They depend on `@tjorch/plugin-api` only, so upgrading tjorch does not break
them.

## API

Everything the CLI does goes through the HTTP API v1, which the web UI and your own clients use too.
`@tjorch/client` has the types of every record and route and a small client:

```ts
import { TjorchClient } from "@tjorch/client";

const tjorch = new TjorchClient({ url: "http://127.0.0.1:4580", token });
const { decisions } = await tjorch.decisions();
await tjorch.answer(decisions.map((d) => ({ decision: d.wait.id, revision: d.wait.decision.revision, option: "1" })));
for await (const event of tjorch.followEvents(cursor)) console.log(event.kind);
```

Every write carries a request key, so a request repeated after a lost connection has its effect once.

## Access

tjorch has no login. It listens on `127.0.0.1`, and every request needs the operator token stored
in `~/.tjorch/operator-token`, which the CLI reads by itself. To reach it from elsewhere, put your
own authentication in front (reverse proxy, VPN, SSH tunnel).

## Data

Everything lives in `~/.tjorch` (or `$TJORCH_HOME`): `tjorch.db`, `config.toml`, `operator-token`,
`turns/<id>.jsonl` and `worktrees/`. Back up the directory while the server is stopped.

## Development

```sh
pnpm install
pnpm build
pnpm test
```

See [DESIGN.md](DESIGN.md) for the model and the reasoning.

## License

Apache-2.0. Copyright 2026 Jonas Tüchler.
