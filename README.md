# tjorch

Run coding agents on tasks. One server, one SQLite file, any agent CLI.

You give tjorch a task with a goal. It starts an agent (Claude Code, Codex, or any other CLI) in
your workspace. The agent works in *turns*, and **every turn must end with an explicit next
action**: continue, ask you something, wait, hand back, or done. If an agent crashes or forgets,
the task comes to you with the reason — tjorch never guesses and never silently retries.

> Status: early. The task engine, CLI, web UI, automations and plugin API work and are tested.
> Expect changes before 1.0.

## Quick start

Requires Node.js 24 or newer and at least one agent CLI on your PATH.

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
tjorch task log 1
tjorch open        # prints the link to the web UI
```

When a task needs you, it says so:

```sh
tjorch task list --state waiting
tjorch task answer 1 "Use the existing serializer"
tjorch task message 1 "Also update the README"
```

## How a turn ends

Inside a turn the agent uses the same CLI to say what happens next:

| Command | Meaning |
|---|---|
| `tjorch turn next "<handover>"` | I need another turn |
| `tjorch turn ask "<question>" --option yes --option no` | I need a decision |
| `tjorch turn wait "<reason>" --until 2026-01-31T09:00:00Z` | park until a time, or `--for-task <id>`, or `--for-children` |
| `tjorch turn handback "<reason>"` | I cannot continue; you decide |
| `tjorch turn done "<result>"` | the goal is reached |

An agent that ends without one gets a single reminder turn. After that, and after any crash,
timeout, stop or server restart, the task waits for you.

An agent can split work by creating tasks itself: `tjorch task new …` inside a turn creates a
child task, and `tjorch turn wait "…" --for-children` parks the parent until they are done.

## Agents

An agent is a few lines in `~/.tjorch/config.toml`:

```toml
[agents.claude]
command = "claude"
args = ["-p", "--dangerously-skip-permissions"]

[agents.codex]
command = "codex"
args = ["exec", "--dangerously-bypass-approvals-and-sandbox", "-"]
```

The turn brief is passed on stdin, or in place of `{prompt}` in an argument. tjorch does not parse
the agent's output, so any CLI that can run shell commands works. Agents run with your user's
permissions in the workspace you give them; run tjorch as a separate OS user or in a container if
you do not trust what an agent may do.

## Automations

```sh
tjorch automation new "Check the nightly build and fix what broke" --schedule "0 7 * * 1-5"
tjorch automation list
tjorch automation run 1
```

A schedule creates ordinary tasks. Nothing else about them is special.

## Plugins

```js
// ~/.tjorch/notify.mjs
export default {
  name: "notify",
  apiVersion: 1,
  register(api) {
    api.onEvent(async (event) => {
      if (event.kind !== "task.waiting") return;
      const task = api.tasks.get(event.taskId);
      await fetch(api.config.webhook, { method: "POST", body: `Task ${task.id} needs you: ${event.payload.reason}` });
    });
  },
};
```

```toml
plugins = ["./notify.mjs"]

[plugin.notify]
webhook = "https://example.com/hook"
```

Plugins get every task event in order (again after a failure) and the same commands as the CLI.
They depend on `@tjorch/plugin-api` only, so upgrading tjorch does not break them.

## Access

tjorch has no login. It listens on `127.0.0.1`, and every request needs the operator token stored
in `~/.tjorch/operator-token`, which the CLI reads by itself. To reach it from elsewhere, put your
own authentication in front (reverse proxy, VPN, SSH tunnel).

## Data

Everything lives in `~/.tjorch` (or `$TJORCH_HOME`): `tjorch.db`, `config.toml`, `operator-token`
and `turns/<id>.log`. Back up the directory while the server is stopped.

## Development

```sh
pnpm install
pnpm build
pnpm test
```

See [DESIGN.md](DESIGN.md) for the model and the reasoning.

## License

Apache-2.0. Copyright 2026 Jonas Tüchler.
