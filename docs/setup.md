# Setting it up

TJorch has two parts. The **server** keeps the tasks and answers the browser. The **runner** starts the agents, and is on the
machine that has the repositories and the logins of the agents. Both can be on one machine, which is what `tjorch serve` does
by itself, or the server on one and runners on others. A runner calls the server and keeps that connection open, so nothing
has to reach the machine with the agents from outside.

`tjorch` has to be [installed](../README.md#quick-start) on each of these machines, in the same version. Python and the agent
CLIs are needed only where agents work.

| If | then | Commands |
|---|---|---|
| you work alone at one machine and answer there | [layout 1](#layout-1-everything-on-one-machine) | `tjorch serve` |
| you want to answer from everywhere, and the repositories are on your laptop or a machine at home | [layout 2](#layout-2-the-server-on-a-host-the-agents-on-your-laptop) | on the host: `tjorch setup --url <address> --agents elsewhere --service`<br>on the laptop: `tjorch runner pair <address> <code> --service` |
| you have a host that is always on and may hold repositories and logins | [layout 3](#layout-3-everything-on-a-host) | on the host: `tjorch setup --url <address> --agents here --service` |
| your work belongs on different machines | [layout 4](#layout-4-several-machines-with-agents) | layout 2 or 3, then on each further machine: `tjorch runner pair <address> <code> --service` |
| you do not know | layout 1 | |

Every command below can be typed again: what is already so stays. `tjorch check` says at any time, on either side, what is missing.

## Layout 1: everything on one machine

```console
$ tjorch serve
tjorch is running at http://127.0.0.1:4580
  data: /home/jo/.tjorch
  agents: claude, codex
  plugins: (none)
  web UI: run `tjorch open` for the link
```

It goes on until you end it. In another terminal, this prints a link that logs your browser in:

```console
$ tjorch open
http://127.0.0.1:4580/#token=…
```

To have the server start with the machine instead, end it and make it a service. What that is, and how it is watched and
changed, stands in [As a service](operation.md#as-a-service).

```console
$ tjorch stop
the server stops
stopped
$ tjorch setup --service
wrote /home/jo/.config/systemd/user/tjorch.service
started it as a service, which starts with this machine from now on
next, on this machine: loginctl enable-linger
  without it the service ends with your last login on this machine, and starts with the next one
next, on this machine: tjorch open
  prints the address of the web interface, which logs you in
```

You have the same checkouts open as the agents. Give your tasks git worktrees of their own, or files change under your hands.
`jo` is the space the server has made for you; `tjorch space list` shows all of them.

```console
$ tjorch space update jo --worktree
space jo updated
```

To answer from elsewhere as well, the server needs an address with TLS, which is the work of
[a proxy in front of it](operation.md#behind-a-proxy). Tell it that address, and set a password as in layout 2:

```console
$ tjorch setup --url https://tjorch.example.com
added https://tjorch.example.com to publicUrls in /home/jo/.tjorch/config.toml
next, on this machine: systemctl --user restart tjorch
  config.toml is read at the start
```

## Layout 2: the server on a host, the agents on your laptop

The host needs neither Python nor an agent. It can also be [a container](operation.md#in-a-container). The address is that of
[the proxy in front of it](operation.md#behind-a-proxy), which has the certificate.

```console
host$ tjorch setup --url https://tjorch.example.com --agents elsewhere --service
wrote /home/jo/.tjorch/config.toml
wrote /home/jo/.config/systemd/user/tjorch.service
started it as a service, which starts with this machine from now on
next, on this machine: loginctl enable-linger
  without it the service ends with your last login on this machine, and starts with the next one
next, on the machine with the agents: tjorch runner pair https://tjorch.example.com 7Q4M-K9TD-2XWB-HN5R-C3VE
  `tjorch runner invite` prints a new code
  good until 2027-01-04T10:12:00.000Z
next, on this machine: tjorch person invite jo
  prints a link with which you set your password for https://tjorch.example.com
```

Type the command it prints on the laptop. With `--service` the laptop works from now on whenever you are logged in, without it
until you end `tjorch runner`:

```console
laptop$ tjorch runner pair https://tjorch.example.com 7Q4M-K9TD-2XWB-HN5R-C3VE --service
https://tjorch.example.com is run by jo. It could start claude (as jo), codex (as jo) here, in a dock that is made for it and in every directory their user may use, and have done with them what their user may do on this machine.
Let this server start agents here? [y/N] y
paired with https://tjorch.example.com as "laptop"
wrote /home/jo/.tjorch/config.toml, which says what may run here
wrote /home/jo/.config/systemd/user/tjorch-runner.service
started it as a service, which starts with this machine from now on
next, on this machine: loginctl enable-linger
  without it the service ends with your last login on this machine, and starts with the next one
```

- **Give the code to nobody.** Whoever has it can let in a machine of theirs, and your tasks would go there. It works once, for
  ten minutes; the web UI and `tjorch runner invite` make new ones.
- **Say yes only to a server you trust.** Whoever runs it can have done on the laptop whatever your user may do there. In
  `~/.tjorch/config.toml` on the laptop, `directories` names the directories a task may be given, and `user` the
  [user an agent runs as](separate-user.md).

Now set your password. The link opens the page for it:

```console
host$ tjorch person invite jo
https://tjorch.example.com/#invitation=…

With this link jo sets a password. It works once, for a week. Send it to nobody else.
```

The laptop is there, and you have a space on it, which should use worktrees as in layout 1:

```console
host$ tjorch runner list
laptop: connected
host$ tjorch space update jo --worktree
space jo updated
```

On either side `tjorch check` says whether everything works:

```console
laptop$ tjorch check
nothing is wrong
```

When the laptop sleeps or has no network, nothing is lost: what was running goes on when it is back, and what waits for it says
so. To give commands from the laptop, and not only answers in the browser, [log its command line in](login.md#a-command-line-on-another-machine)
with `tjorch login https://tjorch.example.com`.

## Layout 3: everything on a host

Install the agent CLIs on the host and log in there with each of them. Then:

```console
host$ tjorch setup --url https://tjorch.example.com --agents here --service
wrote /home/jo/.tjorch/config.toml
wrote /home/jo/.config/systemd/user/tjorch.service
started it as a service, which starts with this machine from now on
next, on this machine: loginctl enable-linger
  without it the service ends with your last login on this machine, and starts with the next one
next, on this machine: tjorch person invite jo
  prints a link with which you set your password for https://tjorch.example.com
host$ tjorch person invite jo
https://tjorch.example.com/#invitation=…

With this link jo sets a password. It works once, for a week. Send it to nobody else.
```

This machine can be reached from the internet and has your logins and repositories. An agent there should not run as the user of
the server, whose files hold the key to everything: [A user of its own for the agents](separate-user.md) says how, and
`--agents-user <name>` puts it into the configuration.

## Layout 4: several machines with agents

Begin with layout 2 or 3. This goes on from layout 3. For each further machine:

```console
host$ tjorch runner invite --name desktop
tjorch runner pair https://tjorch.example.com N8ZE-4RWJ-V6CB-Y3TA-K7PM

Run this on the machine with the agents within ten minutes. The code works once, and whoever has it can give agents' work to a machine of theirs: send it to nobody else.
```

```console
desktop$ tjorch runner pair https://tjorch.example.com N8ZE-4RWJ-V6CB-Y3TA-K7PM --service
https://tjorch.example.com is run by jo. It could start claude (as jo), codex (as jo) here, in a dock that is made for it and in every directory their user may use, and have done with them what their user may do on this machine.
Let this server start agents here? [y/N] y
paired with https://tjorch.example.com as "desktop"
wrote /home/jo/.tjorch/config.toml, which says what may run here
wrote /home/jo/.config/systemd/user/tjorch-runner.service
started it as a service, which starts with this machine from now on
next, on this machine: loginctl enable-linger
  without it the service ends with your last login on this machine, and starts with the next one
```

Every space is on one machine, and so are its docks and all that its tasks do. Without `--runner` a new one is on the default
machine, which is the first unless `tjorch runner default` has named another.

```console
host$ tjorch space new home --title "At home" --entry tjorch --runner desktop --worktree
space home created; its tasks start in tjorch
host$ tjorch space list
jo                jo  (your own)  starts in tjorch on here
home              At home  (jo)  starts in tjorch on desktop
```

A space can go to another machine later, with its tasks and automations:

```console
host$ tjorch space update home --runner here
Tasks, notes, questions and automations go along to here; the contexts of the agents do not: each goes on from its notes.
Take the space "home" to here? [y/N] y
space home is on here now; its tasks start in tjorch
```

- The machine it goes to has to be connected, and must have the docks of the space, or others that you name with `--entry` and `--with`.
  A checkout is looked for there at the same place relative to its dock.
- What agents have not pushed stays where it is, and is named before you say yes; so is a checkout that the other machine does not have. `--yes` answers
  in advance.
- Nothing is running in the space at that moment: a turn, an open terminal or a session you have taken over has to end first. If the machine it
  leaves is gone for good, `tjorch runner lost <runner>` ends what was running there, and the space can go although nobody can look what is left behind.
- `tjorch task move <id> --to <space>` takes a single task along, if that space is on another machine.

## From a script, or by an agent

Without a terminal nothing is ever asked. With `--json`, `tjorch setup`, `tjorch check`, `tjorch runner invite` and
`tjorch runner pair` print one object, always with the same fields. When a decision is missing, `missing` has the question and
the option that answers it, nothing has been changed, and the exit code is 2:

```console
$ tjorch setup --url https://tjorch.example.com --json; echo $?
{
  "ok": false,
  "layout": null,
  "done": [],
  "missing": [
    {
      "flag": "--agents",
      "values": [
        "here",
        "elsewhere"
      ],
      "question": "Do agents also work on this machine?"
    }
  ],
  "problems": [],
  "notes": [],
  "next": []
}
2
```

Otherwise it is 0 if the command has done what it is for, and 1 if not:

```console
$ tjorch setup --url https://tjorch.example.com --agents elsewhere --service --json; echo $?
{
  "ok": true,
  "layout": "server",
  "done": [
    "wrote /home/jo/.tjorch/config.toml",
    "wrote /home/jo/.config/systemd/user/tjorch.service",
    "started it as a service, which starts with this machine from now on"
  ],
  "missing": [],
  "problems": [],
  "notes": [],
  "next": [
    {
      "on": "this machine",
      "run": "loginctl enable-linger",
      "why": "without it the service ends with your last login on this machine, and starts with the next one"
    },
    {
      "on": "the machine with the agents",
      "run": "tjorch runner pair https://tjorch.example.com D3HX-9PFM-5KQE-R2VN-8GWT",
      "until": "2027-01-04T10:12:00.000Z",
      "why": "`tjorch runner invite` prints a new code"
    },
    {
      "on": "this machine",
      "run": "tjorch person invite jo",
      "why": "prints a link with which you set your password for https://tjorch.example.com",
      "needsPerson": true
    }
  ]
}
0
```

- `next` is what is left to do, in this order, and where. `until` is how long that command works, `why` what it is good for.
- `needsPerson` marks what is not for an agent: logging in to a provider, setting a password. Show those to the person.
- `problems` do not have to keep anything from starting; those that do have `stops`. `fix` is a command that helps.
- An agent may only set tjorch up if a person has started it by hand. In a turn that tjorch has started these commands are refused.

## Changing the layout

A machine can be added at any time, as in layout 4, and an address as in layout 1. `tjorch runner revoke` takes a machine away.

**The server moves to another machine**, with everything it knows, and the agents stay where they are, with their worktrees and
sessions. This makes layout 2 out of layout 1:

```console
laptop$ tjorch setup --agents here --service
wrote /home/jo/.tjorch/config.toml
wrote /home/jo/.config/systemd/user/tjorch.service
started it as a service, which starts with this machine from now on
next, on this machine: loginctl enable-linger
  without it the service ends with your last login on this machine, and starts with the next one
next, on this machine: tjorch open
  prints the address of the web interface, which logs you in
laptop$ tjorch server export tjorch-moves
the server stops
stopped
removed the service /home/jo/.config/systemd/user/tjorch.service
wrote /home/jo/tjorch-moves, which is the whole server
put what belonged to the server here into /home/jo/.tjorch/moved; delete that when it works over there, and not before
the file opens the server to whoever reads it, with its keys and the hashes of all passwords: carry it over a way nobody else sees, and delete it when it has been imported
next, on the machine it goes to: tjorch server import tjorch-moves
  once tjorch and the file are there
next, on this machine: tjorch runner pair <address> <code> --service
  lets the agents here go on, with their worktrees and sessions; the server prints it with address and code once it runs over there
laptop$ scp tjorch-moves host:
host$ tjorch server import tjorch-moves
the server is in /home/jo/.tjorch now
next, on this machine: tjorch setup --service
  starts it, now and with this machine, and says what is left to do; `tjorch serve` runs it until you end it
host$ tjorch setup --url https://tjorch.example.com --service
added https://tjorch.example.com to publicUrls in /home/jo/.tjorch/config.toml
wrote /home/jo/.config/systemd/user/tjorch.service
started it as a service, which starts with this machine from now on
next, on this machine: loginctl enable-linger
  without it the service ends with your last login on this machine, and starts with the next one
next, on the machine with the agents: tjorch runner pair https://tjorch.example.com W6TC-3KVX-Q9BE-7NMA-H2RY
  `tjorch runner invite` prints a new code
  good until 2027-01-04T10:12:00.000Z
next, on this machine: tjorch person invite jo
  prints a link with which you set your password for https://tjorch.example.com
laptop$ tjorch runner pair https://tjorch.example.com W6TC-3KVX-Q9BE-7NMA-H2RY --service
https://tjorch.example.com is run by jo. It could start claude (as jo), codex (as jo) here, in the docks tjorch and in every directory their user may use, and have done with them what their user may do on this machine.
Let this server start agents here? [y/N] y
paired with https://tjorch.example.com as "laptop"
wrote /home/jo/.config/systemd/user/tjorch-runner.service
started it as a service, which starts with this machine from now on
next, on this machine: loginctl enable-linger
  without it the service ends with your last login on this machine, and starts with the next one
laptop$ rm tjorch-moves
host$ rm tjorch-moves
```

- The export waits up to an hour for the turns that are running, and starts none meanwhile (`--when-idle <minutes>`). The server is
  not reachable from then on until it runs on the other machine; people log in there with the password they have.
- The file has the database, attachments, plugins with what they keep, the server's settings and the key for push. Output of the
  agents, worktrees, docks and logins stay, and so do the settings about agents, in the `config.toml` of the laptop.
- `tjorch server export --undo` on the laptop takes everything back, until the laptop works for the server at its new place.
  Never let both run: they would go on from the same state, each for itself.
- When all of it works, delete `~/.tjorch/moved` on the laptop, which is the server as it was.

The way back is the same: export on the host, import on the laptop, then `tjorch setup --service` there. It needs no code,
because the server knows the laptop: its runner becomes a part of the server again. If the host is to have agents too, type
`tjorch setup --agents here` there, which makes layout 3 with a further machine.

**Agents move to another machine** by taking the spaces there one by one, as at the end of layout 4. `tjorch runner revoke` takes the
old machine away when no space is left on it.

## What may go wrong

| It says | |
|---|---|
| "nobody answers there: …" | Behind the address is no server: the proxy does not run or sends it elsewhere, or the name leads to another machine. `curl <address>/health` at the machine with the proxy narrows it down. |
| "what answers there is not tjorch …" | Something answers in its place, often a login page or an error page of the proxy. `/health` and all below `/api` have to get through, WebSockets included. |
| "a server of tjorch answers there that does not know this address …" | `tjorch setup --url <address>` at the server, and then the command it prints, because it reads its addresses at the start. |
| "another server of tjorch answers there" | The proxy leads to another one, perhaps to an old one that still runs. |
| "nobody has set a password so far …" | `tjorch person invite <you>` at the server prints the link for it. |
| "there are none on this machine, and no other one has been let in so far" | `tjorch runner invite` at the server prints the command for the machine with the agents. |
| "no machine that has some is connected: …" | It is off or asleep, or its runner does not run. `tjorch runner status` on that machine says why. |
| "no connection since …" | The reason follows. The runner tries again by itself, every 30 seconds at the latest. |
| "this code is wrong, has been used, or is older than ten minutes …" | `tjorch runner invite` at the server prints a new one. |
| "this machine says that it is the runner …, but does not have all records …" | Its directory was brought back from an older copy, or is a copy of that of another machine. If the runner is to go on here, type the command at the server that the message names, and then the one it prints. |
| "the connection to … would not be encrypted …" | A machine is let in only at an address with https. Without a certificate, a tunnel such as `ssh -L 4580:127.0.0.1:4580 <host>` and `http://localhost:4580` do it, too. |
| "… and they do not understand each other; bring the older one up to date" | Both sides need the same version. Update the one with the older number and start it anew. |
| "… is the data directory of a server. …" | This machine has a server with tasks of its own. Either that server [moves](#changing-the-layout) to the other machine, or this one gets a runner beside it: set `TJORCH_HOME=~/.tjorch-runner` before the command, there and in front of all others that are meant for that runner. |
| "the server of … has moved to another machine. …" | `tjorch server export` has been typed here. Go on as in [changing the layout](#changing-the-layout), or take it back with `--undo`. |
| "the agents of this machine work for …" | A server cannot start in the directory of a runner. `tjorch runner status` says which server it is; `TJORCH_HOME` names another directory for one of your own. |
| "a server was being moved into …" | The machine was switched off in the middle of an import. Type `tjorch server import` with the same file again. |
| "not logged in" | A person starts the agent CLI once on the machine with the agents and logs in, as the user the agent runs as. |
| "no session can be opened in a terminal here: …" | Everything else works. For this, install `make` and a C++ compiler there, then `pnpm --recursive rebuild node-pty` in the directory of tjorch, and start the runner anew. |
| "… here, so nothing can be made a service …" | The machine has no systemd, as in a container. Leave `--service` away and have `tjorch serve` started by whatever starts programs there. |
| "tjorch runs on … already, and not as a service …" | It runs in some terminal. `tjorch stop` ends it, for a machine without a server `tjorch runner stop`; then type the command again. |
| "the service has started and ended again: …" | The reason follows, mostly a mistake in `config.toml`. Correct it and type the command again. |
| "… It is yours, and stays as it is" | `config.toml` says something else than the command. Change the line it names by hand, then type the command again. |
