# Running a server

[Setting it up](setup.md) comes first; this is about what comes afterwards.

## As a service

```sh
tjorch setup --service          # a service of systemd on Linux, of launchd on a Mac; starts it, and at every boot from now on
loginctl enable-linger          # Linux: it runs while you are not logged in, too
tjorch service status           # whether it runs, where it says something, and what starts it anew
```

It is a service of your user, for the data directory you type this for, and has the `PATH` of the shell you type it in: what
the service does not find there your agents do not find either, and `tjorch agents` says what is missing. After a change of the
`PATH`, or when tjorch has moved, type it again; it says what to start anew. `tjorch service remove` ends the service and
removes it, and nothing else.

The file is written anew each time. What you want to change, such as the memory limits (`MemoryHigh=70%` and
`MemoryMax=85%` of the machine), goes beside it with `systemctl --user edit tjorch`.

For a **service of the system** take that file as an example: copy `~/.config/systemd/user/tjorch.service` to
`/etc/systemd/system/`, add `User=` with your name below `[Service]`, and set `WantedBy=multi-user.target`.

## In a container

[contrib/compose.yaml](../contrib/compose.yaml) is an example for Docker Compose on Linux. It builds an image of the server from
the directory you have cloned and starts it with **1 GB of memory at most**. There is no git in it, no Python and no agent: those are on
the machines you let in, as in [layout 2](setup.md#layout-2-the-server-on-a-host-the-agents-on-your-laptop).

```sh
cd contrib
docker compose up -d --build --wait                                           # returns when the server answers
docker compose exec tjorch tjorch setup --url https://tjorch.example.com      # the address people and machines come to
docker compose restart && docker compose up -d --wait                         # it reads its settings at the start
docker compose exec tjorch tjorch runner invite                               # the command for the machine with the agents
docker compose exec tjorch tjorch person invite node                          # you are called `node` there; a link to set your password
```

Every `tjorch` command of this document works like that, with `docker compose exec tjorch` in front of it, and
`docker compose logs -f` shows what the server says. It listens on `127.0.0.1` of the machine, as it does without a container, so
a proxy finds it in the same place.

Everything there is to keep is in the volume `tjorch_home`. This is how to change the settings:

```sh
docker compose exec -T tjorch cat .tjorch/config.toml > config.toml
docker compose exec -T tjorch sh -c 'cat > .tjorch/config.toml' < config.toml      # after you have changed it
docker compose restart
```

- **Another limit** goes into a file `.env` beside `compose.yaml`: `TJORCH_MEMORY=2g`. `docker compose up -d` applies
  it. An empty value means 1 GB again; there is no way to forget the limit. Node.js takes its own share from it.
- **Update**: what agents do on their machines goes on meanwhile. Those machines need the same version afterwards.
  ```sh
  git pull && docker compose build
  docker compose run --rm tjorch tjorch check      # the new version looks at your settings, plugins and database
  docker compose up -d
  ```
- **Stop** it with `docker compose stop`. After `tjorch stop` it starts again, as it does after the machine has.
- **[Moving the server](setup.md#changing-the-layout)** into a container, or out of one, is done while it is stopped, so
  that Docker does not start it again in between. It takes in no server where there is one already, so do this before the first
  `docker compose up`:
  ```sh
  docker compose build
  docker compose run --rm -T tjorch sh -c 'umask 077; cat > tjorch-moves' < tjorch-moves    # what `tjorch server export` has written
  docker compose run --rm tjorch tjorch server import tjorch-moves
  docker compose run --rm tjorch rm tjorch-moves
  docker compose up -d --wait
  ```
  And this way out of it:
  ```sh
  docker compose stop
  docker compose run --rm tjorch tjorch server export tjorch-moves
  (umask 077; docker compose run --rm -T tjorch cat tjorch-moves > tjorch-moves)
  ```
- **Agents beside the server** are not what this image is for: whoever starts them needs their programs, their logins and your
  repositories. Install tjorch on the machine itself for that, as in [layout 3](setup.md#layout-3-everything-on-a-host).

## Behind a proxy

The server speaks HTTP on `127.0.0.1`. What makes it reachable from elsewhere, and has the certificate, is a proxy or a tunnel in
front of it. `tjorch setup --url <address>` tells the server that it is reached there. The proxy has to

- pass on the `Host` header; the server answers only to names it knows,
- speak HTTP/2 to the browsers: each open tab of the web UI keeps a stream of events, and over HTTP/1.1 a browser opens only six
  connections to a host, so the seventh tab would hang,
- let WebSockets through, for the machines with agents (`/api/v1/runner`) and for terminals. Both sides say something every 20
  seconds, so a limit for silent connections of a minute does no harm.

## Is it working?

```sh
curl -s http://127.0.0.1:4580/health
{"ready":true,"reason":null,"build":"0.1.0+1a2b3c4","tickAgeSeconds":0,"memory":{"usedMb":160,"limitMb":1024}}
```

This needs no login. The status is 200 when the server has looked through its tasks without an error in the last minute
and its disk has room for turns, and 503 otherwise, also while it is starting; `reason` says why. `build` is the commit
the running server was built from. `memory` is explained [below](#memory). Like everything else it is answered only
under the server's own address and the `publicUrls`.

`/alive` gives the same answer, always with the status 200. That is the address for whatever restarts the server
when it does not answer, such as the health check of a container: a restart makes no room on a disk.

`ready` does not mean that turns start: somebody may have paused them, or an account may not work. For that see
[Why does nothing start?](#why-does-nothing-start)

### What tells you before something is full

The server looks once a minute. When its storage, its disk or its memory gets tight, or a lack of memory has ended it, its
operators see that in the web UI and in `tjorch status`, get it by [push](push.md), and find it in the log. Plugins get
events, for a chat or whatever else you use. Each is told once, when it begins; the next time only after it was over.

| Event | When it begins | When it is over |
|---|---|---|
| `server.storage_high` | 80 % of `maxStorageGb` are taken, or 80 % of the disk if it has less room than that ([Disk](#disk)) | below 75 %: `server.storage_ok` |
| `server.memory_high` | more than 80 % of the memory limit for five minutes ([Memory](#memory)) | below 70 %: `server.memory_ok` |
| `server.memory_exceeded` | the server was ended for lack of memory | shown for a day |
| `server.disk_low` | less than `minFreeGb` are free, so no turn starts | `server.disk_ok` |
| `server.backup_failed` | today's copy of the database could not be made; it is tried again every hour | |
| `runner.away` | a machine that spaces are on has not been connected for ten minutes; one with a battery only when a turn has been open on it for a day | `runner.ok`: it is connected again, or no space is on it any more |

The first three and `runner.away` are the ones that come by push. They have a `text` for people, and `of` says what they
are about: `storage`, `disk`, `memory`, `ended` or `runner`. A machine that is missing is shown to everybody whose spaces are on it.

### Numbers for monitoring

With a `metricsToken` in `config.toml` (20 characters at least, for example from `openssl rand -hex 32`) the server
answers `GET /metrics` in the format of Prometheus. Without one there is no such address. It gives numbers only, no
titles, names or spaces, and the token opens nothing else.

| Metric | What |
|---|---|
| `tjorch_ready` | 1 or 0, as `/health` says |
| `tjorch_storage_bytes{kind}` | `database`, `attachments` and `copies` count for the limit; `database_free` is room in the file of the database that is used again |
| `tjorch_storage_limit_bytes` | `maxStorageGb` |
| `tjorch_disk_bytes`, `tjorch_disk_free_bytes` | the disk with the data directory |
| `tjorch_memory_bytes`, `tjorch_memory_limit_bytes` | as in `/health` |
| `tjorch_copy_age_seconds` | since the latest daily copy of the database |
| `tjorch_turns_running` | turns that run now |
| `tjorch_runners{connected}` | machines with agents that are connected, `true`, or are not, `false` |
| `tjorch_tasks{state}` | unfinished tasks that are `queued`, `running` or `waiting` |

What there is not is left out: a limit that is not set, the age of a copy before the first one.

```yaml
# prometheus.yml
scrape_configs:
  - job_name: tjorch
    authorization: { credentials: "<the metricsToken>" }
    static_configs: [{ targets: ["127.0.0.1:4580"] }]
```

```yaml
# rules for alerts
groups:
  - name: tjorch
    rules:
      - alert: TjorchDown
        expr: up{job="tjorch"} == 0 or tjorch_ready == 0
        for: 5m
      - alert: TjorchStorage
        expr: sum without (kind) (tjorch_storage_bytes{kind!="database_free"}) / tjorch_storage_limit_bytes > 0.8
      - alert: TjorchDisk
        expr: tjorch_disk_free_bytes / tjorch_disk_bytes < 0.1
      - alert: TjorchMemory
        expr: tjorch_memory_bytes / tjorch_memory_limit_bytes > 0.8
        for: 5m
      - alert: TjorchCopy
        expr: tjorch_copy_age_seconds > 2 * 24 * 60 * 60
      - alert: TjorchRunner # only if all machines with agents are always on
        expr: tjorch_runners{connected="false"} > 0
        for: 15m
```

A server that is down tells nobody. The first of these alerts, or anything else that asks for `/health` from another
machine, is the only way to hear of that.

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

A worktree of a finished task stays while something would be lost with it: files that are not committed, files that git
ignores (`.env`, a report in an ignored directory), changes that git has been told to overlook (`assume-unchanged`,
`skip-worktree`), commits in a submodule that no remote has. Commit it, move it or delete it, and the worktree is
removed within the hour; `git worktree remove --force <path>` throws all of it away at once. The list says what was
there at the last look, once an hour.

These do not keep a worktree, if git ignores them, because tools make them again: `node_modules`, `bower_components`,
`vendor`, `.venv`, `venv`, `__pycache__`, `*.pyc`, `*.egg-info`, `.tox`, `.nox`, `.gradle`, `.terraform`, `dist`, `build`,
`target`, `bin`, `obj`, `*.o`, `*.class`, `*.tsbuildinfo`, `.next`, `.nuxt`, `.svelte-kit`, `.astro`, `.turbo`, `.vite`,
`.*cache`, `coverage`, `.nyc_output`, `.coverage`, `*.log`, `.DS_Store`; nor do links,
and files that are the same in the shared checkout. An agent that writes something worth keeping into one of them has to
attach it to its task.

## Update

`main` holds what is tested. To go from release to release instead, type `git fetch --tags && git checkout v<version>` where it
says `git pull` here; the [changelog](../CHANGELOG.md) says what has changed.

```sh
git pull && pnpm install && pnpm build
tjorch check                    # the configuration, the plugins, and whether the database will change
tjorch stop --when-idle 30
systemctl --user restart tjorch # starts it, in whatever state the stop has left the service
```

`tjorch check` starts nothing, runs no plugin and changes nothing. A wrong setting or a directory that cannot be written
would keep the server from starting; a broken plugin only switches itself off. In both cases it exits with 1, and also when
there is too little room on the disk for turns, or an agent is not logged in. An agent that is not installed is only mentioned
if there is another one. While the server runs, it also looks at what only shows then: whether the addresses in `publicUrls`
lead to it, whether anybody can log in there, and whether a machine with agents is connected. `--json` prints all of it as
one object, whose form is in [design/runner.md](design/runner.md).

After `tjorch stop --when-idle 30` no turn starts any more. The server stops when the running ones have ended, or
after 30 minutes. Without `--when-idle` it stops at once, as with SIGTERM. A turn that is cut off goes on at the next
start if its agent can resume a session; otherwise its task comes to you. A terminal somebody has open ends as well; the
session stays taken over. `tjorch stop` returns when the server is gone; ending that command does not take the stop back,
but asking again with another time replaces it.

**Agents on other machines.** Both sides have to understand each other, so update them one after the other, in any order. The
one that is still old is refused, and both say which one that is (`tjorch runner list`, `tjorch runner status`). Until it is
updated nothing new starts there, but agents that run go on, and what they come to is kept. On a machine with agents:

```sh
git pull && pnpm install && pnpm build
tjorch runner stop --when-idle 30          # without it the running turns are cut off and go on afterwards
systemctl --user restart tjorch-runner
```

The update of a server that has no agents beside it interrupts nobody.

## Copies of the database

The server makes one a day, in `backups/` of the data directory, for example `backups/daily-2026-01-31.db.gz`; the days
are those of UTC. The first one is made as soon as there is something to copy. It keeps the last seven (`keepBackups`),
and of each of the four weeks before them the first one, for a mistake that is noticed late. Before an update changes
the schema of the database it makes another one, `backups/before-schema-<number>.db.gz`; without it the server does not
start and changes nothing. The last two of these are kept.

They are compressed, to about a third, and each is read back once before it counts. Together they take a quarter of
`maxStorageGb` at most: the oldest go first, the latest always stays. While one is made it needs room for one and a half
times the database. If less than `minFreeGb` would be left, none is made, and the log and the event
`server.backup_failed` say so.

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

A machine that only has agents makes no copies, and needs none: it holds the output of its turns, their worktrees, and
what the server has not heard yet. If its disk is lost, or was set back to an older state,
`tjorch runner invite --replaces <runner>` at the server prints the command for a machine that takes its place, with its
spaces and its name. Turns that were open come to you; other tasks go on there from their notes. What was not pushed is
gone, and the agents are told so.

### Restore

```sh
tjorch stop
cd ~/.tjorch
mkdir -p before-restore && mv tjorch.db* before-restore/    # tjorch.db-wal and tjorch.db-shm, too, if they are there
(umask 077; gunzip -c backups/daily-2026-01-31.db.gz > tjorch.db)    # nobody else may read it
tjorch serve
```

If the database is gone or damaged, the server does not start and says so. It does not begin with an empty one either while there
is output of turns in `turns/`.

A `tjorch.db-wal` that stays behind belongs to the other database and would damage the restored one.

What happened after the copy is gone from the server, but not from the world: commits, pushes and messages of the agents are
still there, and so are their output in `turns/` and their worktrees in `worktrees/`. New tasks and turns get numbers after
those, so nothing is mixed up. A worktree that was made after the copy, also one of a task the copy knows, is removed by
nobody: look at what is in `worktrees/`, and remove what you do not need with `git worktree remove <path>`. Turns that ran
while the copy was made count as cut off by a crash; those tasks go on by themselves, so pause first if you want to look at
them (start, then `tjorch pause "restored"`). A client that has seen later events than the copy has is told so
(`cursor_ahead`) and starts anew; the web UI and the CLI do that by themselves. What an agent on another machine did after
the copy, the server hears again by itself: how a turn ended, and the notes. A turn the copy has never heard of is stopped
there, and its task comes to you. A person you removed and a runner you revoked after the copy was made are let in again. The
first start with a copy says from when it is and names the runners, so do that once more for whoever it concerns.

A copy is for going back on the machine of the server. To take the server to another machine use
[`tjorch server export`](setup.md#changing-the-layout): its file has everything the server needs, and it sees to it that
only one of the two goes on.

To go back to an older version of TJorch after an update, build that version and restore `before-schema-<number>.db.gz`:
it cannot read the newer database.

## Disk

**What the server stores has a limit**, `maxStorageGb = 20` in `config.toml`: the database, the attachments and the
copies of the database together. At 80 percent its operators are [told](#what-tells-you-before-something-is-full), once.
From 95 percent on it takes no new files and says why (`storage_full`, 507); everything else goes on, because what an
agent has done has to be stored. If the disk has less room than the server may take, the same shares of the disk count.
With 0 there is no limit, and only the disk counts.

```sh
tjorch storage
```

This and the page "Storage" of the web UI, both for operators only, say what takes the room: by kind, by space, and the
twenty largest tasks; how much it was up to 30 days ago, and when the limit is reached if it goes on like that; and what
`keepFilesDays` and `keepEventsDays` would free. Nothing is deleted from there. The output of the agents and the
worktrees are shown beside it, for each machine with agents; one that is not connected at this moment says nothing, and
is missing in the numbers of spaces and tasks as well. They do not count: the output of a turn has its own limit, 32 MB,
and worktrees go when their task is over. The shares of spaces and tasks in the database are estimates, by the length of
their texts.

What is deleted makes the file of the database no smaller, but the room in it is used again, so it does not count. Equal
attachments are stored once, and go with the last task that has them.

**The disk has a rule of its own.** With less than `minFreeGb` (2 GB) free on the disk of the data directory no turn
starts. Running ones go on, and turns start again by themselves when there is room. `tjorch status`, the web UI and the
log say so, and plugins get the events `server.disk_low` and `server.disk_ok`. When the disk is really full, whatever is
asked for is refused and has changed nothing (`busy`), and what has happened meanwhile is written down as soon as there
is room; `tjorch stop` works all the same. A machine that only has agents does the same with its own disk and the
`minFreeGb` of its own `config.toml`: its turns wait, those of the others start, and `tjorch status` names it. Only the disk
of the data directory is looked at. If `/tmp` is small, give the agents another one: `env = { TMPDIR = "/var/tmp" }` in
`[agents.<name>]`.

Nothing a task has left behind is deleted unless you say so in `config.toml`:

```toml
keepFilesDays = 90     # output and attachments of a task, this long after its end
keepEventsDays = 365   # its events, the same; plugins and `tjorch events` do not see them any more
```

Nothing of an unfinished task is deleted. A machine that only has agents keeps the output of its turns by the
`keepFilesDays` of its own `config.toml`, counted from the end of each turn, because it does not know when a task is
over. The tasks themselves, their questions and results stay in the database. Copies of it may still have the events:
the daily and weekly ones for five weeks, those from before a change of the schema for longer.

## Memory

**The server needs little**: about 100 MB with a year of work in its database, and below 350 MB with 20 people reading
large outputs while others search and twelve attachments of 25 MB arrive. What needs memory is agents and what they
build.

[The container](#in-a-container) has a limit of 1 GB, the service file one of 85 % of the machine, which is for the server and all
agents beside it together. What is used, and the tightest limit there is, stand in `/health` and in the metrics;
`limitMb` is null where nothing limits it. What the kernel keeps of files does not count, because it gives that back.

- **Above 80 percent for five minutes** the operators are [told](#what-tells-you-before-something-is-full), with the
  setting to change. `ready` stays true, because a restart would not help.
- **At the limit** the kernel ends the process that takes the most, usually something an agent has started, and the
  server goes on. If it is the server itself, it starts again and says so for a day: "The server was ended at 2026-01-31
  14:02 UTC because it needed more than its 1024 MB of memory. Raise TJORCH_MEMORY in .env and run `docker compose up
  -d`." What it had confirmed is stored, and turns that were cut off go on as after any other stop.
- It knows that from [ended-for-memory](../packages/cli/bin/ended-for-memory), which starts the server in the container
  and is the `ExecStopPost` of the service. If Node.js runs out of its own share before that, it leaves a report, and
  the server says the same.

To limit each turn by itself, so that one that goes wild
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

- The program can have another name; then `command` names it, with its whole path or as it is found on the PATH.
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
tjorch service remove                    # if it is a service
rm ~/.local/bin/tjorch
packages/agentdock/agentdock/bin/dock link tjorch --unlink   # in the directory you have cloned: only if TJorch made the first dock
rm -r ~/.tjorch                          # tasks, output, copies of the database, worktrees, the first dock
```

Then delete the directory you have cloned. Your repositories keep the branches `tjorch/task-…`; `git worktree prune` makes
git forget the worktrees that are gone. The logins of the agent CLIs were never touched.

On a machine that only has agents the same goes, with `tjorch runner stop` instead of `tjorch stop`. `tjorch runner revoke
<runner>` at the server is the last step.
