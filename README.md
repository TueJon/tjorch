<p align="center">
  <img src="assets/banner.svg" alt="TJorch: your coding agents work, you decide" width="100%">
</p>

<p align="center">
  <a href="https://github.com/TueJon/tjorch/actions/workflows/ci.yml"><img src="https://github.com/TueJon/tjorch/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <img src="https://img.shields.io/badge/node-24%2B-3c873a" alt="Node.js 24 or newer">
  <img src="https://img.shields.io/badge/self--hosted-one%20SQLite%20file-5d4fb8" alt="Self-hosted, one SQLite file">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-blue" alt="Apache 2.0"></a>
</p>

One coding agent is easy: you sit there and watch. With five you have five terminals, and in one of them somebody has been
waiting for your answer for an hour.

**TJorch runs your agents and calls you only when it needs you.** You write down what you want done. Claude Code, Codex,
OpenCode or any other agent CLI works on it, with the login you already have, on your own machine. When something is for you
to decide, you get a question that you can answer without opening a single file.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/question-dark.png">
    <img src="assets/question-light.png" alt="A question of an agent in the web UI: what it is about, two options with what each brings about, and a field for an answer of your own" width="820">
  </picture>
</p>

## Why it works

**Every turn ends on purpose.** An agent cannot just stop. It has to say how its turn ends, and TJorch does the rest:

| The agent says | What happens |
|---|---|
| **done**: "The button now says Pay now" | You see the result |
| **ask**: a question with options | You decide, whenever you like; the agent goes on with your answer |
| **wait**: for a build, a time, another task | The server looks. No agent runs, no tokens are used |
| **stuck**: and why | It comes to you with the reason |
| **fresh**: with notes | It starts again with an empty context |

**Nothing is guessed.** An agent that crashes, a quota that is used up, a restart in the middle of the work: TJorch goes on by
itself where that is safe, and otherwise tells you what happened.

**Questions are made for people.** What is it about, why now, what does each option bring about. TJorch refuses questions full of
hashes and file paths and has the agent write them again.

## What you get

- **Many tasks at once.** Each in its own git worktree, or with a lock on the checkout, so that they do not get into each
  other's way.
- **Several accounts.** A new task gets the login with the most quota left, and when one runs out, the next takes over. You can
  keep a share for yourself.
- **Take over at any time.** Open the agent's own session in your terminal, do your part, and hand it back with a note.
- **Automations.** On a schedule, for a webhook, or when a small script finds something to do.
- **Spaces.** Your team, a customer, your private things: each with its own people, instructions and tools.
- **One machine or many.** The server on a small host, the agents on your laptop and your workstation. No open port there.
- **Plugins and an API.** A chat app, your code host, your central login, or a whole interface of your own.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/tasks-dark.png">
    <img src="assets/tasks-light.png" alt="The list of tasks: two need you, one is running, one waits, one is finished" width="820">
  </picture>
</p>

It is one process and one SQLite file. No message queue, no cluster, no account anywhere, and nothing sent home.

## Quick start

You need

- Linux, git, [Node.js](https://nodejs.org) 24 or newer and [pnpm](https://pnpm.io/installation) 10.26 or newer,
- Python 3.9 or newer as `python3`; for sessions in a terminal also `make` and a C++ compiler,
- an agent CLI you are logged in with, such as `claude` or `codex`. [Without one](#without-an-agent) you can still look around.

> [!WARNING]
> **Agents run without asking for permission.** Nobody is there to click "allow", so the default configuration switches the
> confirmations of their CLI off. Such an agent can do whatever your user can, and it uses up your subscription or costs money.
> `turnBudget` and `maxParallel` limit how much; [a user of its own](docs/separate-user.md) limits what it can reach. Please
> read [SECURITY.md](SECURITY.md) before you give it real work.

```sh
git clone https://github.com/TueJon/tjorch.git
cd tjorch
pnpm install && pnpm build
mkdir -p ~/.local/bin && ln -s "$PWD/packages/cli/bin/tjorch" ~/.local/bin/
tjorch serve
```

In another terminal, in the git repository the agent should work on:

```sh
tjorch agents      # which agents are installed and logged in, and what to write for others
tjorch task new "Add a --json flag to the export command and cover it with a test"
tjorch task log 1 --follow
tjorch open        # prints the link to the web UI
```

When it needs you:

```console
$ tjorch decision list
decision 1 (revision 1) · task 1: Make the import fast
  Import in batches, or in the background?
  The import takes 11 minutes because it writes every row by itself. Both ways fix it; they differ in what customers see.
    1) In batches  (recommended)
       done in about 20 seconds, nothing changes for customers
    2) In the background
       customers can go on working and get a message at the end

$ tjorch decision answer 1@1="In batches"
```

`tjorch stop`, or Ctrl-C, ends the server; the next start goes on where it was. From here, [the guide](docs/guide.md) shows
everything you can do, and [docs/setup.md](docs/setup.md) how to make it a service or spread it over several machines.

### Without an agent

Any program can play the agent. This one reads what it is told and says that it is done. Write it into
`~/.tjorch/config.toml` before the first start, or into a directory of its own that `TJORCH_HOME` names:

```toml
[agents.pretend]
command = "sh"
args = ["-c", "cat; tjorch turn done 'Read it and did nothing'"]
```

`tjorch task new "Look around" --read-only` and `tjorch task log 1` then show the whole brief an agent gets.

## Goes well with agentdock

Every task starts in a *dock*: a directory with the instructions, skills and tools for one kind of work, as
[agentdock](https://github.com/TueJon/agentdock) defines it. It ships with TJorch. If you have no dock, the first start makes one in
`~/.tjorch/dock`; write into its `AGENTS.md` what every agent should know about you and your projects. If you have several,
TJorch asks you to name one. [How they work together](docs/agentdock.md)

## Where it stands

TJorch is young, and its author works with it. The latest [release](https://github.com/TueJon/tjorch/releases) is 0.1.1, and nothing is on npm yet.
Until 1.0 commands, settings and the API may change, and the [changelog](CHANGELOG.md) says how. It is developed and used on Linux. On macOS it is still an experiment: the tests
pass there, but [one question is open](CONTRIBUTING.md#on-a-mac), and nobody has worked with it yet. Windows does not work.

It is not a sandbox, and no replacement for reading what your agents have built.

## Documentation

| | |
|---|---|
| **Use it** | [Guide](docs/guide.md) · [agents, logins and several accounts](docs/agents.md) · [docks](docs/agentdock.md) |
| **Run it** | [Setup on one or several machines](docs/setup.md) · [operation, updates and copies](docs/operation.md) · [login for other people](docs/login.md) · [a user of its own for agents](docs/separate-user.md) · [push messages](docs/push.md) |
| **Build on it** | [Plugins](docs/plugins.md) · [API](docs/api.md) · [design and reasons](DESIGN.md) · [what is tested](docs/requirements.md) |
| **Take part** | [Contributing](CONTRIBUTING.md) · [security](SECURITY.md) · [changelog](CHANGELOG.md) |

## License

[Apache 2.0](LICENSE) © Jonas Tüchler. The copy of agentdock in `packages/agentdock` is under the [MIT license](packages/agentdock/agentdock/LICENSE).
