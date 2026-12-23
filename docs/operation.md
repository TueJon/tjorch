# Running a server

## As a service

[contrib/tjorch.service](../contrib/tjorch.service) is an example for systemd. Copy it, correct the `PATH` and
the path of `tjorch` (`command -v tjorch` tells it), and look over the memory limits:

```sh
mkdir -p ~/.config/systemd/user
cp contrib/tjorch.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now tjorch
loginctl enable-linger          # it runs while you are not logged in, too
journalctl --user -u tjorch -f
```

What the service does not find on its `PATH` your agents do not find either. `tjorch agents` says what is missing.

A proxy in front of the server has to speak HTTP/2 to the browsers: each open tab of the web UI keeps a stream of events, and over
HTTP/1.1 a browser opens only six connections to a host, so the seventh tab would hang.

## Is it working?

```sh
curl -s http://127.0.0.1:4580/health
{"ready":true,"reason":null,"build":"0.1.0+1a2b3c4","tickAgeSeconds":0}
```

This needs no login. The status is 200 when the server has looked through its tasks without an error in the last
minute and its disk has room for turns, and 503 otherwise, also while it is starting; `reason` says why. `build` is the
commit the running server was built from. Like everything else it is answered only under the server's own address and the
`publicUrls`.

`/alive` gives the same answer, always with the status 200. That is the address for whatever restarts the server
when it does not answer, such as the health check of a container: a restart makes no room on a disk.

`ready` does not mean that turns start: somebody may have paused them, or an account may not work. For that see the next section.

## Why does nothing start?

`tjorch status` and the web UI tell these apart. Several can be true at once, and running turns go on in every case.

| What it says | What it means | How it ends |
|---|---|---|
| `PAUSED by …` | somebody has paused everything | `tjorch unpause` |
| `NO TURN STARTS: only … GB are free` | the disk is nearly full ([below](#disk)) | by itself, when there is room |
| `NO TURN STARTS: nothing can be written to …` | the disk is full, read-only or out of inodes | by itself, when it can be written again |
| `NO TURN STARTS: the server stops …` | an operator has asked for a stop | with the stop |
| `… used up until …` | the quota of an account is used up | by itself, or with `tjorch release <account>` after you have bought more |
| `… NEEDS YOU since …` | an account does not work: its login or bill was refused, or its provider is down | one turn an hour tries it; `tjorch release <account>` once it works again |

If only one task does not start, `tjorch task show <id>` has the reason. Often another task keeps its checkout:

```sh
tjorch locks        # which task keeps which checkout, since when, and who waits for it
tjorch worktrees    # worktrees of finished tasks that are still there, and what in them is nowhere else
```

A checkout is free when its task is finished: `tjorch task close <id>` if nothing comes of it any more.

A worktree of a finished task stays while something would be lost with it: files that are not committed, files that
git ignores (`.env`, a report in an ignored directory), commits in a submodule that no remote has. Commit it, move it or
delete it, and the worktree is removed within the hour; `git worktree remove --force <path>` throws all of it away at once.

These do not keep a worktree, if git ignores them, because tools make them again: `node_modules`, `bower_components`,
`vendor`, `.venv`, `venv`, `__pycache__`, `*.pyc`, `*.egg-info`, `.tox`, `.nox`, `.gradle`, `.terraform`, `dist`, `build`,
`target`, `bin`, `obj`, `*.o`, `*.class`, `*.tsbuildinfo`, `.next`, `.nuxt`, `.svelte-kit`, `.astro`, `.turbo`, `.vite`,
`.*cache`, `coverage`, `.nyc_output`, `.coverage`, `*.log`, `.DS_Store`; nor do links,
and files that are the same in the shared checkout. An agent that writes something worth keeping into one of them has to
attach it to its task.

## Update

```sh
git pull && pnpm install && pnpm build
tjorch check                    # the configuration, the plugins, and whether the database will change
tjorch stop --when-idle 30
systemctl --user restart tjorch # starts it, in whatever state the stop has left the service
```

`tjorch check` starts nothing, runs no plugin and changes nothing. A wrong setting or a directory that cannot be written
would keep the server from starting; a broken plugin only switches itself off. In both cases it exits with 1, and also when
there is too little room on the disk for turns. An agent that is not installed is only mentioned if there is another one.

After `tjorch stop --when-idle 30` no turn starts any more. The server stops when the running ones have ended, or
after 30 minutes. Without `--when-idle` it stops at once, as with SIGTERM. A turn that is cut off goes on at the next
start if its agent can resume a session; otherwise its task comes to you. A terminal somebody has open ends as well; the
session stays taken over. `tjorch stop` returns when the server is gone; ending that command does not take the stop back,
but asking again with another time replaces it.

## Copies of the database

The server makes one a day and keeps the last seven (`keepBackups`), in `backups/` of the data directory, for example
`backups/daily-2026-01-31.db`; the days are those of UTC. The first one is made as soon as there is something to copy. Before an update changes the schema of the database it makes
another one, `backups/before-schema-<number>.db`; without it the server does not start and changes nothing. The last
two of these are kept.

```sh
tjorch backup /mnt/other/tjorch.db   # one more, at any time, on the machine of the server
```

A copy is complete, whatever is written while it is made. It has all that the database has: tasks, questions, events,
hashes of passwords, secrets of webhooks. Only its owner can read it; keep it that way.

If a stored value cannot be read, the server empties it when it starts, says so in the log, and goes on; the event
`record.mended` has what stood there, and the task goes to a person.

These copies lie on the same disk. For the case that you lose it, let your backup program take the data directory
to another machine: `backups/`, `config.toml`, `attachments/`, `turns/` (the output of the agents), `plugins/`, `plugin-data/`,
where plugins keep what they need for themselves, and `push-key`, without which every device has to be added to
[push](push.md#the-key) again. None of these files is in the copies TJorch makes.
Leave out `tjorch.db` itself, which cannot be copied while the server writes to it, and `worktrees/`, whose work is in the
repositories once it is committed.

### Restore

```sh
tjorch stop
cd ~/.tjorch
mkdir -p before-restore && mv tjorch.db* before-restore/    # tjorch.db-wal and tjorch.db-shm, too, if they are there
cp backups/daily-2026-01-31.db tjorch.db
tjorch serve
```

If the database is gone or damaged, the server does not start and says so. It does not begin with an empty one either while there
is output of turns in `turns/`.

A `tjorch.db-wal` that stays behind belongs to the other database and would damage the restored one.

What happened after the copy is gone from the server, but not from the world: commits, pushes and messages of the
agents are still there, and so are their output in `turns/` and their worktrees in `worktrees/`. New tasks and turns get
numbers after those, so nothing is mixed up; `git worktree remove <path>` removes a worktree you do not need. Turns that ran while the copy was made count as cut off by a crash; those tasks go on by
themselves, so pause first if you want to look at them (start, then `tjorch pause "restored"`). A client that has
seen later events than the copy has is told so (`cursor_ahead`) and starts anew; the web UI and the CLI do that by themselves.

To go back to an older version of TJorch after an update, build that version and restore `before-schema-<number>.db`:
it cannot read the newer database.

## Disk

With less than `minFreeGb` (2 GB) free on the disk of the data directory no turn starts. Running ones go on, and
turns start again by themselves when there is room. `tjorch status`, the web UI and the log say so, and plugins get
the events `server.disk_low` and `server.disk_ok`. When the disk is really full, whatever is asked for is refused and has changed nothing (`busy`), and what has happened meanwhile is
written down as soon as there is room; `tjorch stop` works all the same. Only that one disk is looked at. If `/tmp` is small, give the agents
another one: `env = { TMPDIR = "/var/tmp" }` in `[agents.<name>]`.

Nothing a task has left behind is deleted unless you say so in `config.toml`:

```toml
keepFilesDays = 90     # output and attachments of a task, this long after its end
keepEventsDays = 365   # events; plugins and `tjorch events` do not see older ones any more
```

The tasks themselves, their questions and results stay in the database. A daily copy of it may still have the events; it goes
after a week.

## Memory

The service file limits the server and all agents together. To limit each turn by itself, so that one that goes wild
cannot take the memory of the others, start the agent in a systemd scope of its own. Put a program with the agent's
name into a directory of its own, here `~/.tjorch/limited/claude`:

```sh
#!/bin/sh
exec systemd-run --user --scope --quiet --collect --expand-environment=no \
  -p MemoryMax=8G -p MemorySwapMax=1G -p OOMPolicy=continue -- /home/me/.local/bin/claude "$@"
```

Make it executable, and let the agent find it first:

```toml
[agents.claude]
adapter = "claude"
command = "claude"
args = ["--dangerously-skip-permissions"]
env = { PATH = "/home/me/.tjorch/limited:/home/me/.local/bin:/usr/local/bin:/usr/bin:/bin" }
```

- The name has to stay `claude` (or `codex`), because agentdock adds docks only to agents it knows by it.
- `--expand-environment=no` needs systemd 254. Without it systemd-run replaces `$…` in the arguments.
- TJorch still finds and ends everything the turn has started, because a scope keeps the environment of the process.
- When the kernel ends the agent itself, the turn counts as killed from outside and goes on once by itself. When it ends
  only something the agent had started, such as a build, the agent sees that and can go on. That is what
  `OOMPolicy=continue` is for: without it systemd ends the agent as well.
- It needs the systemd of the user: `XDG_RUNTIME_DIR` has to be set, as it is in a user service. For an agent with a `user`
  of its own, that user needs lingering and its own `XDG_RUNTIME_DIR` in `env`.

## Uninstall

```sh
tjorch worktrees                         # what is there and nowhere else
tjorch stop
systemctl --user disable tjorch          # if it is a service
rm ~/.config/systemd/user/tjorch.service
systemctl --user daemon-reload
rm ~/.local/bin/tjorch
packages/agentdock/agentdock/bin/dock link tjorch --unlink   # in the directory you have cloned: only if TJorch made the first dock
rm -r ~/.tjorch                          # tasks, output, copies of the database, worktrees, the first dock
```

Then delete the directory you have cloned. Your repositories keep the branches `tjorch/task-…`; `git worktree prune` makes
git forget the worktrees that are gone. The logins of the agent CLIs were never touched.
