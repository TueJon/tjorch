# Agents as a user of their own

Out of the box agents run as the user who runs `tjorch serve`. They can then read what that user can
read, the operator token included, and with it answer their own questions. No setting changes that:
between programs of one user the system has no wall.

With a second user of the machine there is one. An agent with

```toml
[agents.claude]
adapter = "claude"
command = "claude"
user = "tjorch-agent"
args = ["--dangerously-skip-permissions"]
```

runs as `tjorch-agent`: its turns, the terminal when you take it over, its git worktrees, and the search
for what it has left running. All of it goes through `sudo`. The agent has the token of its own turn and
nothing else. `tjorch setup --agents-user tjorch-agent` writes the first `config.toml` like that.

Before the first start TJorch looks, as that user, whether the operator token, the login of a command line
(`tjorch login`), the database, the configuration and the output of the turns are out of reach. If one of them can be read, or the user turns
out to be the server's own, nothing is started and the task says why.

## Setup

For the server's user `jo` and the agents' user `tjorch-agent`, on Linux:

```sh
sudo useradd --create-home --shell /bin/bash tjorch-agent
echo 'jo ALL=(tjorch-agent) NOPASSWD:SETENV: ALL' | sudo tee /etc/sudoers.d/tjorch
sudo chmod 440 /etc/sudoers.d/tjorch
```

`SETENV` lets the server hand the agent its environment. The line gives `jo` the rights of
`tjorch-agent`, never the other way round; `tjorch-agent` must have no sudo rights of its own.

Then, as `tjorch-agent`:

- **Programs.** Node.js, `tjorch`, `git` and the agent CLI have to be readable for that user, so not in
  the home directory of `jo` if that is closed to others. Name the agent CLI with its full path if in doubt.
- **Login.** Log in once with the agent CLI (`sudo -u tjorch-agent -i claude`). It has its own home
  directory, and so its own login, settings and sessions.
- **Checkouts.** The agent writes in them, so they belong to `tjorch-agent`: clone them as that user, for
  example below `/srv/checkouts`, with that user's own credentials. The server has to be able to look into
  them (`umask 022`, the default), and keeps its hands off: it does not write there.
- **Docks.** The agent starts in a dock, so that user has to be able to read the docks, agentdock's registry
  and the copy of agentdock in TJorch's own directory, and Python has to be on its PATH. The registry lies
  in the home directory of `jo` by default. If that is closed to others, start the server with
  `AGENTDOCK_REGISTRY=/srv/tjorch/docks.json` and register the docks there:
  `AGENTDOCK_REGISTRY=/srv/tjorch/docks.json dock link shop /srv/docks/shop --attach full`. `dock link` writes that file
  readable for `jo` only, so run `chmod 644 /srv/tjorch/docks.json` after it, every time.
- **Data.** The worktrees and TJorch's own first dock lie in its data directory. If the home directory of `jo` is closed
  to others, put that somewhere else as well: `TJORCH_HOME=/srv/tjorch/home`, for the server and for every `tjorch` you type.

Try it: `tjorch task new "Run id and say what it prints" --agent claude --writes /srv/checkouts/shop`.

## What is different then

- Files you attach to a task are not read where they lie. The brief names a command that writes them to
  where the agent works: `tjorch turn fetch <id>`.
- An agent creates child tasks only for agents of the same user.
- The context size, tokens and quota of Codex come from its session files. If the server cannot read
  `~tjorch-agent/.codex/sessions`, they are unknown.
- It is the agents' user who runs `dock run`, with the docks that are registered for the server.

## What stays yours to watch

- What an agent writes is still code that somebody runs. If you run a build, or a git hook, in its
  checkout, that happens with your rights. git warns you before the second one, because the repository
  belongs to another user.
- **Plugins** run in the server, as its user. The **probes of automations** run as the user of the automation's agent,
  with the environment that agent gets. An agent without a user of its own has probes that run as the server's user.
  Who can set one, and where to keep it: [login.md](login.md#what-to-know-before-letting-somebody-in).
- The wall is as good as the machine's: other files that everybody can read, the agent can read too, and a
  user in a group such as `docker` can become anybody.
- Agents of one user can see each other, the environment with the turn token of a running one included.
  Give agents that must not trust each other different users.

If you want no second user, run all of TJorch as one that owns nothing else, or in a container.
